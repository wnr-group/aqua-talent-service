'use strict';

// Deployment gate: the unique indexes that the payment fulfilment relies on exist in the database AND enforce
// the rule (a real duplicate write is rejected), and the read-only verification script reports a missing one.
// Runs against the isolated QA database.

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const harness = require('./support/test-harness');
const indexCheck = require('../scripts/verify-payment-indexes');

let ctx;
let ActiveSubscription;

test.before(async function () {
  ctx = await harness.boot();
  ActiveSubscription = ctx.models.ActiveSubscription;
  // The models build their indexes on first connection; wait for that so the check sees them.
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
});

test.after(async function () {
  await harness.shutdown();
});

test('every required payment index exists in the QA database (the verification script reports ok)', async function () {
  const lines = [];
  const result = await indexCheck.verify(mongoose.connection.db, (line) => lines.push(line));

  assert.deepEqual(result.missing, [], lines.join('\n'));
  assert.equal(result.ok, true);
});

test('the verification script reports a MISSING index with the definition to create, and never creates anything', async function () {
  const calls = [];
  const fakeDb = {
    listCollections: () => ({ toArray: async () => [{ name: 'x' }] }),
    collection: (name) => ({
      indexes: async () => (name === 'activesubscriptions' ? [{ key: { _id: 1 }, unique: true }] : []),
      aggregate: () => ({ toArray: async () => [{ _id: 'dup', count: 2 }] }),
      createIndex: async () => { calls.push('createIndex'); }
    })
  };
  const lines = [];

  const result = await indexCheck.verify(fakeDb, (line) => lines.push(line));

  assert.equal(result.ok, false);
  assert.ok(result.missing.includes('activesubscriptions:paymentRecordId'));
  assert.ok(result.missing.includes('activesubscriptions:previousSubscriptionId'));
  assert.ok(lines.some((l) => l.startsWith('MISSING') && l.includes('one subscription per payment')));
  assert.ok(lines.some((l) => l.includes('createIndex({"paymentRecordId":1}') && l.includes('"unique":true')));
  assert.ok(lines.some((l) => l.includes('BLOCKED by') && l.includes('duplicate paymentRecordId')));
  assert.deepEqual(calls, [], 'the check is read-only');
});

test('a partial index that lost its filter (or is not unique) does not count as present', function () {
  const base = { activesubscriptions: [], subscription_addons: [], pay_per_job_purchases: [], paymentrecords: [] };
  const notUnique = { ...base, activesubscriptions: [{ key: { paymentRecordId: 1 } }] };
  const noFilter = { ...base, activesubscriptions: [{ key: { paymentRecordId: 1 }, unique: true }] };

  assert.ok(indexCheck.findMissing(notUnique).some((m) => m.duplicateField === 'paymentRecordId'));
  assert.ok(indexCheck.findMissing(noFilter).some((m) => m.duplicateField === 'paymentRecordId'), 'without the partial filter every free subscription (null) would collide');
});

test('ENFORCEMENT: two subscriptions for one payment, or two replacing one subscription, are rejected by the database', async function () {
  const studentId = new mongoose.Types.ObjectId();
  const serviceId = new mongoose.Types.ObjectId();
  const paymentRecordId = new mongoose.Types.ObjectId();
  const previousSubscriptionId = new mongoose.Types.ObjectId();
  const base = { studentId, serviceId, startDate: new Date(), status: 'active' };
  const created = [];

  try {
    created.push(await ActiveSubscription.create({ ...base, paymentRecordId, previousSubscriptionId }));

    await assert.rejects(ActiveSubscription.create({ ...base, paymentRecordId }), (error) => error.code === 11000, 'same payment twice');
    await assert.rejects(ActiveSubscription.create({ ...base, previousSubscriptionId }), (error) => error.code === 11000, 'same subscription replaced twice');

    // The partial filter: subscriptions with no payment / no predecessor never collide with each other.
    created.push(await ActiveSubscription.create({ ...base, paymentRecordId: null, previousSubscriptionId: null }));
    created.push(await ActiveSubscription.create({ ...base, paymentRecordId: null, previousSubscriptionId: null }));
  } finally {
    await ActiveSubscription.deleteMany({ _id: { $in: created.map((doc) => doc._id) } });
  }
});
