const crypto = require('crypto');
const mongoose = require('mongoose');
const geoip = require('geoip-lite');

const Student = require('../models/Student');
const ActiveSubscription = require('../models/ActiveSubscription');
const AvailableService = require('../models/AvailableService');
const PaymentRecord = require('../models/PaymentRecord');
const PayPerJobPurchase = require('../models/PayPerJobPurchase');
const {
  getRazorpayInstance,
  getRazorpayCredentials,
  RAZORPAY_CONFIG_ERROR_CODES
} = require('../services/razorpayService');
const { getSamePlanConflict } = require('./subscriptionController');
const {
  OUTCOME,
  fulfilPaymentRecord,
  fulfilFromGateway
} = require('../services/paymentFulfilmentService');
const orderLock = require('../services/orderLockService');

const SUPPORTED_CHECKOUT_CURRENCIES = new Set(['INR', 'USD']);
const COUNTRY_HEADER_KEYS = ['cf-ipcountry', 'x-vercel-ip-country', 'x-country-code'];
const RAZORPAY_CONFIGURATION_ERRORS = new Set(Object.values(RAZORPAY_CONFIG_ERROR_CODES));
const HANDLED_WEBHOOK_EVENTS = new Set(['payment.captured', 'order.paid']);

const isValidAmount = (value) => Number.isInteger(value) && value > 0;

const normalizeCurrency = (value, fallback = 'INR') => {
  const normalized = String(value || fallback).trim().toUpperCase();
  return SUPPORTED_CHECKOUT_CURRENCIES.has(normalized) ? normalized : null;
};

const buildReceipt = (serviceId) => `svc_${String(serviceId).slice(-8)}_${Date.now().toString(36)}`;

const getServicePrice = (service, currency) => {
  if (currency === 'INR') {
    return typeof service.priceINR === 'number' ? service.priceINR : service.price;
  }

  return typeof service.priceUSD === 'number' ? service.priceUSD : null;
};

const toSmallestUnit = (amount) => Math.round(Number(amount) * 100);

const timingSafeCompare = (left, right) => {
  const leftBuffer = Buffer.from(String(left || ''));
  const rightBuffer = Buffer.from(String(right || ''));

  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(leftBuffer, rightBuffer);
};

const getClientIp = (req) => {
  const forwardedFor = req.headers['x-forwarded-for'];

  if (typeof forwardedFor === 'string' && forwardedFor.trim()) {
    return forwardedFor.split(',')[0].trim();
  }

  const realIp = req.headers['x-real-ip'];

  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim();
  }

  return req.socket?.remoteAddress || null;
};

const normalizeCountryCode = (value) => {
  if (!value || typeof value !== 'string') {
    return null;
  }

  const normalized = value.trim().toUpperCase();
  return normalized.length === 2 ? normalized : null;
};

const getCountryCode = (req) => {
  for (const headerKey of COUNTRY_HEADER_KEYS) {
    const headerValue = normalizeCountryCode(req.headers[headerKey]);

    if (headerValue) {
      return headerValue;
    }
  }

  const clientIp = getClientIp(req);
  const geo = clientIp ? geoip.lookup(clientIp) : null;
  return normalizeCountryCode(geo?.country);
};

const buildWebhookSignature = (rawBody, secret) => {
  return crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');
};

const isRazorpayConfigurationError = (error) => (
  typeof error?.code === 'string' && RAZORPAY_CONFIGURATION_ERRORS.has(error.code)
);

// ---------------------------------------------------------------------------------------
// Payment records. Every purchase type gets a PaymentRecord when the order is created, so
// fulfilment never depends on the browser completing the verify call.
// ---------------------------------------------------------------------------------------

// A new payment record must carry a currency this system can sell in (INR or USD), and it must be the
// currency the gateway order was actually created in. Anything else would produce a record that can
// never match its payment, or that fulfils a purchase in a currency nobody priced. Throws before
// anything is written.
class PaymentRecordCurrencyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PaymentRecordCurrencyError';
    this.code = code;
  }
}

const assertRecordCurrency = (currency, order) => {
  const normalized = normalizeCurrency(currency, '');

  if (!normalized) {
    throw new PaymentRecordCurrencyError('UNSUPPORTED_CURRENCY', 'Unsupported payment currency');
  }

  const gatewayCurrency = order && order.currency ? String(order.currency).trim().toUpperCase() : null;

  if (gatewayCurrency && gatewayCurrency !== normalized) {
    throw new PaymentRecordCurrencyError('CURRENCY_MISMATCH', 'Payment record currency does not match the gateway order currency');
  }

  return normalized;
};

const createPendingPaymentRecord = ({
  studentId,
  purchaseType,
  amount,
  currency,
  order,
  serviceId = null,
  metadata = null
}) => Promise.resolve().then(() => PaymentRecord.create({
  studentId,
  serviceId,
  subscriptionId: null,
  amount,
  // Evaluated inside the promise chain on purpose: a currency error must reach the .catch below (and be logged
  // with the order id) just like a failed write, not escape as a synchronous throw before the chain exists.
  currency: assertRecordCurrency(currency, order),
  paymentDate: new Date(),
  status: 'pending',
  razorpayOrderId: order.id,
  transactionId: order.id,
  paymentGateway: 'razorpay',
  paymentMethod: null, // Will be set after payment (upi, card, netbanking, etc.)
  purchaseType,
  metadata,
  gatewayResponse: {
    orderCreatedAt: new Date().toISOString(),
    razorpayOrderStatus: order.status,
    amount: order.amount,
    currency: order.currency
  }
})).catch((error) => {
  // The gateway order exists but its record was not saved (or was refused: unsupported or mismatching
  // currency). The student is not given the order id (the request fails), and if it is ever paid, verify or
  // the webhook rebuilds the record from the order notes (ensureRecordForOrder), which itself refuses an
  // unsupported currency. Log it so the orphan order can be traced.
  console.error(JSON.stringify({
    event: 'payment_record_write_failed',
    orderId: order.id,
    type: purchaseType,
    ...(error && error.name === 'PaymentRecordCurrencyError' ? { reason: error.code } : {}),
    error: String(error && error.message).slice(0, 200)
  }));
  throw error;
});

