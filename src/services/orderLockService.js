/**
 * Order lock: serialises the creation of a payable Razorpay order for the same student and
 * purchase, so two simultaneous requests cannot both hand the student a payable order.
 *
 * What it guarantees (and what it does not):
 *   - At most one request owns the lock for a purchase key at a time. Acquisition is one atomic
 *     update on a unique key; all timestamps come from the MongoDB server clock ($$NOW), so
 *     clock differences between application instances do not matter.
 *   - An expired lock can be taken over; every takeover increments a fence. A stale owner (one
 *     whose lock expired and was taken over) fails the commit check, cannot release the new
 *     owner's lock, and must not expose the order it created.
 *   - It does NOT guarantee that only one Razorpay order is created: a request that loses its
 *     lock after calling Razorpay leaves an unexposed order behind (logged as order_lock_lost),
 *     and an abandoned Razorpay call can still complete later. A process that freezes between
 *     the commit check and its response for longer than the commit margin is a residual risk.
 *   - It does NOT make fulfilment exactly-once. That is the job of the idempotent fulfilment
 *     service; each captured payment is fulfilled by its own PaymentRecord.
 */

const crypto = require('crypto');

const OrderLock = require('../models/OrderLock');
const { withTimeout } = require('../utils/withTimeout');

// Approved starting values. Mutable so tests can shorten them deterministically.
const timings = {
  lifetimeMs: 120 * 1000,
  razorpayWaitMs: 20 * 1000,
  commitMarginMs: 10 * 1000,
  // The TTL index only cleans up long-dead documents; it never decides availability.
  cleanupGraceMs: 60 * 60 * 1000
};

const MAX_ACQUIRE_ATTEMPTS = 3;

const log = (event, fields) => {
  console.log(JSON.stringify({ event, ...fields }));
};

// Some driver versions return { value }, others the bare document.
const unwrap = (result) => {
  if (result && Object.prototype.hasOwnProperty.call(result, 'value') && Object.prototype.hasOwnProperty.call(result, 'ok')) {
    return result.value;
  }

  return result;
};

// Equivalent purchase requests must produce the same key: ids are compared as strings, zone ids
// are de-duplicated and sorted.
const buildPurchaseKey = ({ studentId, purchaseType, addonId = null, zoneIds = [], jobPostingId = null }) => {
  const parts = [String(studentId), purchaseType];

  if (purchaseType === 'pay_per_job') {
    parts.push(String(jobPostingId));
  } else {
    parts.push(String(addonId));

    if (purchaseType === 'zone_addon') {
      const zones = Array.from(new Set((zoneIds || []).map(String))).sort();
      parts.push(zones.length ? zones.join(',') : 'all');
    }
  }

  return parts.join(':');
};

/**
 * Atomically acquires the lock for `key`. The caller owns it only if the stored ownerToken is
 * its own afterwards. A duplicate-key error means two upserts raced to insert the same key; the
 * loser retries against the winner's document. Never silently reports success after exhausting
 * its retries.
 */
const acquire = async (key, { studentId = null, purchaseType = null } = {}) => {
  const ownerToken = crypto.randomUUID();

  const isFree = {
    $or: [
      { $eq: [{ $ifNull: ['$ownerToken', null] }, null] },
      { $lte: ['$expiresAt', '$$NOW'] }
    ]
  };

  const pipeline = [{
    $set: {
      ownerToken: { $cond: [isFree, { $literal: ownerToken }, '$ownerToken'] },
      fence: { $cond: [isFree, { $add: [{ $ifNull: ['$fence', 0] }, 1] }, '$fence'] },
      state: { $cond: [isFree, 'acquired', '$state'] },
      studentId: { $cond: [isFree, { $literal: studentId }, '$studentId'] },
      purchaseType: { $cond: [isFree, { $literal: purchaseType }, '$purchaseType'] },
      acquiredAt: { $cond: [isFree, '$$NOW', '$acquiredAt'] },
      expiresAt: { $cond: [isFree, { $add: ['$$NOW', timings.lifetimeMs] }, '$expiresAt'] },
      cleanupAt: { $cond: [isFree, { $add: ['$$NOW', timings.lifetimeMs + timings.cleanupGraceMs] }, '$cleanupAt'] }
    }
  }];

  for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt += 1) {
    try {
      const doc = unwrap(await OrderLock.collection.findOneAndUpdate(
        { key },
        pipeline,
        { upsert: true, returnDocument: 'after' }
      ));

      return {
        acquired: doc.ownerToken === ownerToken,
        lock: { key, ownerToken, fence: doc.fence, expiresAt: doc.expiresAt }
      };
    } catch (error) {
      if (error && error.code === 11000) {
        continue;
      }

      throw error;
    }
  }

  throw new Error('Order lock acquisition did not settle after repeated duplicate-key conflicts');
};

