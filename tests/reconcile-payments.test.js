'use strict';

// scripts/reconcile-payments.js (exported functions) against the isolated QA database with a SIMULATED
// gateway. Review finding: the script took the OLDEST 200 pending records, so abandoned checkouts could starve a
// recent paid-but-unfulfilled record. These tests assert actual database state, not just return values.

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const stub = require('./support/razorpay-stub');
stub.install();

const harness = require('./support/test-harness');
const fixtures = require('./support/payment-fixtures');
const reconcileScript = require('../scripts/reconcile-payments');
const { fulfilFromGateway } = require('../src/services/paymentFulfilmentService');

const PREFIX = 'qarc';
const DB_NAME = 'at2_qa_test';

let ctx;
let X;

const quiet = () => {};

test.before(async function () {
  ctx = await harness.boot();
  stub.applyEnv();
  X = fixtures.loadExtraModels();
});

test.after(async function () {
  await fixtures.purgeAll(ctx, PREFIX);
  await harness.shutdown();
});

test.beforeEach(function () {
  stub.reset();
});

test.afterEach(async function () {
  test.mock.restoreAll();
  await fixtures.purgeAll(ctx, PREFIX);
});

const args = (overrides) => Object.assign(reconcileScript.parseArgs([]), { minAgeMinutes: 1, maxAgeDays: 30 }, overrides || {});
const deps = (overrides) => Object.assign({ PaymentRecord: X.PaymentRecord, fulfilFromGateway, dbName: DB_NAME, keyMode: 'test' }, overrides || {});

async function makePlan() {
  return ctx.models.AvailableService.create({
    name: fixtures.NAME_PREFIX + 'rc plan ' + harness.uniqueToken(''),
    tier: 'paid', description: 'QA plan', maxApplications: 5, price: 10, priceINR: 500, priceUSD: 7, isActive: true
  });
}

const backdate = (recordId, ageMinutes) => X.PaymentRecord.collection.updateOne(
  { _id: recordId },
  { $set: { createdAt: new Date(Date.now() - ageMinutes * 60 * 1000) } }
);

// A real paid-but-unfulfilled plan payment: ordered through the API, paid at the gateway, never verified.
async function paidUnfulfilled(buyer, plan, ageMinutes) {
  const order = await request(ctx.app).post('/api/payments/create-order')
    .set({ Authorization: 'Bearer ' + buyer.token }).send({ serviceId: String(plan._id), currency: 'INR' });
  assert.equal(order.status, 201);
  stub.payOrder(order.body.orderId, { status: 'captured' });
  const record = await X.PaymentRecord.findOne({ razorpayOrderId: order.body.orderId });
  await backdate(record._id, ageMinutes);
  return record;
}

// An abandoned checkout: a pending record whose order never received a payment.
async function abandoned(buyer, plan, ageMinutes, suffix) {
  const orderId = 'order_stub_abandoned_' + suffix;
  stub.state.orders.set(orderId, { id: orderId, amount: 50000, currency: 'INR', status: 'created', notes: {} });
  const record = await X.PaymentRecord.create({
    studentId: buyer.student._id, serviceId: plan._id, amount: 500, currency: 'INR', status: 'pending',
    purchaseType: 'subscription', razorpayOrderId: orderId, paymentGateway: 'razorpay', transactionId: 'txn_' + suffix
  });
  await backdate(record._id, ageMinutes);
  return record;
}

test('parseArgs: dry run is the default and an unsafe value is refused; --retry-held is opt-in', function () {
  const defaults = reconcileScript.parseArgs([]);

  assert.equal(defaults.apply, false);
  assert.equal(defaults.allowLive, false);
  assert.equal(defaults.retryHeld, false);
  assert.equal(reconcileScript.parseArgs(['--retry-held']).retryHeld, true);
  assert.throws(() => reconcileScript.parseArgs(['--limit=0']), /limit must be a positive number/);
  assert.throws(() => reconcileScript.parseArgs(['--nonsense']), /Unknown argument/);
});

test('STARVATION: old abandoned checkouts do not hide a recent paid-but-unfulfilled payment, even when they outnumber the page size', async function () {
  const plan = await makePlan();
  const payer = await fixtures.registerStudent(ctx, PREFIX);
  const idle = await fixtures.registerStudent(ctx, PREFIX);

  for (let i = 0; i < 5; i += 1) {
    await abandoned(idle, plan, 60 * 24 * 10 + i, 'old' + i); // 10 days old, older than the paid one
  }

  const paid = await paidUnfulfilled(payer, plan, 90);

  const result = await reconcileScript.reconcile(deps(), args({ apply: true, confirmDb: DB_NAME, limit: 2 }), quiet);

  assert.equal(result.candidates, 6, 'every eligible record is visited, not only the first page');
  assert.equal(result.counts.fulfilled, 1);
  assert.equal((await X.PaymentRecord.findById(paid._id).lean()).status, 'completed');
  assert.equal(await ctx.models.ActiveSubscription.countDocuments({ paymentRecordId: paid._id }), 1);
});