// Rebuilds the PaymentRecord for an order that has none. That happens for orders placed before
// records were created at order time, and for an order Razorpay created but whose record write
// then failed. Everything needed is on the order's notes, which OUR server set when it created
// the order, so a later verify or webhook can still fulfil the payment instead of losing it.
// `student` is given for checkout (the order must belong to them); the webhook resolves the
// student from the notes. Creating the record is the serialisation point: the unique
// razorpayOrderId means concurrent callers end up with one record. Returns null only when the
// order is genuinely not ours or does not exist; any other failure is thrown so the caller
// does not acknowledge a payment it could not account for.
const ensureRecordForOrder = async ({ orderId, student = null }) => {
  const existing = await PaymentRecord.findOne({
    razorpayOrderId: orderId,
    ...(student ? { studentId: student._id } : {})
  });

  if (existing) {
    return existing;
  }

  let owner = student;
  let seed = null;

  // Pay-per-job orders placed before this change have a purchase but no record.
  if (student) {
    const purchase = await PayPerJobPurchase.findOne({ studentId: student._id, razorpayOrderId: orderId });

    if (purchase) {
      seed = {
        purchaseType: 'pay_per_job',
        amount: purchase.amount,
        currency: purchase.currency,
        metadata: { jobPostingId: String(purchase.jobPostingId), purchaseId: String(purchase._id) }
      };
    }
  }

  if (!seed) {
    let order = null;

    try {
      order = await getRazorpayInstance().orders.fetch(orderId);
    } catch (fetchError) {
      // Razorpay says the order does not exist: not ours. Anything else (network, gateway)
      // must not be treated as "unknown order".
      if (fetchError.statusCode === 400 || fetchError.statusCode === 404) {
        return null;
      }

      throw fetchError;
    }

    const notes = (order && order.notes) || {};

    if (!notes.studentId || (student && notes.studentId !== String(student._id))) {
      return null;
    }

    owner = owner || await Student.findById(notes.studentId);

    if (!owner) {
      return null;
    }

    const base = { amount: order.amount / 100, currency: order.currency };

    if (notes.type === 'jobs_addon') {
      seed = { ...base, purchaseType: 'jobs_addon', metadata: { addonId: notes.addonId } };
    } else if (notes.type === 'zone_addon') {
      let zoneIds = [];

      if (notes.zoneIds && notes.zoneIds !== 'all') {
        try {
          zoneIds = JSON.parse(notes.zoneIds);
        } catch (parseError) {
          return null;
        }
      }

      seed = { ...base, purchaseType: 'zone_addon', metadata: { addonId: notes.addonId, zoneIds } };
    } else if (notes.type === 'pay_per_job' && notes.jobPostingId) {
      // The purchase id is reserved here and the purchase itself is created idempotently by
      // fulfilment, so recovery can never produce two purchases for one order.
      seed = {
        ...base,
        purchaseType: 'pay_per_job',
        metadata: { jobPostingId: String(notes.jobPostingId), purchaseId: String(new mongoose.Types.ObjectId()) }
      };
    } else if (!notes.type && notes.serviceId) {
      seed = { ...base, purchaseType: 'subscription', serviceId: notes.serviceId };
    } else {
      return null;
    }
  }

  // This system only sells in INR and USD, so an order in any other currency cannot be one of ours. It is
  // not rebuilt into a record (nothing is fulfilled for it); it is logged so it can be looked at, and
  // treated like an unknown order so the webhook does not retry it forever.
  if (!normalizeCurrency(seed.currency, '')) {
    console.error(JSON.stringify({
      event: 'payment_record_rebuild_rejected',
      reason: 'UNSUPPORTED_CURRENCY',
      orderId,
      currency: String(seed.currency || '').slice(0, 8)
    }));
    return null;
  }

  try {
    return await createPendingPaymentRecord({
      studentId: owner._id,
      order: { id: orderId },
      ...seed
    });
  } catch (error) {
    // A concurrent verify or webhook created it first.
    if (error.code === 11000) {
      return PaymentRecord.findOne({ razorpayOrderId: orderId, studentId: owner._id });
    }

    throw error;
  }
};

// ---------------------------------------------------------------------------------------
// Verification (checkout). One flow for all four purchase types.
//
// Responses:
//   200  fulfilled (also a replay of an already fulfilled payment): existing success fields
//   202  PAYMENT_PROCESSING: payment is valid but fulfilment is pending, in progress or held.
//        success is false and entitlement is NOT complete; it is safe to call again.
//   400  missing fields / invalid signature / wrong order type
//   404  no matching payment record for this student
//   409  PAYMENT_MISMATCH: the gateway payment does not match the order
// ---------------------------------------------------------------------------------------

const PROCESSING_MESSAGE = 'Your payment was received and is being applied to your account. Please do not pay again; check again in a moment.';

const sendProcessing = (res, outcome) => res.status(202).json({
  success: false,
  code: 'PAYMENT_PROCESSING',
  ...(outcome && outcome.reason ? { reason: outcome.reason } : {}),
  message: outcome && outcome.status === OUTCOME.HELD && outcome.message
    ? outcome.message
    : PROCESSING_MESSAGE
});

const readVerifyFields = (body = {}) => {
  // Accept both Razorpay's format (razorpay_order_id) and camelCase (orderId)
  const orderId = body.razorpay_order_id || body.orderId;
  const paymentId = body.razorpay_payment_id || body.paymentId;
  const signature = body.razorpay_signature || body.signature;

  return orderId && paymentId && signature ? { orderId, paymentId, signature } : null;
};

const verifyAndFulfil = async (req, res, { allowedTypes, failureMessage, buildSuccess }) => {
  try {
    const fields = readVerifyFields(req.body);

    if (!fields) {
      return res.status(400).json({ error: 'orderId, paymentId, and signature are required' });
    }

    const { orderId, paymentId, signature } = fields;
    const { keySecret } = getRazorpayCredentials();
    const generatedSignature = crypto
      .createHmac('sha256', keySecret)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    if (!timingSafeCompare(generatedSignature, signature)) {
      return res.status(400).json({ error: 'Invalid payment signature' });
    }

    const student = await Student.findOne({ userId: req.user.userId });

    if (!student) {
      return res.status(404).json({ error: 'Student not found' });
    }

    const record = await ensureRecordForOrder({ orderId, student });

    if (!record) {
      return res.status(404).json({ error: 'Payment record not found for this order' });
    }

    if (!allowedTypes.includes(record.purchaseType || 'subscription')) {
      return res.status(400).json({ error: 'Invalid order type' });
    }

    // The gateway's own view of the payment (amount, currency, status). If it cannot be
    // read right now the payment cannot be confirmed yet, so report it as still processing;
    // the webhook or reconciliation will fulfil it.
    let payment;

    try {
      payment = await getRazorpayInstance().payments.fetch(paymentId);
    } catch (fetchError) {
      console.error('Failed to fetch payment details:', fetchError.message);
      return sendProcessing(res, { reason: 'GATEWAY_UNAVAILABLE' });
    }

    const outcome = await fulfilPaymentRecord(record._id, { source: 'checkout', payment });

    if (outcome.status === OUTCOME.FULFILLED || outcome.status === OUTCOME.ALREADY_FULFILLED) {
      return res.json(await buildSuccess({ record: outcome.record, orderId, paymentId }));
    }

    if (outcome.status === OUTCOME.MISMATCH) {
      return res.status(409).json({
        success: false,
        code: 'PAYMENT_MISMATCH',
        error: 'The payment does not match the order. Please contact support.'
      });
    }

    if (outcome.status === OUTCOME.NOT_FOUND) {
      return res.status(404).json({ error: 'Payment record not found for this order' });
    }

    return sendProcessing(res, outcome);
  } catch (error) {
    console.error('Payment verification error:', error);

    if (isRazorpayConfigurationError(error)) {
      return res.status(500).json({ error: error.message });
    }

    return res.status(500).json({ error: failureMessage });
  }
};

