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

const createPendingPaymentRecord = ({
  studentId,
  purchaseType,
  amount,
  currency,
  order,
  serviceId = null,
  metadata = null
}) => PaymentRecord.create({
  studentId,
  serviceId,
  subscriptionId: null,
  amount,
  currency,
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
}).catch((error) => {
  // The gateway order exists but its record was not saved. The student is not given the order
  // id (the request fails), and if it is ever paid, verify or the webhook rebuilds the record
  // from the order notes (ensureRecordForOrder). Log it so it can be traced.
  console.error(JSON.stringify({
    event: 'payment_record_write_failed',
    orderId: order.id,
    type: purchaseType,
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

  try {
    return await createPendingPaymentRecord({
      studentId: owner._id,
      order: { id: orderId },
      ...seed
    });
  } catch (error) {
    // A concurrent verify or webhook created it first.
    if (error.code === 11000) {
      return PaymentRecord.findOne({ razorpayOrderId: orderId });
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
    const { keyId } = getRazorpayCredentials();

    if (!req.body?.serviceId && isValidAmount(amount)) {
      const razorpay = getRazorpayInstance();
      const order = await razorpay.orders.create({
        amount,
        currency: 'INR'
      });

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

    // An earlier order for the same student, service and currency that has not completed.
    const existingPendingOrder = await PaymentRecord.findOne({
      studentId: student._id,
      serviceId: service._id,
      currency,
      status: { $in: ['pending', 'processing'] }
    }).sort({ createdAt: -1 });

    if (existingPendingOrder) {
      let existingOrder = null;

      try {
        existingOrder = await getRazorpayInstance().orders.fetch(existingPendingOrder.razorpayOrderId);
      } catch (fetchError) {
        // Only treat the order as gone when Razorpay says it does not exist. A network or
        // gateway error must not start a second order for a payment that may have succeeded.
        if (fetchError.statusCode !== 400 && fetchError.statusCode !== 404) {
          console.error('Could not check previous order:', fetchError.message);
          return res.status(503).json({ error: 'Could not check your previous order. Please try again.' });
        }
      }

      if (existingOrder && existingOrder.status === 'created') {
        if (existingOrder.amount === payableAmount && existingOrder.currency === currency) {
          return res.status(200).json({
            orderId: existingOrder.id,
            amount: existingOrder.amount,
            currency: existingOrder.currency,
            key: keyId,
            serviceName: service.name,
            reused: true
          });
        }

        // Price changed since that order was created: it is stale.
        existingPendingOrder.status = 'failed';
        existingPendingOrder.gatewayResponse = {
          ...existingPendingOrder.gatewayResponse,
          invalidatedAt: new Date().toISOString(),
          razorpayStatus: existingOrder.status,
          reason: 'price_changed'
        };
        await existingPendingOrder.save();
      } else if (existingOrder && existingOrder.status === 'paid') {
        // Already paid but never fulfilled. Do not issue a new order or treat this as a
        // retry of the payment: fulfil the existing payment, or tell the student it is
        // still being applied.
        const outcome = await fulfilFromGateway(existingPendingOrder._id, { source: 'order_guard' });

        if (outcome.status === OUTCOME.FULFILLED || outcome.status === OUTCOME.ALREADY_FULFILLED) {
          return res.status(409).json({
            error: 'Your previous payment for this plan has now been applied to your account.',
            code: 'PAYMENT_ALREADY_APPLIED'
          });
        }

        return res.status(409).json({
          error: outcome.status === OUTCOME.HELD && outcome.message
            ? outcome.message
            : 'A previous payment for this plan is still being applied to your account. Please do not pay again.',
          code: 'PAYMENT_PENDING_FULFILMENT',
          ...(outcome.reason ? { reason: outcome.reason } : {})
        });
      } else {
        // The order expired or was only attempted without a payment: invalidate and re-order.
        existingPendingOrder.status = 'failed';
        existingPendingOrder.gatewayResponse = {
          ...existingPendingOrder.gatewayResponse,
          invalidatedAt: new Date().toISOString(),
          razorpayStatus: existingOrder ? existingOrder.status : 'not_found'
        };
        await existingPendingOrder.save();
      }
    }

    const razorpay = getRazorpayInstance();
    const order = await razorpay.orders.create({
      amount: payableAmount,
      currency,
      receipt: buildReceipt(service._id),
      notes: {
        serviceId: String(service._id),
        studentId: String(student._id)
      }
    });

    await createPendingPaymentRecord({
      studentId: student._id,
      serviceId: service._id,
      purchaseType: 'subscription',
      amount: selectedPrice,
      currency,
      order
    });

    return res.status(201).json({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      key: keyId,
      serviceName: service.name
    });
  } catch (error) {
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

    console.log('Webhook event received:', req.body?.event);

    if (!webhookSecret) {
      // Not configured: say so loudly (and let Razorpay retry) instead of acknowledging.
      console.error('Razorpay webhook secret is not configured');
      return res.status(503).json({ received: false, error: 'Webhook is not configured' });
    }

    if (!webhookSignature) {
      console.error('Razorpay webhook missing X-Razorpay-Signature header');
      return res.status(400).json({ received: false, error: 'Missing signature' });
    }

    const rawBody = req.rawBody || JSON.stringify(req.body || {});
    const generatedSignature = buildWebhookSignature(rawBody, webhookSecret);

    if (!timingSafeCompare(generatedSignature, webhookSignature)) {
      console.error('Invalid Razorpay webhook signature');
      return res.status(400).json({ received: false, error: 'Invalid signature' });
    }

    const event = req.body || {};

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

    const outcome = await fulfilPaymentRecord(paymentRecord._id, {
      source: 'webhook',
      payment: paymentEntity
    });

    // Anything still unfinished that a retry can fix is NOT acknowledged, so Razorpay
    // redelivers. Completed, held-for-review and mismatched payments are acknowledged: a
    // redelivery would not change them, and they stay visible on the payment record.
    if (outcome.status === OUTCOME.IN_PROGRESS || outcome.status === OUTCOME.RETRYABLE_FAILURE) {
      return res.status(503).json({ received: false, retry: true });
    }

    return res.status(200).json({ received: true });
  } catch (error) {
    console.error('Razorpay webhook error:', error);
    return res.status(500).json({ received: false });
  }
};

exports.purchaseZoneAddon = async (req, res) => {
  try {
    const { addonId, zoneIds } = req.body;
    const currency = normalizeCurrency(req.body?.currency, 'INR');

    if (!currency) {
      return res.status(400).json({ error: 'currency must be INR or USD' });
    }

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

    const razorpay = getRazorpayInstance();
    const order = await razorpay.orders.create({
      amount: Math.round(amount * 100),
      currency,
      notes: {
        type: 'zone_addon',
        studentId: student._id.toString(),
        addonId: addon._id.toString(),
        zoneIds: addon.unlockAllZones ? 'all' : JSON.stringify(zoneIds)
      }
    });

    await createPendingPaymentRecord({
      studentId: student._id,
      purchaseType: 'zone_addon',
      amount,
      currency,
      order,
      metadata: {
        addonId: String(addon._id),
        zoneIds: addon.unlockAllZones ? [] : zoneIds.map(String)
      }
    });

    res.json({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      key: process.env.RAZORPAY_KEY_ID,
      addon: { id: addon._id, name: addon.name }
    });
  } catch (error) {
    console.error('Purchase zone addon error:', error);
    res.status(500).json({ error: 'Server error' });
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

    if (!jobId) {
      return res.status(400).json({ error: 'jobId is required' });
    }

    if (!currency) {
      return res.status(400).json({ error: 'currency must be INR or USD' });
    }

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

    const razorpay = getRazorpayInstance();
    const order = await razorpay.orders.create({
      amount: Math.round(amount * 100),
      currency,
      notes: {
        type: 'pay_per_job',
        studentId: student._id.toString(),
        jobPostingId: jobId
      }
    });

    // The payment record is written FIRST: it is what lets a later verify or webhook fulfil
    // this order. The purchase id is reserved in its metadata, and fulfilment creates the
    // purchase under that id if this request fails before writing it, so one order can never
    // end up with two purchases and an earlier order is never overwritten.
    const purchaseId = new mongoose.Types.ObjectId();

    await createPendingPaymentRecord({
      studentId: student._id,
      purchaseType: 'pay_per_job',
      amount,
      currency,
      order,
      metadata: { jobPostingId: String(jobId), purchaseId: String(purchaseId) }
    });

    const purchase = await PayPerJobPurchase.create({
      _id: purchaseId,
      studentId: student._id,
      jobPostingId: jobId,
      amount,
      currency,
      razorpayOrderId: order.id,
      status: 'pending'
    });

    res.json({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      key: process.env.RAZORPAY_KEY_ID,
      purchaseId: purchase._id,
      job: { id: job._id, title: job.title }
    });
  } catch (error) {
    console.error('Initiate pay per job error:', error);
    res.status(500).json({ error: 'Server error' });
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

    if (!currency) {
      return res.status(400).json({ error: 'currency must be INR or USD' });
    }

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

    const razorpay = getRazorpayInstance();
    const order = await razorpay.orders.create({
      amount: Math.round(amount * 100),
      currency,
      notes: {
        type: 'jobs_addon',
        studentId: student._id.toString(),
        addonId: addon._id.toString()
      }
    });

    await createPendingPaymentRecord({
      studentId: student._id,
      purchaseType: 'jobs_addon',
      amount,
      currency,
      order,
      metadata: { addonId: String(addon._id) }
    });

    res.json({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      key: process.env.RAZORPAY_KEY_ID,
      addon: { id: addon._id, name: addon.name, jobCredits: addon.jobCreditCount }
    });
  } catch (error) {
    console.error('Purchase jobs addon error:', error);
    res.status(500).json({ error: 'Server error' });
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