test('DETERMINISTIC PAGING: records sharing one timestamp are each visited exactly once across pages', async function () {
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);
  const sameMoment = new Date(Date.now() - 60 * 60 * 1000);
  const ids = [];

  for (let i = 0; i < 7; i += 1) {
    const record = await abandoned(buyer, plan, 60, 'tie' + i);
    await X.PaymentRecord.collection.updateOne({ _id: record._id }, { $set: { createdAt: sameMoment } });
    ids.push(String(record._id));
  }

  const seen = [];
  const spy = async (recordId, options) => {
    seen.push(String(recordId));
    return fulfilFromGateway(recordId, options);
  };

  const result = await reconcileScript.reconcile(deps({ fulfilFromGateway: spy }), args({ limit: 3 }), quiet);

  assert.equal(result.candidates, 7);
  assert.deepEqual([...seen].sort(), [...ids].sort(), 'each record exactly once');
  assert.equal(new Set(seen).size, seen.length);
});

test('DRY RUN (default) changes nothing and reports what would be fulfilled', async function () {
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);
  const paid = await paidUnfulfilled(buyer, plan, 90);
  const before = await X.PaymentRecord.findById(paid._id).lean();

  const result = await reconcileScript.reconcile(deps(), args(), quiet);

  assert.equal(result.counts.would_fulfil, 1);
  const after = await X.PaymentRecord.findById(paid._id).lean();
  assert.equal(after.status, 'pending');
  assert.equal(after.fulfilmentAttempts, before.fulfilmentAttempts, 'not even a claim was taken');
  assert.equal(await ctx.models.ActiveSubscription.countDocuments({ paymentRecordId: paid._id }), 0);
});

test('IDEMPOTENT: a second --apply run finds nothing left and grants nothing again', async function () {
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);
  const paid = await paidUnfulfilled(buyer, plan, 90);

  const first = await reconcileScript.reconcile(deps(), args({ apply: true, confirmDb: DB_NAME }), quiet);
  const second = await reconcileScript.reconcile(deps(), args({ apply: true, confirmDb: DB_NAME }), quiet);

  assert.equal(first.counts.fulfilled, 1);
  assert.equal(second.candidates, 0);
  assert.equal(await ctx.models.ActiveSubscription.countDocuments({ paymentRecordId: paid._id }), 1);
  assert.equal((await X.PaymentRecord.findById(paid._id).lean()).status, 'completed');
});

test('SAFEGUARDS: --apply needs the matching --confirm-db, and a live key needs --allow-live; nothing is written when refused', async function () {
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);
  const paid = await paidUnfulfilled(buyer, plan, 90);

  await assert.rejects(reconcileScript.reconcile(deps(), args({ apply: true }), quiet), /requires --confirm-db/);
  await assert.rejects(reconcileScript.reconcile(deps(), args({ apply: true, confirmDb: 'some_other_db' }), quiet), /requires --confirm-db/);
  await assert.rejects(reconcileScript.reconcile(deps({ keyMode: 'live' }), args(), quiet), /live Razorpay key/);

  assert.equal((await X.PaymentRecord.findById(paid._id).lean()).status, 'pending');
});

test('HELD records are skipped by default and only recovered by an explicit --retry-held --apply', async function () {
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);
  const paid = await paidUnfulfilled(buyer, plan, 90);
  await X.PaymentRecord.updateOne({ _id: paid._id }, { $set: { status: 'held', fulfilmentAttempts: 10, fulfilmentError: 'forced' } });

  const normal = await reconcileScript.reconcile(deps(), args({ apply: true, confirmDb: DB_NAME }), quiet);
  assert.equal(normal.candidates, 0);
  assert.equal((await X.PaymentRecord.findById(paid._id).lean()).status, 'held');

  const recovery = await reconcileScript.reconcile(deps(), args({ apply: true, confirmDb: DB_NAME, retryHeld: true }), quiet);
  assert.equal(recovery.counts.fulfilled, 1);
  const after = await X.PaymentRecord.findById(paid._id).lean();
  assert.equal(after.status, 'completed');
  assert.equal(await ctx.models.ActiveSubscription.countDocuments({ paymentRecordId: paid._id }), 1);
});