exports.getGeoLocation = async (req, res) => {
  try {
    const country = getCountryCode(req);
    const isIndian = country ? country === 'IN' : true;
    const currency = isIndian ? 'INR' : 'USD';

    return res.json({
      country,
      currency,
      isIndian
    });
  } catch (error) {
    console.error('Geo location lookup error:', error);

    return res.json({
      country: null,
      currency: 'INR',
      isIndian: true
    });
  }
};

exports.createOrder = async (req, res) => {
  try {
    const amount = Number(req.body?.amount);

    if (!req.body?.serviceId && isValidAmount(amount)) {
      if (String(process.env.ENABLE_LEGACY_AMOUNT_ORDERS || '').toLowerCase() !== 'true') {
        return res.status(400).json({
          error: 'Valid serviceId is required. Amount-only orders are deprecated and disabled.',
          code: 'LEGACY_AMOUNT_ORDER_DISABLED'
        });
      }

      const { keyId } = getRazorpayCredentials();
      const razorpay = getRazorpayInstance();
      const order = await razorpay.orders.create({
        amount,
        currency: 'INR'
      });

      console.warn(JSON.stringify({
        event: 'legacy_amount_order_used',
        userId: String(req.user.userId),
        amount,
        orderId: order.id
      }));

      res.setHeader('Deprecation', 'true');
      res.setHeader('Sunset', 'Sat, 01 Aug 2026 00:00:00 GMT');

      return res.status(201).json({
        success: true,
        order,
        keyId
      });
    }

    const { serviceId } = req.body || {};
    const currency = normalizeCurrency(req.body?.currency, 'INR');

    if (!serviceId || !mongoose.Types.ObjectId.isValid(serviceId)) {
      return res.status(400).json({ error: 'Valid serviceId is required' });
    }

    if (!currency) {
      return res.status(400).json({ error: 'currency must be INR or USD' });
    }

    const { keyId } = getRazorpayCredentials();

    const student = await Student.findOne({ userId: req.user.userId });

    if (!student) {
      return res.status(404).json({ error: 'Student not found' });
    }

    const service = await AvailableService.findOne({ _id: serviceId, isActive: true });

    if (!service) {
      return res.status(404).json({ error: 'Subscription service not found' });
    }

    // Reject a same-plan purchase before the student pays (same rule the subscription
    // service applies when it creates the subscription).
    const samePlanConflict = await getSamePlanConflict(student, service);

    if (samePlanConflict) {
      return res.status(400).json({ error: samePlanConflict.message, code: samePlanConflict.code });
    }

    const selectedPrice = getServicePrice(service, currency);

    if (typeof selectedPrice !== 'number' || selectedPrice < 0) {
      return res.status(400).json({ error: 'Service price is not configured for the selected currency' });
    }

    const payableAmount = toSmallestUnit(selectedPrice);

    if (!isValidAmount(payableAmount)) {
      return res.status(400).json({ error: 'Service price must be greater than zero' });
    }

    // One order at a time per student and plan. Without this, two requests that arrive together both find
    // no pending record and both create a Razorpay order (two orders for one purchase). The plan is the
    // purchase identity, passed through the key builder's generic target field. The CURRENCY is deliberately
    // NOT part of the key: a student switching between INR and USD must not end up with two payable orders
    // for the same plan, so a pending order in the other currency is invalidated below and replaced.
    const purchaseKey = orderLock.buildPurchaseKey({
      studentId: student._id,
      purchaseType: 'subscription',
      addonId: String(service._id)
    });

    const outcome = await orderLock.withOrderLock(purchaseKey, { studentId: student._id, purchaseType: 'subscription' }, async (lock) => {
      // An earlier order for the same student and plan, in any currency, that has not completed.
      const existingPendingOrder = await PaymentRecord.findOne({
        studentId: student._id,
        serviceId: service._id,
        status: { $in: ['pending', 'processing', 'held'] }
      }).sort({ createdAt: -1 });

      // A held payment for this plan wins over any newer open record: the student must not pay again.
      if (existingPendingOrder && (existingPendingOrder.status === 'held' || await PaymentRecord.exists({ studentId: student._id, serviceId: service._id, status: 'held' }))) {
        return { status: 409, body: heldForReviewBody('plan') };
      }

      if (existingPendingOrder) {
        let existingOrder = null;

        try {
          // Bounded like the order creation below: a gateway that never answers must not keep the lock
          // (and the student's request) open until the lock expires.
          existingOrder = await orderLock.withTimeout(
            getRazorpayInstance().orders.fetch(existingPendingOrder.razorpayOrderId),
            orderLock.timings.razorpayWaitMs,
            'Razorpay order lookup'
          );
        } catch (fetchError) {
          if (fetchError.code === 'ORDER_CALL_TIMEOUT') {
            // Nothing is created: without knowing the earlier order's state a new order could be a second one.
            console.error(JSON.stringify({ event: 'order_lookup_timeout', label: 'subscription createOrder' }));
            return { status: 503, body: GATEWAY_TIMEOUT_BODY };
          }

          // Only treat the order as gone when Razorpay says it does not exist. A network or
          // gateway error must not start a second order for a payment that may have succeeded.
          if (fetchError.statusCode !== 400 && fetchError.statusCode !== 404) {
            console.error('Could not check previous order:', fetchError.message);
            return { status: 503, body: { error: 'Could not check your previous order. Please try again.' } };
          }
        }

        const checked = await resolveOrderWithPayments(existingOrder, payableAmount, currency);

        if (checked.failure) {
          return { status: 503, body: checked.failure === 'timeout' ? GATEWAY_TIMEOUT_BODY : PAYMENT_CHECK_FAILED_BODY };
        }

        existingOrder = checked.order;

        // The lookup can take a while. If this request's lock expired meanwhile and another request took
        // over, that request now owns the purchase: this one must not reuse, invalidate or fulfil anything.
        if (!(await orderLock.verifyStillOwner(lock))) {
          console.error(JSON.stringify({
            event: 'order_lock_lost',
            stage: 'earlier_order_check',
            type: 'subscription',
            studentId: String(student._id)
          }));

          return { status: 409, body: PAYMENT_IN_PROGRESS_BODY };
        }

        // 'created' (open) and 'attempted' (a payment was tried on it) are both still payable on the SAME order.
        // An attempted order is ALWAYS reused, never replaced (even if currency/price changed): a payment may be
        // in flight on it, and issuing a new order would let the student pay twice for one purchase.
        if (existingOrder && (existingOrder.status === 'created' || existingOrder.status === 'attempted')) {
          if (existingOrder.status === 'attempted' || (existingOrder.amount === payableAmount && existingOrder.currency === currency)) {
            return {
              status: 200,
              body: {
                orderId: existingOrder.id,
                amount: existingOrder.amount,
                currency: existingOrder.currency,
                key: keyId,
                serviceName: service.name,
                reused: true
              }
            };
          }

          // The price or the currency changed since that order was created: it is stale. Invalidate it only if
          // nobody has claimed or completed it in the meantime; otherwise do not create another payable order.
          const invalidated = await invalidateRecordIfOpen(
            existingPendingOrder,
            existingOrder,
            existingOrder.currency === currency ? 'price_changed' : 'currency_changed'
          );

          if (!invalidated) {
            return { status: 409, body: paymentRecordChangedBody('plan') };
          }
        } else if (existingOrder && existingOrder.status === 'paid') {
          // Already paid but never fulfilled. Do not issue a new order or treat this as a
          // retry of the payment: fulfil the existing payment, or tell the student it is
          // still being applied.
          let fulfilment;

          try {
            fulfilment = await fulfilFromGateway(existingPendingOrder._id, {
              source: 'order_guard',
              gatewayTimeoutMs: orderLock.timings.razorpayWaitMs
            });
          } catch (lookupError) {
            if (lookupError && lookupError.code === 'ORDER_CALL_TIMEOUT') {
              // The earlier order is PAID but the gateway did not answer in time, so its status is unknown:
              // never offer a new payment; keep the purchase locked on the client.
              console.error(JSON.stringify({ event: 'payment_lookup_timeout', label: 'subscription createOrder' }));
              return { status: 409, body: paymentLookupTimeoutBody('plan') };
            }

            throw lookupError;
          }

          if (fulfilment.status === OUTCOME.FULFILLED || fulfilment.status === OUTCOME.ALREADY_FULFILLED) {
            return {
              status: 409,
              body: {
                error: 'Your previous payment for this plan has now been applied to your account.',
                code: 'PAYMENT_ALREADY_APPLIED'
              }
            };
          }

          return {
            status: 409,
            body: {
              error: fulfilment.status === OUTCOME.HELD && fulfilment.message
                ? fulfilment.message
                : 'A previous payment for this plan is still being applied to your account. Please do not pay again.',
              code: 'PAYMENT_PENDING_FULFILMENT',
              ...(fulfilment.reason ? { reason: fulfilment.reason } : {})
            }
          };
        } else {
          // The gateway no longer knows the order (or reports a state with no payable order): invalidate and
          // re-order, but only if nobody has claimed or completed the record in the meantime.
          const invalidated = await invalidateRecordIfOpen(existingPendingOrder, existingOrder);

          if (!invalidated) {
            return { status: 409, body: paymentRecordChangedBody('plan') };
          }
        }
      }

      // Stop waiting for a slow gateway well before the lock could expire. The call cannot be
      // aborted, so a late order is an unexposed orphan (never paid through the UI).
      const order = await orderLock.withTimeout(
        getRazorpayInstance().orders.create({
          amount: payableAmount,
          currency,
          receipt: buildReceipt(service._id),
          notes: {
            serviceId: String(service._id),
            studentId: String(student._id)
          }
        }),
        orderLock.timings.razorpayWaitMs,
        'Razorpay order creation'
      );

      // Commit check: still the owner, with margin left. A request that lost its lock while waiting
      // for Razorpay must not expose or record its order.
      if (!(await orderLock.verifyStillOwner(lock))) {
        console.error(JSON.stringify({
          event: 'order_lock_lost',
          orderId: order.id,
          type: 'subscription',
          studentId: String(student._id)
        }));

        return { status: 409, body: PAYMENT_IN_PROGRESS_BODY };
      }

      await createPendingPaymentRecord({
        studentId: student._id,
        serviceId: service._id,
        purchaseType: 'subscription',
        amount: selectedPrice,
        currency,
        order
      });

      return {
        status: 201,
        body: {
          orderId: order.id,
          amount: order.amount,
          currency: order.currency,
          key: keyId,
          serviceName: service.name
        }
      };
    });

    if (!outcome.acquired) {
      return res.status(409).json(PAYMENT_IN_PROGRESS_BODY);
    }

    return res.status(outcome.result.status).json(outcome.result.body);
  } catch (error) {
    if (error && error.code === 'ORDER_CALL_TIMEOUT') {
      console.error(JSON.stringify({ event: 'order_create_timeout', label: 'subscription createOrder' }));
      return res.status(503).json(GATEWAY_TIMEOUT_BODY);
    }

    console.error('Razorpay create order error:', error.message);

    if (isRazorpayConfigurationError(error)) {
      return res.status(500).json({ error: error.message });
    }

    if (error.statusCode === 401 || error.description === 'Authentication failed') {
      return res.status(500).json({
        error: 'Razorpay authentication failed. Check RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.'
      });
    }

    return res.status(500).json({ error: 'Failed to create payment order' });
  }
};

