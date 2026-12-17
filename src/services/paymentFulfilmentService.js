/**
 * Shared payment fulfilment. Checkout verification, the Razorpay webhook, the order-creation
 * guard and the reconciliation script all fulfil a paid PaymentRecord through
 * fulfilPaymentRecord(), so a payment is turned into an entitlement the same way, once.
 *
 * Safety model (the atomic claim alone is NOT what prevents duplicate grants):
 *   1. Claim: one atomic update moves a pending/failed record (or a processing one that has
 *      gone stale) to 'processing'. Completed records can never be claimed.
 *   2. Every grant is independently idempotent, so a crash after granting but before the
 *      record is finalized is safe to retry, and so is a stale claim that is still running:
 *        - subscription: unique ActiveSubscription.paymentRecordId + resumable creation
 *        - add-on credits: SubscriptionAddon.paymentRecordIds ledger, applied atomically
 *          together with the quantity increment
 *        - zones: upserts
 *        - pay-per-job: completion keyed to the order, protected by the existing unique
 *          constraint on completed purchases
 *   3. Finalize: the record becomes 'completed'. If any grant fails it goes back to
 *      'pending' with fulfilmentError so it is visible and can be recovered.
 *
 * Only a captured payment is ever fulfilled. The live account's capture mode is a deployment
 * verification item. See ACCEPTED_PAYMENT_STATUS.
 */

const PaymentRecord = require('../models/PaymentRecord');
const Student = require('../models/Student');
const AvailableService = require('../models/AvailableService');
const Addon = require('../models/Addon');
const SubscriptionAddon = require('../models/SubscriptionAddon');
const SubscriptionZone = require('../models/SubscriptionZone');
const PayPerJobPurchase = require('../models/PayPerJobPurchase');
const { createOrUpgradeSubscriptionForStudent } = require('../controllers/subscriptionController');
const { getRazorpayInstance } = require('./razorpayService');
const { withTimeout } = require('../utils/withTimeout');

const OUTCOME = Object.freeze({
  FULFILLED: 'fulfilled',
  ALREADY_FULFILLED: 'already_fulfilled',
  IN_PROGRESS: 'in_progress',
  RETRYABLE_FAILURE: 'retryable_failure',
  HELD: 'held',
  MISMATCH: 'mismatch',
  NOT_FOUND: 'not_found',
  NO_CAPTURED_PAYMENT: 'no_captured_payment'
});

// A 'processing' claim older than this is treated as abandoned (the process crashed) and can
// be claimed again. Safe because every grant below is independently idempotent.
const STALE_PROCESSING_MS = 5 * 60 * 1000;

// A record whose grant keeps failing is HELD after this many claimed attempts instead of being retried
// forever by verify, the webhook, the order guard and reconciliation. Held is terminal until a person (or an
// explicit retry-held reconciliation run, see docs/payment-reconciliation-and-held-recovery.md) resolves it.
const MAX_FULFILMENT_ATTEMPTS = 10;

// Failures a retry can never fix (the thing being granted no longer exists). These hold the record at once.
const PERMANENT_ERROR_CODE = 'FULFILMENT_PERMANENT';

const permanentError = (message) => Object.assign(new Error(message), { code: PERMANENT_ERROR_CODE });

const HELD_MESSAGE = 'Your payment was received, but it could not be applied to your account automatically. It has been kept for review. Please do not pay again.';

// Payment statuses accepted per source. Every source requires a CAPTURED payment: access is
// never granted on an authorized (or failed, created, refunded) payment. An authorized
// payment is reported as still processing and is fulfilled later by the webhook or
// reconciliation once it is captured. DEPLOYMENT CHECK: the LIVE account's capture mode is
// unverified. If it is manual capture, payments stay authorized and nothing is fulfilled
// until they are captured, so confirm automatic capture in the Razorpay dashboard first.
const ACCEPTED_PAYMENT_STATUS = Object.freeze({
  checkout: ['captured'],
  webhook: ['captured'],
  order_guard: ['captured'],
  reconciliation: ['captured']
});

