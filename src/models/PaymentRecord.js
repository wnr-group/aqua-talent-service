const mongoose = require('mongoose');

// 'processing' marks a record that one caller has claimed for fulfilment. Fulfilment only
// ever claims 'pending' or 'failed' records (or a stale 'processing' one), so 'completed',
// 'paid' and 'refunded' records are never reprocessed.
// 'held': a captured payment that could not be applied and needs a person (or an explicit retry-held run) to resolve it.
const PAYMENT_STATUSES = ['pending', 'processing', 'paid', 'completed', 'failed', 'refunded', 'held'];

const PURCHASE_TYPES = ['subscription', 'zone_addon', 'jobs_addon', 'pay_per_job'];

const PaymentRecordSchema = new mongoose.Schema({
  studentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Student',
    required: true
  },
  serviceId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'AvailableService',
    default: null
  },
  subscriptionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'ActiveSubscription',
    default: null
  },
  amount: {
    type: Number,
    required: true,
    min: 0
  },
  currency: {
    type: String,
    required: true,
    trim: true,
    uppercase: true,
    default: 'USD'
  },
  paymentDate: {
    type: Date,
    default: Date.now
  },
  status: {
    type: String,
    enum: PAYMENT_STATUSES,
    default: 'completed'
  },
  razorpayOrderId: {
    type: String,
    unique: true,
    sparse: true,
    trim: true,
    default: null
  },
  razorpayPaymentId: {
    type: String,
    trim: true,
    default: null
  },
  transactionId: {
    type: String,
    required: true,
    unique: true,
    trim: true
  },
  paymentGateway: {
    type: String,
    trim: true,
    default: 'razorpay' // The payment gateway used (razorpay, stripe, etc.)
  },
  paymentMethod: {
    type: String,
    trim: true,
    default: null // The actual method used (upi, card, netbanking, wallet, etc.)
  },
  gatewayResponse: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  },
  // What this payment buys. Records created before this field existed default to
  // 'subscription'; that only matters for pending ones because completed records are
  // never reprocessed.
  purchaseType: {
    type: String,
    enum: PURCHASE_TYPES,
    default: 'subscription'
  },
  // Purchase details needed to fulfil without the browser (addonId, zoneIds,
  // jobPostingId, purchaseId) plus grantSubscriptionId, the subscription an add-on is
  // bound to on the first fulfilment attempt so retries always target the same one.
  metadata: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  },
  processingStartedAt: {
    type: Date,
    default: null
  },
  fulfilledAt: {
    type: Date,
    default: null
  },
  // Last fulfilment failure (or policy hold). Set while a paid record is waiting to be
  // recovered, cleared on completion.
  fulfilmentError: {
    type: String,
    default: null
  },
  fulfilmentAttempts: {
    type: Number,
    default: 0
  },
  createdAt: {
    type: Date,
    default: Date.now
  }
});

PaymentRecordSchema.index({ studentId: 1, paymentDate: -1 });
// Lets the reconciler find unfulfilled records without scanning the collection.
PaymentRecordSchema.index({ status: 1, createdAt: 1 });

module.exports = mongoose.model('PaymentRecord', PaymentRecordSchema);