exports.verifyPayment = (req, res) => verifyAndFulfil(req, res, {
  allowedTypes: ['subscription'],
  failureMessage: 'Failed to verify payment',
  buildSuccess: async ({ record, orderId, paymentId }) => {
    const payment = {
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId
    };

    const activatedSubscription = record.subscriptionId
      ? await ActiveSubscription.findById(record.subscriptionId).populate('serviceId', 'name tier maxApplications')
      : null;

    if (!activatedSubscription) {
      return { success: true, message: 'Payment verified successfully', payment };
    }

    return {
      success: true,
      message: 'Payment verified and subscription activated',
      payment,
      subscription: {
        id: activatedSubscription._id,
        plan: activatedSubscription.serviceId?.name || null,
        tier: activatedSubscription.serviceId?.tier || null,
        maxApplications: activatedSubscription.serviceId?.maxApplications || null,
        status: activatedSubscription.status,
        startDate: activatedSubscription.startDate
      }
    };
  }
});

exports.handleWebhook = async (req, res) => {
  try {
    const webhookSignature = req.headers['x-razorpay-signature'];
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;

    if (!webhookSecret) {
      // Not configured: say so loudly (and let Razorpay retry) instead of acknowledging.
      console.error('Razorpay webhook secret is not configured');
      return res.status(503).json({ received: false, error: 'Webhook is not configured' });
    }

    if (!webhookSignature) {
      console.error('Razorpay webhook missing X-Razorpay-Signature header');
      return res.status(400).json({ received: false, error: 'Missing signature' });
    }

    // The signature covers the exact bytes Razorpay sent. Without them it cannot be checked, so the request is
    // refused: re-serialising the parsed body would not reproduce those bytes.
    if (!req.rawBody) {
      console.error('Razorpay webhook raw body is not available');
      return res.status(400).json({ received: false, error: 'Missing body' });
    }

    const rawBody = req.rawBody;
    const generatedSignature = buildWebhookSignature(rawBody, webhookSecret);

    if (!timingSafeCompare(generatedSignature, webhookSignature)) {
      console.error('Invalid Razorpay webhook signature');
      return res.status(400).json({ received: false, error: 'Invalid signature' });
    }

    const event = req.body || {};

    // Logged only after the signature is verified (the event name is attacker-controlled until then).
    console.log('Webhook event received:', String(event.event).slice(0, 64));

    if (!HANDLED_WEBHOOK_EVENTS.has(event.event)) {
      return res.status(200).json({ received: true });
    }

    const paymentEntity = event.payload?.payment?.entity || {};
    const razorpayOrderId = paymentEntity.order_id || event.payload?.order?.entity?.id;

    if (!razorpayOrderId) {
      console.error('Webhook payload is missing order_id');
      return res.status(200).json({ received: true });
    }

    // A paid order with no record (its record write failed after Razorpay created the order,
    // or it predates records) is rebuilt from the order notes, never silently acknowledged.
    const paymentRecord = (await PaymentRecord.findOne({ razorpayOrderId }))
      || (await ensureRecordForOrder({ orderId: razorpayOrderId }));

    if (!paymentRecord) {
      console.log('No PaymentRecord found for order:', razorpayOrderId);
      return res.status(200).json({ received: true });
    }

    // A webhook with no usable payment entity (only an order entity, or a trimmed payload) says nothing about
    // the payment itself. Judging it as a payment would read as an order mismatch and mark a good record failed,
    // so in that case the gateway is asked instead; only a captured payment found there is fulfilled.
    const hasPaymentEntity = Boolean(paymentEntity.id && paymentEntity.order_id);
    const outcome = hasPaymentEntity
      ? await fulfilPaymentRecord(paymentRecord._id, { source: 'webhook', payment: paymentEntity })
      : await fulfilFromGateway(paymentRecord._id, { source: 'webhook' });

    // Anything still unfinished that a retry can fix is NOT acknowledged, so Razorpay
    // redelivers. Completed, held-for-review and mismatched payments are acknowledged: a
    // redelivery would not change them, and they stay visible on the payment record.
    // An order-level event with no captured payment at the gateway yet is retried too: the capture may follow.
    if (
      outcome.status === OUTCOME.IN_PROGRESS
      || outcome.status === OUTCOME.RETRYABLE_FAILURE
      || (!hasPaymentEntity && outcome.status === OUTCOME.NO_CAPTURED_PAYMENT && isRecentRecord(paymentRecord))
    ) {
      return res.status(503).json({ received: false, retry: true });
    }

    return res.status(200).json({ received: true });
  } catch (error) {
    console.error('Razorpay webhook error:', error);
    return res.status(500).json({ received: false });
  }
};