// Subscription-policy conflicts that must not be force-fulfilled or retried blindly. A paid
// order whose grant the subscription rules reject is HELD for review: the payment record is
// kept, nothing extra is granted, and the record stays recoverable. To change the policy
// (for example to apply such a payment some other way) replace the handler here; the rest of
// fulfilment does not change.
const POLICY_CONFLICT_HANDLERS = Object.freeze({
  SAME_PLAN_ACTIVE: () => ({
    reason: 'SAME_PLAN_ACTIVE',
    message: 'Your payment was received, but you already have this plan active with applications remaining, so it could not be applied automatically. It has been kept for review. Please do not pay again.'
  })
});

const log = (event, fields) => {
  console.log(JSON.stringify({ event, ...fields }));
};

const toSmallestUnit = (amount) => Math.round(Number(amount) * 100);

const mergeGatewayResponse = (currentValue, patch) => {
  const base = currentValue && typeof currentValue === 'object' && !Array.isArray(currentValue)
    ? currentValue
    : {};

  return { ...base, ...patch };
};

const buildPaymentDetails = (payment) => {
  if (!payment) {
    return {};
  }

  return {
    method: payment.method || null,
    bank: payment.bank || null,
    wallet: payment.wallet || null,
    vpa: payment.vpa || null,
    card: payment.card ? {
      last4: payment.card.last4,
      network: payment.card.network,
      type: payment.card.type,
      issuer: payment.card.issuer
    } : null,
    email: payment.email || null,
    contact: payment.contact || null,
    fee: payment.fee || null,
    tax: payment.tax || null,
    international: payment.international || false
  };
};

// Checks the gateway's view of the payment against the record we created for the order.
// Returns null when it matches, otherwise { kind: 'mismatch' | 'not_ready', reason }.
const checkGatewayPayment = (record, payment, source) => {
  if (!payment) {
    return { kind: 'not_ready', reason: 'MISSING_PAYMENT_DETAILS' };
  }

  // The gateway payment must name an order and it must be exactly this record's order. A
  // payment with no order id is never accepted.
  if (!payment.order_id || payment.order_id !== record.razorpayOrderId) {
    return { kind: 'mismatch', reason: 'ORDER_MISMATCH' };
  }

  if (Number(payment.amount) !== toSmallestUnit(record.amount)) {
    return { kind: 'mismatch', reason: 'AMOUNT_MISMATCH' };
  }

  if (String(payment.currency || '').toUpperCase() !== String(record.currency || '').toUpperCase()) {
    return { kind: 'mismatch', reason: 'CURRENCY_MISMATCH' };
  }

  const accepted = ACCEPTED_PAYMENT_STATUS[source] || ACCEPTED_PAYMENT_STATUS.reconciliation;

  if (!accepted.includes(payment.status)) {
    return { kind: 'not_ready', reason: 'PAYMENT_NOT_CAPTURED' };
  }

  return null;
};

const claimRecord = async (recordId, payment, { retryHeld = false } = {}) => {
  if (retryHeld) {
    // An explicit recovery run: a held record goes back to pending with a fresh attempt budget, then is claimed
    // through the normal atomic claim below. Only a record that is still held is touched.
    await PaymentRecord.updateOne(
      { _id: recordId, status: 'held' },
      { $set: { status: 'pending', fulfilmentAttempts: 0, processingStartedAt: null } }
    );
  }

  return PaymentRecord.findOneAndUpdate(
    {
      _id: recordId,
      $or: [
        { status: { $in: ['pending', 'failed'] } },
        { status: 'processing', processingStartedAt: { $lt: new Date(Date.now() - STALE_PROCESSING_MS) } }
      ]
    },
    {
      $set: {
        status: 'processing',
        processingStartedAt: new Date(),
        // Persist the gateway payment id as early as possible so it survives a crash.
        ...(payment && payment.id ? { razorpayPaymentId: payment.id } : {})
      },
      $inc: { fulfilmentAttempts: 1 }
    },
    { returnDocument: 'after' }
  );
};

// ---------------------------------------------------------------------------------------
// Grants. Each one is idempotent on its own.
// ---------------------------------------------------------------------------------------

