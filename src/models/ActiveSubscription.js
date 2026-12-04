const mongoose = require('mongoose');
const { SUBSCRIPTION_STATUSES } = require('../constants');

const ActiveSubscriptionSchema = new mongoose.Schema({
  studentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Student',
    required: true
  },
  serviceId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'AvailableService',
    required: true
  },
  startDate: {
    type: Date,
    required: true,
    default: Date.now
  },
  endDate: {
    type: Date,
    default: null
  },
  status: {
    type: String,
    enum: SUBSCRIPTION_STATUSES,
    default: 'pending'
  },
  autoRenew: {
    type: Boolean,
    default: false
  },
  applicationsUsed: {
    type: Number,
    default: 0,
    min: 0
  },
  stackedApplications: {
    type: Number,
    default: 0,
    min: 0
  },
  // The payment that created this subscription. Idempotency anchor: a payment can create
  // at most one subscription, even if fulfilment is retried or raced.
  paymentRecordId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'PaymentRecord',
    default: null
  },
  // The subscription this one replaced. Recorded when the subscription is created so an
  // interrupted upgrade can be resumed (exhaust the old one, carry over add-on zones).
  previousSubscriptionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'ActiveSubscription',
    default: null
  },
  createdAt: {
    type: Date,
    default: Date.now
  }
});

ActiveSubscriptionSchema.index({ studentId: 1, status: 1 });
ActiveSubscriptionSchema.index({ studentId: 1, endDate: -1 });
// Partial so existing and free/admin-assigned subscriptions (paymentRecordId null) never conflict.
ActiveSubscriptionSchema.index(
  { paymentRecordId: 1 },
  { unique: true, partialFilterExpression: { paymentRecordId: { $type: 'objectId' } } }
);
// A subscription can be replaced by at most one other, so two payments upgrading the same
// student at the same time cannot both branch off the same subscription. The loser is told
// to retry and then upgrades from the winner.
ActiveSubscriptionSchema.index(
  { previousSubscriptionId: 1 },
  { unique: true, partialFilterExpression: { previousSubscriptionId: { $type: 'objectId' } } }
);

module.exports = mongoose.model('ActiveSubscription', ActiveSubscriptionSchema);