// ---------------------------------------------------------------------------------------
// Add-on and pay-per-job order creation. Creating the payable order for the same student and
// purchase is serialised by the order lock, and an earlier unpaid order for that purchase is
// reused, applied or invalidated before a new payable order is created. (The subscription
// createOrder uses the same lock, keyed by student, plan and currency, around its own existing
// reuse and invalidation logic.) See orderLockService for exactly what the lock does
// and does not guarantee; in particular it does not guarantee that only one Razorpay order is
// ever created, and exactly-once fulfilment is the fulfilment service's job.
// ---------------------------------------------------------------------------------------

const PAYMENT_IN_PROGRESS_BODY = {
  error: 'Another payment attempt for this purchase is already in progress. Please wait a moment and try again.',
  code: 'PAYMENT_IN_PROGRESS'
};

// Answer when an earlier order is paid but the gateway did not answer the payment lookup in time. The
// client already treats PAYMENT_PENDING_FULFILMENT as "keep the purchase locked, do not pay again".
const paymentLookupTimeoutBody = (what) => ({
  error: `A previous payment for this ${what} is still being applied to your account. Please do not pay again.`,
  code: 'PAYMENT_PENDING_FULFILMENT',
  reason: 'GATEWAY_TIMEOUT'
});

const GATEWAY_TIMEOUT_BODY = {
  error: 'The payment service did not respond in time. Please try again.',
  code: 'PAYMENT_GATEWAY_TIMEOUT'
};

// Records created before purchase keys existed are matched by recomputing the key from their metadata.
const recordPurchaseKey = (record) => (
  (record.metadata && record.metadata.purchaseKey) || orderLock.buildPurchaseKey({
    studentId: record.studentId,
    purchaseType: record.purchaseType,
    addonId: record.metadata && record.metadata.addonId,
    zoneIds: record.metadata && record.metadata.zoneIds,
    jobPostingId: record.metadata && record.metadata.jobPostingId
  })
);

const findPriorPurchaseRecord = async ({ studentId, purchaseType, purchaseKey }) => {
  const candidates = await PaymentRecord.find({
    studentId,
    purchaseType,
    status: { $in: ['pending', 'processing', 'held'] }
  }).sort({ createdAt: -1 });

  const matching = candidates.filter((record) => recordPurchaseKey(record) === purchaseKey);

  // A held payment for this purchase wins over any newer open record: the student must not pay again.
  return matching.find((record) => record.status === 'held') || matching[0] || null;
};

// Marks an earlier unpaid record as failed so a new order can replace it, but ONLY while the record is still
// open (pending or already failed). The check and the write are one atomic update, so a record that was paid,
// claimed for fulfilment or completed between the gateway lookup and this write is never overwritten.
// Returns true when the record was invalidated (or already failed); false when it changed under us, in which
// case the caller must NOT issue a new payable order.
const invalidateRecordIfOpen = async (record, existingOrder, reason = null) => {
  const result = await PaymentRecord.updateOne(
    { _id: record._id, status: { $in: ['pending', 'failed'] } },
    {
      $set: {
        status: 'failed',
        gatewayResponse: {
          ...(record.gatewayResponse || {}),
          invalidatedAt: new Date().toISOString(),
          razorpayStatus: existingOrder ? existingOrder.status : 'not_found',
          ...(reason ? { reason } : {})
        }
      }
    }
  );

  if (result.matchedCount !== 1) {
    console.error(JSON.stringify({
      event: 'payment_record_changed_during_check',
      recordId: String(record._id),
      type: record.purchaseType
    }));
    return false;
  }

  return true;
};