const grantSubscription = async (record) => {
  // Already linked (an earlier attempt, or a record from before this service existed).
  if (record.subscriptionId) {
    return { subscriptionId: record.subscriptionId };
  }

  const student = await Student.findById(record.studentId);

  if (!student) {
    throw permanentError('Student not found for payment record');
  }

  if (!record.serviceId) {
    throw permanentError('Service not linked to payment record');
  }

  // A plan deactivated after the order was placed must still be fulfilled: the customer
  // has already paid for it.
  const service = await AvailableService.findById(record.serviceId);

  if (!service) {
    throw permanentError('Subscription service not found for payment record');
  }

  const result = await createOrUpgradeSubscriptionForStudent({
    student,
    service,
    paymentMethod: record.paymentGateway || 'razorpay',
    currency: record.currency,
    gatewayResponse: {
      razorpayOrderId: record.razorpayOrderId,
      razorpayPaymentId: record.razorpayPaymentId
    },
    createPaymentRecord: false,
    paymentAmount: record.amount,
    paymentRecordId: record._id
  });

  return { subscriptionId: result.subscription._id };
};

// Binds an add-on payment to a subscription on the first attempt (first writer wins), so a
// retry after the student has upgraded still targets the same subscription and the ledger
// can recognise the earlier grant.
const resolveGrantSubscription = async (record) => {
  const bound = record.metadata && record.metadata.grantSubscriptionId;

  if (bound) {
    return bound;
  }

  const student = await Student.findById(record.studentId);

  if (!student) {
    throw permanentError('Student not found for payment record');
  }

  if (!student.currentSubscriptionId) {
    throw new Error('No active subscription found. Cannot apply add-on.');
  }

  const updated = await PaymentRecord.findOneAndUpdate(
    { _id: record._id, 'metadata.grantSubscriptionId': { $exists: false } },
    { $set: { 'metadata.grantSubscriptionId': student.currentSubscriptionId } },
    { returnDocument: 'after' }
  );

  const fresh = updated || await PaymentRecord.findById(record._id);

  return fresh.metadata.grantSubscriptionId;
};

// Where this add-on payment is applied. It is bound to a subscription on the first attempt so a retry can
// recognise an earlier grant. If that subscription has since been replaced by an upgrade AND this payment was
// not yet counted on it, the credits must follow the student to the CURRENT subscription: granting them to a
// replaced subscription would silently lose them. A payment already counted on the old subscription stays
// there (the upgrade carried those credits over), so it is never granted twice.
// Returns { subscriptionId, zoneSubscriptionId }.
const resolveGrantTarget = async (record, addonId) => {
  const bound = await resolveGrantSubscription(record);
  const student = await Student.findById(record.studentId).select('currentSubscriptionId');
  const currentId = student && student.currentSubscriptionId;

  if (!currentId || String(currentId) === String(bound)) {
    return { subscriptionId: bound, zoneSubscriptionId: bound };
  }

  const alreadyCounted = await SubscriptionAddon.exists({ subscriptionId: bound, addonId, paymentRecordIds: record._id });

  if (alreadyCounted) {
    return { subscriptionId: bound, zoneSubscriptionId: currentId };
  }

  const rebound = await PaymentRecord.findOneAndUpdate(
    { _id: record._id, 'metadata.grantSubscriptionId': bound },
    { $set: { 'metadata.grantSubscriptionId': currentId } },
    { returnDocument: 'after' }
  );
  const fresh = rebound || await PaymentRecord.findById(record._id);
  const target = fresh.metadata.grantSubscriptionId;

  log('payment_fulfilment_rebind', { recordId: String(record._id), type: record.purchaseType });

  return { subscriptionId: target, zoneSubscriptionId: target };
};

// Counts this payment into SubscriptionAddon.quantity at most once. The quantity increment
// and the ledger entry are one atomic single-document update.
const grantAddonQuantity = async (subscriptionId, addonId, recordId) => {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const applied = await SubscriptionAddon.updateOne(
      { subscriptionId, addonId, paymentRecordIds: { $ne: recordId } },
      {
        $inc: { quantity: 1 },
        $push: { paymentRecordIds: recordId },
        $set: { paymentRecordId: recordId }
      }
    );

    if (applied.modifiedCount === 1) {
      return 'granted';
    }

    const alreadyCounted = await SubscriptionAddon.exists({
      subscriptionId,
      addonId,
      paymentRecordIds: recordId
    });

    if (alreadyCounted) {
      return 'already_granted';
    }

    // No document for this subscription and add-on yet: create it with the payment counted.
    try {
      await SubscriptionAddon.create({
        subscriptionId,
        addonId,
        quantity: 1,
        paymentRecordId: recordId,
        paymentRecordIds: [recordId]
      });

      return 'granted';
    } catch (error) {
      // Another payment created the document first; loop and apply to it.
      if (error.code !== 11000) {
        throw error;
      }
    }
  }

  throw new Error('Could not record add-on grant after repeated attempts');
};

