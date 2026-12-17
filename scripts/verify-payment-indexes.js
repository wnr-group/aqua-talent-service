/**
 * Read-only deployment check: do the unique indexes that the payment fulfilment relies on exist in the database?
 *
 * Why: the indexes are declared on the Mongoose models and are normally built by autoIndex at boot, but a failed
 * build is only logged and the server keeps running. Without them, the "one payment, one subscription" and "one
 * subscription is replaced once" guarantees silently weaken. Run this against the target database BEFORE taking
 * traffic. It never creates, changes or drops anything and connects with autoIndex off.
 *
 *   node scripts/verify-payment-indexes.js
 *
 * Exit code 0: every required index exists. Exit code 1: something is missing (or duplicates would block the build).
 * To create a missing index, build it with the exact definition printed below, in a maintenance window, after
 * resolving any duplicates the report lists.
 */

const REQUIRED = [
  {
    collection: 'activesubscriptions',
    name: 'one subscription per payment (partial: paymentRecordId is an ObjectId)',
    key: { paymentRecordId: 1 },
    unique: true,
    partial: { paymentRecordId: { $type: 'objectId' } },
    duplicateField: 'paymentRecordId'
  },
  {
    collection: 'activesubscriptions',
    name: 'a subscription is replaced by at most one other (partial: previousSubscriptionId is an ObjectId)',
    key: { previousSubscriptionId: 1 },
    unique: true,
    partial: { previousSubscriptionId: { $type: 'objectId' } },
    duplicateField: 'previousSubscriptionId'
  },
  {
    collection: 'subscription_addons',
    name: 'one add-on row per subscription and add-on',
    key: { subscriptionId: 1, addonId: 1 },
    unique: true
  },
  {
    collection: 'pay_per_job_purchases',
    name: 'one completed purchase per student and job (partial: status completed)',
    key: { studentId: 1, jobPostingId: 1 },
    unique: true,
    partial: { status: 'completed' }
  },
  {
    collection: 'paymentrecords',
    name: 'one payment record per gateway order',
    key: { razorpayOrderId: 1 },
    unique: true
  }
];

const sameKey = (a, b) => JSON.stringify(Object.entries(a)) === JSON.stringify(Object.entries(b));

// Pure check: `existing` is { [collection]: indexes[] } as returned by collection.indexes().
const findMissing = (existing) => REQUIRED.filter((req) => {
  const indexes = existing[req.collection] || [];

  return !indexes.some((index) => sameKey(index.key, req.key)
    && Boolean(index.unique) === req.unique
    && (!req.partial || JSON.stringify(index.partialFilterExpression || {}) === JSON.stringify(req.partial)));
});

// Duplicates that would make a missing unique index impossible to build (reported only for the missing ones).
const findDuplicates = async (db, req) => {
  if (!req.duplicateField) {
    return [];
  }

  return db.collection(req.collection).aggregate([
    { $match: { [req.duplicateField]: { $type: 'objectId' } } },
    { $group: { _id: `$${req.duplicateField}`, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 20 }
  ]).toArray();
};

const verify = async (db, log) => {
  const existing = {};

  for (const collection of [...new Set(REQUIRED.map((r) => r.collection))]) {
    const exists = (await db.listCollections({ name: collection }).toArray()).length > 0;
    existing[collection] = exists ? await db.collection(collection).indexes() : [];
  }

  const missing = findMissing(existing);

  for (const req of REQUIRED) {
    log(`${missing.includes(req) ? 'MISSING' : 'ok     '} ${req.collection}: ${req.name}`);
  }

  for (const req of missing) {
    const duplicates = await findDuplicates(db, req);

    log(`  create: db.${req.collection}.createIndex(${JSON.stringify(req.key)}, ${JSON.stringify({ unique: req.unique, ...(req.partial ? { partialFilterExpression: req.partial } : {}) })})`);

    if (duplicates.length > 0) {
      log(`  BLOCKED by ${duplicates.length}+ duplicate ${req.duplicateField} values (first: ${duplicates[0]._id}); resolve them first`);
    }
  }

  return { ok: missing.length === 0, missing: missing.map((m) => `${m.collection}:${Object.keys(m.key).join('+')}`) };
};

const main = async () => {
  const mongoose = require('mongoose');
  require('dotenv').config();

  if (!process.env.MONGODB_URI) {
    throw new Error('MONGODB_URI is not set');
  }

  // autoIndex off: this check must never create or change indexes.
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false });

  try {
    console.log(`Connected database: ${mongoose.connection.name}`);
    const result = await verify(mongoose.connection.db, console.log);

    if (!result.ok) {
      process.exitCode = 1;
    }
  } finally {
    await mongoose.disconnect();
  }
};

if (require.main === module) {
  main().catch((error) => {
    console.error('Index verification failed:', error.message);
    process.exit(1);
  });
}

module.exports = { REQUIRED, findMissing, verify };