/**
 * Commit check: this request still owns the lock (same token AND fence) and at least `marginMs`
 * of its lifetime is left, judged by the database clock. Must pass immediately before the order
 * is exposed or recorded.
 */
const verifyStillOwner = async (lock, marginMs = timings.commitMarginMs) => {
  const doc = unwrap(await OrderLock.collection.findOneAndUpdate(
    {
      key: lock.key,
      ownerToken: lock.ownerToken,
      fence: lock.fence,
      $expr: { $gt: ['$expiresAt', { $add: ['$$NOW', marginMs] }] }
    },
    { $set: { state: 'committing' } },
    { returnDocument: 'after' }
  ));

  return Boolean(doc);
};

/**
 * Owner-only release: deletes the lock only if both token and fence still match, so a stale
 * owner can never remove a newer owner's lock. A release failure is logged, never thrown: the
 * lock then simply expires.
 */
const release = async (lock) => {
  try {
    const result = await OrderLock.collection.deleteOne({
      key: lock.key,
      ownerToken: lock.ownerToken,
      fence: lock.fence
    });

    return result.deletedCount;
  } catch (error) {
    log('order_lock_release_failed', { key: lock.key, error: String(error && error.name) });
    return 0;
  }
};

/**
 * Runs `work(lock)` while holding the lock for `key`. Returns { acquired: false } without running
 * `work` when another request holds it. The lock is released in a finally block; errors from
 * `work` propagate to the caller after the release.
 */
const withOrderLock = async (key, meta, work) => {
  const attempt = await acquire(key, meta);

  if (!attempt.acquired) {
    log('order_lock_busy', { key, purchaseType: meta && meta.purchaseType });
    return { acquired: false };
  }

  try {
    const result = await work(attempt.lock);
    return { acquired: true, result };
  } finally {
    await release(attempt.lock);
  }
};

// withTimeout lives in src/utils/withTimeout.js (shared with the payment fulfilment service) and is
// re-exported below, so every existing `orderLock.withTimeout(...)` call is unchanged.

/**
 * Start-up check: the lock is only safe if `order_locks` has a UNIQUE index on `key` (it is what makes
 * two first-time requests that race to insert the same key fail instead of both "owning" the lock).
 * Mongoose builds declared indexes in the background and does not report a failure, so this builds them
 * (`init`) and then READS the real indexes back. A missing or non-unique `key` index is fatal. A missing
 * TTL index on `cleanupAt` only leaves dead documents behind (availability never depends on it), so it is
 * reported, not fatal. `model` is injectable for tests.
 */
const ensureOrderLockIndexes = async ({ model = OrderLock } = {}) => {
  await model.init();

  const indexes = await model.collection.indexes();
  const onlyField = (index, field) => index && index.key && Object.keys(index.key).length === 1 && index.key[field] === 1;

  const keyIndex = indexes.find((index) => onlyField(index, 'key'));
  const ttlIndex = indexes.find((index) => onlyField(index, 'cleanupAt'));

  if (!keyIndex || keyIndex.unique !== true) {
    const error = new Error('order_locks has no unique index on "key"; the order lock cannot serialise purchases');
    error.code = 'ORDER_LOCK_INDEX_MISSING';
    throw error;
  }

  return { unique: true, ttl: Boolean(ttlIndex && ttlIndex.expireAfterSeconds === 0) };
};

/**
 * Runs the check for start-up. Returns true when it is safe to start serving. On failure it logs ONE
 * structured line (error name and code only: no connection string, no credentials) and exits non-zero,
 * because a purchase flow without its lock can issue duplicate payable orders. `exit` and `ensure` are
 * injectable for tests; when `exit` returns (a test double) this returns false.
 */
const verifyIndexesOrExit = async ({ ensure = ensureOrderLockIndexes, exit = process.exit } = {}) => {
  try {
    const result = await ensure();

    log('order_lock_indexes_verified', { unique: result.unique, ttl: result.ttl });

    if (!result.ttl) {
      log('order_lock_ttl_index_missing', { effect: 'dead lock documents are not cleaned up; locking is unaffected' });
    }

    return true;
  } catch (error) {
    log('order_lock_index_check_failed', {
      error: String((error && error.name) || 'Error'),
      code: (error && error.code) || null
    });
    exit(1);
    return false;
  }
};

module.exports = {
  timings,
  buildPurchaseKey,
  acquire,
  verifyStillOwner,
  release,
  withOrderLock,
  withTimeout,
  ensureOrderLockIndexes,
  verifyIndexesOrExit
};
