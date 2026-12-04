const mongoose = require('mongoose');

const SubscriptionAddonSchema = new mongoose.Schema({
  subscriptionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'ActiveSubscription',
    required: true
  },
  addonId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Addon',
    required: true
  },
  paymentRecordId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'PaymentRecord',
    default: null
  },
  // Grant ledger: every payment that has been counted into quantity. A grant only applies
  // when its payment is not already listed, so retrying a fulfilment can never add the
  // same payment twice. Documents created before this field existed simply have none.
  paymentRecordIds: {
    type: [mongoose.Schema.Types.ObjectId],
    default: []
  },
  quantity: {
    type: Number,
    required: true,
    min: 1,
    default: 1
  },
  createdAt: {
    type: Date,
    default: Date.now
  }
}, {
  collection: 'subscription_addons'
});

SubscriptionAddonSchema.index({ subscriptionId: 1 });
SubscriptionAddonSchema.index({ addonId: 1 });
SubscriptionAddonSchema.index({ subscriptionId: 1, addonId: 1 }, { unique: true });

module.exports = mongoose.model('SubscriptionAddon', SubscriptionAddonSchema);