const PAYMENT_CHECK_FAILED_BODY = { error: 'Could not check your previous order. Please try again.' };

// A payment received but not applied, kept for review: a new order for the same purchase is refused explicitly
// (the student must not pay again) instead of being blocked by a record that looks endlessly pending.
// An order-level event with no captured payment is only worth redelivering while the order is young; an old one
// (for example a manual-capture account) is left to reconciliation instead of a long retry storm against the gateway.
const isRecentRecord = (record) => Date.now() - new Date(record.createdAt).getTime() < 24 * 60 * 60 * 1000;

const heldForReviewBody = (what) => ({
  error: `Your earlier payment for this ${what} was received but could not be applied automatically. It has been kept for review. Please do not pay again; contact support.`,
  code: 'PAYMENT_HELD_FOR_REVIEW'
});

// The gateway's order status can lag behind its payments (or the order may be stale after a price change). Before
// an earlier order may be invalidated, look at its PAYMENTS: a captured payment means the order is paid and must be
// fulfilled, an authorized or in-flight one means it must be reused, and only an order with no live payment may be
// replaced. If the payments cannot be read, nothing is replaced. Returns { order } or { failure: 'timeout' | 'error' }.
const resolveOrderWithPayments = async (order, payableAmount, currency) => {
  const sameOpenOrder = order && order.status === 'created' && order.amount === payableAmount && order.currency === currency;

  if (!order || order.status === 'attempted' || order.status === 'paid' || sameOpenOrder) {
    return { order };
  }

  let result;

  try {
    result = await orderLock.withTimeout(
      getRazorpayInstance().orders.fetchPayments(order.id),
      orderLock.timings.razorpayWaitMs,
      'Razorpay payment lookup'
    );
  } catch (lookupError) {
    if (lookupError && lookupError.code === 'ORDER_CALL_TIMEOUT') {
      console.error(JSON.stringify({ event: 'order_payments_lookup_timeout' }));
      return { failure: 'timeout' };
    }

    console.error('Could not check payments of previous order:', lookupError && lookupError.message);
    return { failure: 'error' };
  }

  const payments = (result && result.items) || [];

  if (payments.some((payment) => payment.status === 'captured')) {
    return { order: { ...order, status: 'paid' } };
  }

  if (payments.some((payment) => payment.status === 'authorized' || payment.status === 'created')) {
    return { order: { ...order, status: 'attempted' } };
  }

  return { order };
};

const paymentRecordChangedBody = (what) => ({
  error: `A previous payment for this ${what} is still being applied to your account. Please do not pay again.`,
  code: 'PAYMENT_PENDING_FULFILMENT'
});

// Decides what to do about an earlier unpaid order for the same purchase:
//   reuse    - Razorpay says it is still open with the same amount and currency
//   respond  - it is paid but not yet applied (never issue a second payable order), or it could
//              not be checked right now
//   proceed  - it is stale or gone and has been invalidated; a new order may be created
const resolvePriorPurchaseOrder = async ({ record, payableAmount, currency, lock }) => {
  if (record.status === 'held') {
    return { action: 'respond', status: 409, body: heldForReviewBody('purchase') };
  }

  let existingOrder = null;

  try {
    // Bounded like the other gateway calls made while the order lock is held: a gateway that never answers
    // must not keep the lock (and the student's request) open until the lock expires.
    existingOrder = await orderLock.withTimeout(
      getRazorpayInstance().orders.fetch(record.razorpayOrderId),
      orderLock.timings.razorpayWaitMs,
      'Razorpay order lookup'
    );
  } catch (fetchError) {
    if (fetchError.code === 'ORDER_CALL_TIMEOUT') {
      // Nothing is created: without knowing the earlier order's state a new order could be a second one.
      console.error(JSON.stringify({ event: 'order_lookup_timeout', label: 'purchase order guard' }));
      return { action: 'respond', status: 503, body: GATEWAY_TIMEOUT_BODY };
    }

    // Only treat the order as gone when Razorpay says it does not exist. A network or gateway
    // error must not start a second order for a payment that may have succeeded.
    if (fetchError.statusCode !== 400 && fetchError.statusCode !== 404) {
      console.error('Could not check previous order:', fetchError.message);
      return {
        action: 'respond',
        status: 503,
        body: { error: 'Could not check your previous order. Please try again.' }
      };
    }
  }

  const checked = await resolveOrderWithPayments(existingOrder, payableAmount, currency);

  if (checked.failure) {
    return {
      action: 'respond',
      status: 503,
      body: checked.failure === 'timeout' ? GATEWAY_TIMEOUT_BODY : PAYMENT_CHECK_FAILED_BODY
    };
  }

  existingOrder = checked.order;

  // The lookup can take a while. If this request's lock expired meanwhile and another request took over, that
  // request now owns the purchase: this one must not reuse, invalidate or fulfil anything.
  if (lock && !(await orderLock.verifyStillOwner(lock))) {
    console.error(JSON.stringify({ event: 'order_lock_lost', stage: 'earlier_order_check', type: record.purchaseType }));
    return { action: 'respond', status: 409, body: PAYMENT_IN_PROGRESS_BODY };
  }

  // 'created' (open) and 'attempted' (a payment was tried on it) are both still payable on the SAME order.
  // An attempted order is ALWAYS reused, never replaced (even if currency/price changed): a payment may be in flight on it.
  if (existingOrder && (existingOrder.status === 'created' || existingOrder.status === 'attempted')) {
    if (existingOrder.status === 'attempted' || (existingOrder.amount === payableAmount && existingOrder.currency === currency)) {
      return { action: 'reuse', order: existingOrder, record };
    }

    if (!(await invalidateRecordIfOpen(record, existingOrder, existingOrder.currency === currency ? 'price_changed' : 'currency_changed'))) {
      return { action: 'respond', status: 409, body: paymentRecordChangedBody('purchase') };
    }

    return { action: 'proceed' };
  }

  if (existingOrder && existingOrder.status === 'paid') {
    let outcome;

    try {
      outcome = await fulfilFromGateway(record._id, {
        source: 'order_guard',
        gatewayTimeoutMs: orderLock.timings.razorpayWaitMs
      });
    } catch (lookupError) {
      if (lookupError && lookupError.code === 'ORDER_CALL_TIMEOUT') {
        // Paid earlier order, gateway silent: status unknown, so no new payment is offered.
        console.error(JSON.stringify({ event: 'payment_lookup_timeout', label: 'purchase order guard' }));
        return { action: 'respond', status: 409, body: paymentLookupTimeoutBody('purchase') };
      }

      throw lookupError;
    }

    if (outcome.status === OUTCOME.FULFILLED || outcome.status === OUTCOME.ALREADY_FULFILLED) {
      return {
        action: 'respond',
        status: 409,
        body: {
          error: 'Your previous payment for this purchase has now been applied to your account.',
          code: 'PAYMENT_ALREADY_APPLIED'
        }
      };
    }

    return {
      action: 'respond',
      status: 409,
      body: {
        error: outcome.status === OUTCOME.HELD && outcome.message
          ? outcome.message
          : 'A previous payment for this purchase is still being applied to your account. Please do not pay again.',
        code: 'PAYMENT_PENDING_FULFILMENT',
        ...(outcome.reason ? { reason: outcome.reason } : {})
      }
    };
  }

  // The gateway no longer knows the order: invalidate it and re-order, but only if nobody has claimed or
  // completed the record in the meantime.
  if (!(await invalidateRecordIfOpen(record, existingOrder))) {
    return { action: 'respond', status: 409, body: paymentRecordChangedBody('purchase') };
  }

  return { action: 'proceed' };
};