const grantAddon = async (record) => {
  const metadata = record.metadata || {};
  const expectedType = record.purchaseType === 'zone_addon' ? 'zone' : 'jobs';
  const addon = await Addon.findById(metadata.addonId);

  if (!addon || addon.type !== expectedType) {
    throw permanentError('Add-on not found for payment record');
  }

  const { subscriptionId, zoneSubscriptionId } = await resolveGrantTarget(record, addon._id);

  await grantAddonQuantity(subscriptionId, addon._id, record._id);

  if (record.purchaseType === 'zone_addon' && !addon.unlockAllZones) {
    const zoneIds = Array.isArray(metadata.zoneIds) ? metadata.zoneIds : [];

    for (const zoneId of zoneIds) {
      await SubscriptionZone.updateOne(
        { subscriptionId: zoneSubscriptionId, zoneId },
        {
          $setOnInsert: {
            subscriptionId: zoneSubscriptionId,
            zoneId,
            source: 'addon',
            createdAt: new Date()
          }
        },
        { upsert: true }
      );
    }
  }

  return {};
};

const grantPayPerJob = async (record) => {
  const metadata = record.metadata || {};

  let purchase = metadata.purchaseId
    ? await PayPerJobPurchase.findById(metadata.purchaseId)
    : await PayPerJobPurchase.findOne({
      studentId: record.studentId,
      razorpayOrderId: record.razorpayOrderId
    });

  // The record is the first durable write for an order; the purchase may not exist yet (the
  // order was created but the purchase write never happened). Create it under the id
  // reserved in the record's metadata: a second creator hits the duplicate _id, so one order
  // can never end up with two purchases.
  if (!purchase && metadata.purchaseId && metadata.jobPostingId) {
    try {
      await PayPerJobPurchase.create({
        _id: metadata.purchaseId,
        studentId: record.studentId,
        jobPostingId: metadata.jobPostingId,
        amount: record.amount,
        currency: record.currency,
        razorpayOrderId: record.razorpayOrderId,
        status: 'pending'
      });
    } catch (error) {
      if (error.code !== 11000) {
        throw error;
      }
    }

    purchase = await PayPerJobPurchase.findById(metadata.purchaseId);
  }

  if (!purchase) {
    throw permanentError('Pay-per-job purchase not found for payment record');
  }

  // Already completed (an earlier attempt that stopped before finalizing the record).
  if (purchase.status === 'completed') {
    return {};
  }

  try {
    await PayPerJobPurchase.updateOne(
      { _id: purchase._id, status: { $ne: 'completed' } },
      { $set: { status: 'completed', completedAt: new Date(), paymentRecordId: record._id } }
    );
  } catch (error) {
    // The unique constraint on completed purchases: the student already has access to this
    // job through another payment. Account for this payment but grant nothing twice.
    if (error.code === 11000) {
      return {
        duplicateAccess: true,
        note: 'DUPLICATE_ACCESS_PAYMENT: the student already had access to this job. Flagged for refund review.'
      };
    }

    throw error;
  }

  return {};
};

const GRANTS = {
  subscription: grantSubscription,
  zone_addon: grantAddon,
  jobs_addon: grantAddon,
  pay_per_job: grantPayPerJob
};

// ---------------------------------------------------------------------------------------
// Fulfilment
// ---------------------------------------------------------------------------------------

