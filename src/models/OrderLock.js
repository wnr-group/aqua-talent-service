const mongoose = require('mongoose');

// One document per purchase attempt that is currently creating a payable order. It exists only to
// serialise order creation for the same student and purchase (see orderLockService).
//
// Availability is NEVER decided by the TTL index below: the service compares expiresAt with the
// database server clock when it acquires, takes over, or checks the lock. The TTL index only
// removes long-dead documents eventually.
const OrderLockSchema = new mongoose.Schema({
  key: {
    type: String,
    required: true,
    unique: true
  },
  ownerToken: {
    type: String,
    default: null
  },
  // Incremented on every acquisition or takeover. A stale owner holds an old fence.
  fence: {
    type: Number,
    default: 0
  },
  state: {
    type: String,
    default: 'acquired'
  },
  studentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Student',
    default: null
  },
  purchaseType: {
    type: String,
    default: null
  },
  acquiredAt: {
    type: Date,
    default: null
  },
  expiresAt: {
    type: Date,
    default: null
  },
  cleanupAt: {
    type: Date,
    default: null
  }
}, {
  collection: 'order_locks',
  versionKey: false
});

OrderLockSchema.index({ cleanupAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('OrderLock', OrderLockSchema);