// Creates (or reuses) the payable order for one add-on / pay-per-job purchase while holding the
// order lock. Returns { action: 'created' | 'reuse' | 'respond', ... }.
const placePurchaseOrder = async ({ student, purchaseType, purchaseKey, amount, currency, notes, metadata, onRecorded = null }) => {
  const payableAmount = toSmallestUnit(amount);

  const outcome = await orderLock.withOrderLock(purchaseKey, { studentId: student._id, purchaseType }, async (lock) => {
    const prior = await findPriorPurchaseRecord({ studentId: student._id, purchaseType, purchaseKey });

    if (prior) {
      const resolution = await resolvePriorPurchaseOrder({ record: prior, payableAmount, currency, lock });

      if (resolution.action !== 'proceed') {
        return resolution;
      }
    }

    // Stop waiting for a slow gateway well before the lock could expire. The call cannot be
    // aborted, so a late order is an unexposed orphan (never paid through the UI).
    const order = await orderLock.withTimeout(
      getRazorpayInstance().orders.create({ amount: payableAmount, currency, notes }),
      orderLock.timings.razorpayWaitMs,
      'Razorpay order creation'
    );

    // Commit check: still the owner, with margin left. A request that lost its lock while
    // waiting for Razorpay must not expose or record its order.
    if (!(await orderLock.verifyStillOwner(lock))) {
      console.error(JSON.stringify({
        event: 'order_lock_lost',
        orderId: order.id,
        type: purchaseType,
        studentId: String(student._id)
      }));

      return { action: 'respond', status: 409, body: PAYMENT_IN_PROGRESS_BODY };
    }

    const record = await createPendingPaymentRecord({
      studentId: student._id,
      purchaseType,
      amount,
      currency,
      order,
      metadata: { ...metadata, purchaseKey }
    });

    if (onRecorded) {
      await onRecorded({ order, record });
    }

    return { action: 'created', order, record };
  });

  return outcome.acquired
    ? outcome.result
    : { action: 'respond', status: 409, body: PAYMENT_IN_PROGRESS_BODY };
};

const respondToPurchaseError = (res, error, label) => {
  if (error && error.code === 'ORDER_CALL_TIMEOUT') {
    console.error(JSON.stringify({ event: 'order_create_timeout', label }));
    return res.status(503).json(GATEWAY_TIMEOUT_BODY);
  }

  console.error(`${label} error:`, error);
  return res.status(500).json({ error: 'Server error' });
};

exports.purchaseZoneAddon = async (req, res) => {
  try {
    const { addonId, zoneIds } = req.body;
    const currency = normalizeCurrency(req.body?.currency, 'INR');

    if (!addonId || !mongoose.Types.ObjectId.isValid(addonId)) {
      return res.status(400).json({ error: 'Valid addonId is required' });
    }

    if (!currency) {
      return res.status(400).json({ error: 'currency must be INR or USD' });
    }

    const { keyId } = getRazorpayCredentials();

    const student = await Student.findOne({ userId: req.user.userId });
    if (!student) {
      return res.status(404).json({ error: 'Student not found' });
    }

    if (!student.currentSubscriptionId) {
      return res.status(400).json({ error: 'No active subscription' });
    }

    const Addon = require('../models/Addon');
    const addon = await Addon.findById(addonId);
    if (!addon || addon.type !== 'zone') {
      return res.status(400).json({ error: 'Invalid zone addon' });
    }

    // Validate zone selection for non-unlockAllZones addons
    if (!addon.unlockAllZones) {
      if (!Array.isArray(zoneIds) || zoneIds.length !== addon.zoneCount) {
        return res.status(400).json({
          error: `Must select exactly ${addon.zoneCount} zone(s)`
        });
      }

      if (zoneIds.some((zId) => !mongoose.Types.ObjectId.isValid(zId))) {
        return res.status(400).json({ error: 'Invalid zone ID(s)' });
      }

      const { getAccessibleZones } = require('../services/zoneAccessService');
      const access = await getAccessibleZones(student._id);

      if (access.allZones) {
        return res.status(400).json({ error: 'You already have access to all zones' });
      }

      const Zone = require('../models/Zone');
      const zones = await Zone.find({ _id: { $in: zoneIds } });
      if (zones.length !== zoneIds.length) {
        return res.status(400).json({ error: 'Invalid zone ID(s)' });
      }

      const alreadyAccessible = zoneIds.filter(zId =>
        access.zoneIds.some(aId => aId.toString() === zId.toString())
      );
      if (alreadyAccessible.length > 0) {
        return res.status(400).json({ error: 'Some zones are already accessible' });
      }
    }

    const amount = currency === 'INR' ? addon.priceINR : addon.priceUSD;
    if (!amount) {
      return res.status(400).json({ error: 'Addon price not configured for this currency' });
    }

    const purchaseKey = orderLock.buildPurchaseKey({
      studentId: student._id,
      purchaseType: 'zone_addon',
      addonId: addon._id,
      zoneIds: addon.unlockAllZones ? [] : zoneIds
    });

    const placed = await placePurchaseOrder({
      student,
      purchaseType: 'zone_addon',
      purchaseKey,
      amount,
      currency,
      notes: {
        type: 'zone_addon',
        studentId: student._id.toString(),
        addonId: addon._id.toString(),
        zoneIds: addon.unlockAllZones ? 'all' : JSON.stringify(zoneIds)
      },
      metadata: {
        addonId: String(addon._id),
        zoneIds: addon.unlockAllZones ? [] : zoneIds.map(String)
      }
    });

    if (placed.action === 'respond') {
      return res.status(placed.status).json(placed.body);
    }

    res.json({
      orderId: placed.order.id,
      amount: placed.order.amount,
      currency: placed.order.currency,
      key: keyId,
      addon: { id: addon._id, name: addon.name },
      ...(placed.action === 'reuse' ? { reused: true } : {})
    });
  } catch (error) {
    respondToPurchaseError(res, error, 'Purchase zone addon');
  }
};