const handleFailure = async (record, error, source) => {
  const conflictHandler = error && error.code ? POLICY_CONFLICT_HANDLERS[error.code] : null;
  const permanent = error && error.code === PERMANENT_ERROR_CODE;
  const overCap = (record.fulfilmentAttempts || 0) >= MAX_FULFILMENT_ATTEMPTS;
  const held = conflictHandler
    ? conflictHandler(error)
    : ((permanent || overCap)
      ? { reason: permanent ? 'PERMANENT_FAILURE' : 'MAX_ATTEMPTS_EXCEEDED', message: HELD_MESSAGE }
      : null);
  const message = held ? `${held.reason}: ${error.message}` : String(error && error.message ? error.message : error);

  // Back to pending (retryable) or, when a retry can never help, to the terminal 'held' state; never completed:
  // the payment record stays visible and recoverable either way. Only THIS caller's
  // own claim is released: the claim is identified by the time it was taken. If this caller was too slow and
  // another caller took the record over (after the stale-claim window), that caller's live claim must not be
  // reset by this caller's late failure.
  await PaymentRecord.updateOne(
    {
      _id: record._id,
      status: 'processing',
      ...(record.processingStartedAt ? { processingStartedAt: record.processingStartedAt } : {})
    },
    { $set: { status: held ? 'held' : 'pending', processingStartedAt: null, fulfilmentError: message.slice(0, 500) } }
  );

  log('payment_fulfilment', {
    outcome: held ? OUTCOME.HELD : OUTCOME.RETRYABLE_FAILURE,
    recordId: String(record._id),
    orderId: record.razorpayOrderId,
    type: record.purchaseType,
    source,
    error: message.slice(0, 200)
  });

  if (held) {
    return { status: OUTCOME.HELD, record, reason: held.reason, message: held.message };
  }

  return { status: OUTCOME.RETRYABLE_FAILURE, record, reason: 'FULFILMENT_FAILED', message };
};

/**
 * Fulfils one payment record. Safe to call repeatedly and concurrently.
 *
 * @param recordId  PaymentRecord _id
 * @param options   { source: 'checkout'|'webhook'|'order_guard'|'reconciliation',
 *                    payment: the gateway payment entity (id, order_id, amount, currency, status, ...) }
 * @returns { status: one of OUTCOME, record, subscriptionId?, reason?, message? }
 */
const fulfilPaymentRecord = async (recordId, { source, payment, retryHeld = false } = {}) => {
  const existing = await PaymentRecord.findById(recordId);

  if (!existing) {
    return { status: OUTCOME.NOT_FOUND };
  }

  // Completed records are never reprocessed.
  if (existing.status === 'completed' || existing.status === 'paid') {
    return { status: OUTCOME.ALREADY_FULFILLED, record: existing, subscriptionId: existing.subscriptionId };
  }

  if (existing.status === 'refunded') {
    return { status: OUTCOME.HELD, record: existing, reason: 'REFUNDED', message: 'This payment was refunded.' };
  }

  // A held payment is never retried automatically: only an explicit retry-held run touches it.
  if (existing.status === 'held' && !retryHeld) {
    return { status: OUTCOME.HELD, record: existing, reason: 'HELD_FOR_REVIEW', message: HELD_MESSAGE };
  }

  const problem = checkGatewayPayment(existing, payment, source);

  if (problem) {
    if (problem.kind === 'mismatch') {
      await PaymentRecord.updateOne(
        { _id: existing._id, status: { $in: ['pending', 'failed'] } },
        { $set: { status: 'failed', fulfilmentError: `${problem.reason}: gateway payment does not match the order` } }
      );

      log('payment_fulfilment', {
        outcome: OUTCOME.MISMATCH,
        recordId: String(existing._id),
        orderId: existing.razorpayOrderId,
        type: existing.purchaseType,
        source,
        reason: problem.reason
      });

      return { status: OUTCOME.MISMATCH, record: existing, reason: problem.reason };
    }

    return { status: OUTCOME.RETRYABLE_FAILURE, record: existing, reason: problem.reason, message: problem.reason };
  }

  const claimed = await claimRecord(existing._id, payment, { retryHeld });

  if (!claimed) {
    const latest = await PaymentRecord.findById(existing._id);

    if (latest && (latest.status === 'completed' || latest.status === 'paid')) {
      return { status: OUTCOME.ALREADY_FULFILLED, record: latest, subscriptionId: latest.subscriptionId };
    }

    // Another caller holds a fresh claim; it will complete or release the record.
    return { status: OUTCOME.IN_PROGRESS, record: latest || existing };
  }

  try {
    const grant = await GRANTS[claimed.purchaseType || 'subscription'](claimed);

    const finalized = await PaymentRecord.findOneAndUpdate(
      { _id: claimed._id, status: 'processing' },
      {
        $set: {
          status: 'completed',
          fulfilledAt: new Date(),
          processingStartedAt: null,
          fulfilmentError: grant.note || null,
          ...(grant.subscriptionId ? { subscriptionId: grant.subscriptionId } : {}),
          ...(payment && payment.method && !claimed.paymentMethod ? { paymentMethod: payment.method } : {}),
          gatewayResponse: mergeGatewayResponse(claimed.gatewayResponse, {
            ...buildPaymentDetails(payment),
            paymentCaptured: true,
            activationSource: source,
            fulfilledAt: new Date().toISOString(),
            ...(grant.subscriptionId ? { subscriptionId: String(grant.subscriptionId) } : {}),
            ...(grant.duplicateAccess ? { duplicateAccessPayment: true } : {})
          })
        }
      },
      { returnDocument: 'after' }
    );

    const record = finalized || await PaymentRecord.findById(claimed._id);

    log('payment_fulfilment', {
      outcome: OUTCOME.FULFILLED,
      recordId: String(claimed._id),
      orderId: claimed.razorpayOrderId,
      paymentId: payment && payment.id,
      type: claimed.purchaseType,
      source,
      duplicateAccess: Boolean(grant.duplicateAccess)
    });

    return {
      status: OUTCOME.FULFILLED,
      record,
      subscriptionId: (record && record.subscriptionId) || grant.subscriptionId
    };
  } catch (error) {
    return handleFailure(claimed, error, source);
  }
};