exports.verifyZoneAddonPayment = (req, res) => verifyAndFulfil(req, res, {
  allowedTypes: ['zone_addon'],
  failureMessage: 'Server error',
  buildSuccess: async ({ paymentId }) => ({ success: true, paymentId })
});

exports.initiatePayPerJob = async (req, res) => {
  try {
    const jobId = req.params.jobId || req.body.jobId;
    const currency = normalizeCurrency(req.body?.currency, 'INR');

    if (!jobId || !mongoose.Types.ObjectId.isValid(jobId)) {
      return res.status(400).json({ error: 'Valid jobId is required' });
    }

    if (!currency) {
      return res.status(400).json({ error: 'currency must be INR or USD' });
    }

    const { keyId } = getRazorpayCredentials();

    const student = await Student.findOne({ userId: req.user.userId });
    if (!student) {
      return res.status(404).json({ error: 'Student not found' });
    }

    const JobPosting = require('../models/JobPosting');
    const job = await JobPosting.findById(jobId);
    if (!job || job.status !== 'approved') {
      return res.status(404).json({ error: 'Job not found' });
    }

    const existingPurchase = await PayPerJobPurchase.findOne({
      studentId: student._id,
      jobPostingId: jobId,
      status: 'completed'
    });
    if (existingPurchase) {
      return res.status(400).json({ error: 'You have already purchased access to this job' });
    }

    // Get pay-per-job pricing from database
    const Addon = require('../models/Addon');
    const payPerJobPricing = await Addon.getPayPerJobPricing();
    const amount = currency === 'INR' ? payPerJobPricing.priceINR : payPerJobPricing.priceUSD;

    if (typeof amount !== 'number' || !isValidAmount(toSmallestUnit(amount))) {
      return res.status(400).json({ error: 'Pay-per-job price is not configured for this currency' });
    }

    // The payment record is written FIRST: it is what lets a later verify or webhook fulfil
    // this order. The purchase id is reserved in its metadata, and fulfilment creates the
    // purchase under that id if this request fails before writing it, so one order can never
    // end up with two purchases and an earlier order is never overwritten.
    const purchaseId = new mongoose.Types.ObjectId();

    const purchaseKey = orderLock.buildPurchaseKey({
      studentId: student._id,
      purchaseType: 'pay_per_job',
      jobPostingId: job._id
    });

    const placed = await placePurchaseOrder({
      student,
      purchaseType: 'pay_per_job',
      purchaseKey,
      amount,
      currency,
      notes: {
        type: 'pay_per_job',
        studentId: student._id.toString(),
        jobPostingId: jobId
      },
      metadata: { jobPostingId: String(jobId), purchaseId: String(purchaseId) },
      // Written inside the lock, right after the record, exactly as before.
      onRecorded: ({ order }) => PayPerJobPurchase.create({
        _id: purchaseId,
        studentId: student._id,
        jobPostingId: jobId,
        amount,
        currency,
        razorpayOrderId: order.id,
        status: 'pending'
      })
    });

    if (placed.action === 'respond') {
      return res.status(placed.status).json(placed.body);
    }

    res.json({
      orderId: placed.order.id,
      amount: placed.order.amount,
      currency: placed.order.currency,
      key: keyId,
      // A reused order keeps the purchase id that was reserved when it was first created.
      purchaseId: placed.action === 'reuse' ? placed.record.metadata.purchaseId : purchaseId,
      job: { id: job._id, title: job.title },
      ...(placed.action === 'reuse' ? { reused: true } : {})
    });
  } catch (error) {
    respondToPurchaseError(res, error, 'Initiate pay per job');
  }
};

exports.verifyPayPerJob = (req, res) => verifyAndFulfil(req, res, {
  allowedTypes: ['pay_per_job'],
  failureMessage: 'Server error',
  buildSuccess: async ({ paymentId }) => ({ success: true, paymentId })
});

exports.purchaseJobsAddon = async (req, res) => {
  try {
    const { addonId } = req.body;
    const currency = normalizeCurrency(req.body?.currency, 'INR');

    if (!addonId || !mongoose.Types.ObjectId.isValid(addonId)) {
      return res.status(400).json({ error: 'Valid addonId is required' });
    }

    if (!currency) {
      return res.status(400).json({ error: 'currency must be INR or USD' });
    }

    const { keyId } = getRazorpayCredentials();

    const student = await Student.findOne({ userId: req.user.userId });
    if (!student) {
      return res.status(404).json({ error: 'Student not found' });
    }

    if (!student.currentSubscriptionId) {
      return res.status(400).json({ error: 'No active subscription' });
    }

    const Addon = require('../models/Addon');
    const addon = await Addon.findById(addonId);
    if (!addon || addon.type !== 'jobs') {
      return res.status(400).json({ error: 'Invalid job credits addon' });
    }

    const amount = currency === 'INR' ? addon.priceINR : addon.priceUSD;
    if (!amount) {
      return res.status(400).json({ error: 'Addon price not configured for this currency' });
    }

    const purchaseKey = orderLock.buildPurchaseKey({
      studentId: student._id,
      purchaseType: 'jobs_addon',
      addonId: addon._id
    });

    const placed = await placePurchaseOrder({
      student,
      purchaseType: 'jobs_addon',
      purchaseKey,
      amount,
      currency,
      notes: {
        type: 'jobs_addon',
        studentId: student._id.toString(),
        addonId: addon._id.toString()
      },
      metadata: { addonId: String(addon._id) }
    });

    if (placed.action === 'respond') {
      return res.status(placed.status).json(placed.body);
    }

    res.json({
      orderId: placed.order.id,
      amount: placed.order.amount,
      currency: placed.order.currency,
      key: keyId,
      addon: { id: addon._id, name: addon.name, jobCredits: addon.jobCreditCount },
      ...(placed.action === 'reuse' ? { reused: true } : {})
    });
  } catch (error) {
    respondToPurchaseError(res, error, 'Purchase jobs addon');
  }
};

exports.verifyJobsAddonPayment = (req, res) => verifyAndFulfil(req, res, {
  allowedTypes: ['jobs_addon'],
  failureMessage: 'Server error',
  buildSuccess: async ({ record, paymentId }) => {
    const Addon = require('../models/Addon');
    const addon = await Addon.findById(record.metadata && record.metadata.addonId);

    return { success: true, paymentId, jobCreditsAdded: addon ? addon.jobCreditCount : null };
  }
});