/**
 * Looks the order up at Razorpay and, if it has a captured payment, fulfils the record with
 * it. Used by the reconciliation script and by order creation for a paid, unfulfilled order.
 * Never creates records.
 */
const fulfilFromGateway = async (recordId, { source = 'reconciliation', dryRun = false, gatewayTimeoutMs = null, retryHeld = false } = {}) => {
  const record = await PaymentRecord.findById(recordId);

  if (!record) {
    return { status: OUTCOME.NOT_FOUND };
  }

  if (record.status === 'completed' || record.status === 'paid') {
    return { status: OUTCOME.ALREADY_FULFILLED, record, subscriptionId: record.subscriptionId };
  }

  if (record.status === 'held' && !retryHeld) {
    return { status: OUTCOME.HELD, record, reason: 'HELD_FOR_REVIEW', message: HELD_MESSAGE };
  }

  if (!record.razorpayOrderId) {
    return { status: OUTCOME.NO_CAPTURED_PAYMENT, record, reason: 'NO_ORDER_ID' };
  }

  const razorpay = getRazorpayInstance();

  // Only the gateway READ is bounded, and only when the caller asks (order creation does, while it holds
  // the order lock). On timeout this throws ORDER_CALL_TIMEOUT BEFORE any claim or grant, so nothing is
  // half-done; the caller must treat it as "payment status unknown", never as "not paid".
  const lookup = razorpay.orders.fetchPayments(record.razorpayOrderId);
  const result = gatewayTimeoutMs
    ? await withTimeout(lookup, gatewayTimeoutMs, 'Razorpay payment lookup')
    : await lookup;
  const captured = ((result && result.items) || []).find((item) => item.status === 'captured');

  if (!captured) {
    return { status: OUTCOME.NO_CAPTURED_PAYMENT, record, reason: 'NO_CAPTURED_PAYMENT' };
  }

  if (dryRun) {
    const problem = checkGatewayPayment(record, captured, source);

    return problem
      ? { status: problem.kind === 'mismatch' ? OUTCOME.MISMATCH : OUTCOME.RETRYABLE_FAILURE, record, reason: problem.reason, payment: captured }
      : { status: 'would_fulfil', record, payment: captured };
  }

  return fulfilPaymentRecord(record._id, { source, payment: captured, retryHeld });
};

module.exports = {
  OUTCOME,
  STALE_PROCESSING_MS,
  MAX_FULFILMENT_ATTEMPTS,
  HELD_MESSAGE,
  ACCEPTED_PAYMENT_STATUS,
  POLICY_CONFLICT_HANDLERS,
  fulfilPaymentRecord,
  fulfilFromGateway
};
