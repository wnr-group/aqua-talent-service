'use strict';

// Regression tests for the subscription PLAN createOrder lock (assessment: docs/assessments/createOrder-race.md).
// Real route and controller, real isolated QA database, SIMULATED gateway (tests/support/razorpay-stub.js).
// These prove SERVER-SIDE behaviour only, not real Razorpay behaviour. As with the add-on purchases, two
// gateway orders CAN still exist for one purchase when a request loses its lock after calling the gateway
// (an unexposed orphan); what is guaranteed is that only one order is ever exposed to the student and recorded.

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const stub = require('./support/razorpay-stub');
stub.install();

const harness = require('./support/test-harness');
const fixtures = require('./support/payment-fixtures');

const PREFIX = 'qag5s';

let ctx;
let X;
let orderLock;
const savedTimings = {};

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

async function waitFor(predicate, label, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 5000);

  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }

    await sleep(25);
  }

  throw new Error('timed out waiting for: ' + label);
}

function silence() {
  const lines = [];
  test.mock.method(console, 'error', function () { lines.push(Array.prototype.slice.call(arguments).map(String).join(' ')); });
  test.mock.method(console, 'log', function () { lines.push(Array.prototype.slice.call(arguments).map(String).join(' ')); });
  return lines;
}

test.before(async function () {
  ctx = await harness.boot();
  stub.applyEnv();
  X = fixtures.loadExtraModels();
  orderLock = require('../src/services/orderLockService');
  await X.OrderLock.init();
  Object.assign(savedTimings, orderLock.timings);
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
  Object.assign(orderLock.timings, savedTimings);
  await fixtures.purgeAll(ctx, PREFIX);
});

async function makePlan(priceINR) {
  return ctx.models.AvailableService.create({
    name: fixtures.NAME_PREFIX + 'sub plan ' + harness.uniqueToken(''),
    tier: 'paid',
    description: 'QA plan for the subscription order guard',
    maxApplications: 5,
    price: 10,
    priceINR: priceINR || 999,
    priceUSD: 12,
    isActive: true
  });
}

function placeOrder(buyer, plan) {
  return Promise.resolve(
    request(ctx.app)
      .post('/api/payments/create-order')
      .set({ Authorization: 'Bearer ' + buyer.token })
      .send({ serviceId: String(plan._id), currency: 'INR' })
  );
}

function recordsFor(buyer, plan) {
  return X.PaymentRecord.find({ studentId: buyer.student._id, serviceId: plan._id }).sort({ createdAt: 1 }).lean();
}

function lockCount(buyer) {
  return X.OrderLock.collection.countDocuments({ studentId: buyer.student._id });
}

test('contention: while one request holds the gateway call, every other request for the same plan gets 409 PAYMENT_IN_PROGRESS and no second order is created', async function () {
  silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  let release;
  stub.state.createGate = new Promise(function (resolve) { release = resolve; });

  const first = placeOrder(buyer, plan);
  await waitFor(function () { return stub.state.createCalls.length === 1; }, 'the first request to reach the gateway');

  const others = await Promise.all([1, 2, 3, 4].map(function () { return placeOrder(buyer, plan); }));

  others.forEach(function (response) {
    assert.equal(response.status, 409);
    assert.equal(response.body.code, 'PAYMENT_IN_PROGRESS');
  });
  assert.equal(stub.state.createCalls.length, 1, 'contending requests must not reach the gateway');

  release();
  const winner = await first;

  assert.equal(winner.status, 201);
  assert.equal((await recordsFor(buyer, plan)).length, 1, 'exactly one pending record');
  assert.equal(await lockCount(buyer), 0, 'the lock is released after success');
});

test('parallel burst: five simultaneous requests create exactly one gateway order and one record', async function () {
  silence();
  stub.state.createDelayMs = 150;
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const responses = await Promise.all([1, 2, 3, 4, 5].map(function () { return placeOrder(buyer, plan); }));
  const statuses = responses.map(function (r) { return r.status; });

  assert.equal(statuses.filter(function (s) { return s === 201; }).length, 1, 'exactly one request creates the order: ' + statuses.join(','));
  statuses.forEach(function (s) { assert.ok(s === 201 || s === 200 || s === 409, 'unexpected status ' + s); });
  assert.equal(stub.state.createCalls.length, 1, 'exactly one gateway order');
  assert.equal((await recordsFor(buyer, plan)).length, 1, 'exactly one pending record');
  assert.equal(await lockCount(buyer), 0);
});

test('an earlier unpaid order for the same plan is reused (200, reused: true) with no new gateway order', async function () {
  silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const first = await placeOrder(buyer, plan);
  const second = await placeOrder(buyer, plan);

  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.body.reused, true);
  assert.equal(second.body.orderId, first.body.orderId);
  assert.equal(stub.state.createCalls.length, 1);
  assert.equal(await lockCount(buyer), 0, 'the lock is released after a reuse as well');
});

test('different plans for the same student are not serialised against each other', async function () {
  silence();
  stub.state.createDelayMs = 100;
  const planA = await makePlan(500);
  const planB = await makePlan(700);
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const results = await Promise.all([placeOrder(buyer, planA), placeOrder(buyer, planB)]);

  assert.deepEqual(results.map(function (r) { return r.status; }), [201, 201]);
  assert.notEqual(results[0].body.orderId, results[1].body.orderId);
  assert.equal(stub.state.createCalls.length, 2);
});

test('different students buying the same plan do not block each other', async function () {
  silence();
  stub.state.createDelayMs = 100;
  const plan = await makePlan();
  const a = await fixtures.registerStudent(ctx, PREFIX);
  const b = await fixtures.registerStudent(ctx, PREFIX);

  const results = await Promise.all([placeOrder(a, plan), placeOrder(b, plan)]);

  assert.deepEqual(results.map(function (r) { return r.status; }), [201, 201]);
  assert.notEqual(results[0].body.orderId, results[1].body.orderId);
});

test('a gateway failure releases the lock and records nothing; a retry then succeeds', async function () {
  silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  stub.state.createError = Object.assign(new Error('gateway exploded'), { statusCode: 502 });
  const failed = await placeOrder(buyer, plan);

  assert.equal(failed.status, 500);
  assert.equal(failed.body.error, 'Failed to create payment order');
  assert.equal((await recordsFor(buyer, plan)).length, 0);
  assert.equal(await lockCount(buyer), 0, 'the lock is released after a failure');

  stub.state.createError = null;
  const retry = await placeOrder(buyer, plan);

  assert.equal(retry.status, 201);
  assert.equal((await recordsFor(buyer, plan)).length, 1);
});

test('a slow gateway: 503 PAYMENT_GATEWAY_TIMEOUT, lock released, nothing recorded; a retry succeeds', async function () {
  silence();
  orderLock.timings.razorpayWaitMs = 200;
  stub.state.createDelayMs = 600;

  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const slow = await placeOrder(buyer, plan);

  assert.equal(slow.status, 503);
  assert.equal(slow.body.code, 'PAYMENT_GATEWAY_TIMEOUT');
  assert.equal((await recordsFor(buyer, plan)).length, 0, 'a timed-out order is never recorded');
  assert.equal(await lockCount(buyer), 0, 'the lock is released after a timeout');

  await sleep(700); // the late gateway call finishes (an unexposed orphan; documented limit)
  stub.state.createDelayMs = 0;
  Object.assign(orderLock.timings, savedTimings);

  const retry = await placeOrder(buyer, plan);

  assert.equal(retry.status, 201);
  assert.equal((await recordsFor(buyer, plan)).length, 1);
});

test('STALE OWNER: a request whose lock expired and was taken over must not expose or record its order', async function () {
  const lines = silence();
  orderLock.timings.lifetimeMs = 800;
  orderLock.timings.commitMarginMs = 150;
  orderLock.timings.razorpayWaitMs = 8000;

  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  let releaseA;
  stub.state.createGate = new Promise(function (resolve) { releaseA = resolve; });

  const aPromise = placeOrder(buyer, plan);
  await waitFor(function () { return stub.state.createCalls.length === 1; }, 'A to reach the gateway');

  await sleep(1000); // A's lock expires (database clock)

  const b = await placeOrder(buyer, plan);
  assert.equal(b.status, 201, 'B takes over and is served');

  releaseA();
  const a = await aPromise;

  assert.equal(a.status, 409);
  assert.equal(a.body.code, 'PAYMENT_IN_PROGRESS');

  const records = await recordsFor(buyer, plan);
  assert.equal(records.length, 1, 'only one order is recorded');
  assert.equal(records[0].razorpayOrderId, b.body.orderId, 'the recorded order is the new owner order');

  const orderIds = Array.from(stub.state.orders.keys());
  const staleOrderId = orderIds.find(function (id) { return id !== b.body.orderId; });

  assert.equal(orderIds.length, 2, 'DOCUMENTED LIMIT: two gateway orders exist; only one is exposed and recorded');
  assert.ok(JSON.stringify(a.body).indexOf(staleOrderId) === -1, 'the stale order id is never exposed');
  assert.ok(lines.some(function (l) { return l.indexOf('order_lock_lost') !== -1 && l.indexOf(staleOrderId) !== -1; }), 'the lost lock is logged with the orphan order id');
  assert.equal(await lockCount(buyer), 0);
});

test('existing behaviour kept: a price change invalidates the stale unpaid order and issues a new one', async function () {
  silence();
  const plan = await makePlan(500);
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const first = await placeOrder(buyer, plan);
  assert.equal(first.status, 201);

  await ctx.models.AvailableService.updateOne({ _id: plan._id }, { $set: { priceINR: 800 } });
  const second = await placeOrder(buyer, plan);

  assert.equal(second.status, 201);
  assert.notEqual(second.body.orderId, first.body.orderId);
  assert.equal(second.body.amount, 80000);

  const records = await recordsFor(buyer, plan);
  assert.equal(records.length, 2);
  assert.equal(records[0].status, 'failed');
  assert.equal(records[0].gatewayResponse.reason, 'price_changed');
  assert.equal(records[1].razorpayOrderId, second.body.orderId);
});

test('existing behaviour kept: an unreachable gateway while checking the earlier order answers 503 and creates nothing', async function () {
  silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  assert.equal((await placeOrder(buyer, plan)).status, 201);

  stub.state.fetchError = Object.assign(new Error('network down'), { statusCode: 503 });
  const response = await placeOrder(buyer, plan);

  assert.equal(response.status, 503);
  assert.equal(stub.state.createCalls.length, 1, 'no second order while the first cannot be checked');
  assert.equal(await lockCount(buyer), 0);
});

// The three tests below cover the "earlier order" branches that now run INSIDE the lock (found missing in the
// code review): they were refactored from direct responses to returned results, so each branch is exercised.

test('an earlier order that is already PAID is applied once; no second order is issued; the lock is released', async function () {
  silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const first = await placeOrder(buyer, plan);
  assert.equal(first.status, 201);
  stub.payOrder(first.body.orderId, { status: 'captured' });

  const second = await placeOrder(buyer, plan);

  assert.equal(second.status, 409);
  assert.equal(second.body.code, 'PAYMENT_ALREADY_APPLIED');
  assert.equal(stub.state.createCalls.length, 1, 'a paid order must not be followed by a new payable order');
  assert.equal(await ctx.models.ActiveSubscription.countDocuments({ studentId: buyer.student._id, serviceId: plan._id }), 1, 'the plan was applied exactly once');
  assert.equal(await lockCount(buyer), 0);
});

test('an earlier order that was paid but cannot be applied (amount mismatch) answers 409 PAYMENT_PENDING_FULFILMENT, grants nothing and issues no new order', async function () {
  silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const first = await placeOrder(buyer, plan);
  assert.equal(first.status, 201);
  stub.payOrder(first.body.orderId, { status: 'captured', amount: 100 });

  const second = await placeOrder(buyer, plan);

  assert.equal(second.status, 409);
  assert.equal(second.body.code, 'PAYMENT_PENDING_FULFILMENT');
  assert.equal(stub.state.createCalls.length, 1);
  assert.equal(await ctx.models.ActiveSubscription.countDocuments({ studentId: buyer.student._id, serviceId: plan._id }), 0, 'nothing is granted for a mismatched payment');
  assert.equal(await lockCount(buyer), 0);
});

// History: this test used to expect the attempted order to be invalidated and a NEW order issued. That let a
// student pay twice while a first payment was still in flight (review finding D); an attempted order (a failed
// or authorised attempt on it) is now REUSED on the same order and never replaced.
test('an earlier order that was only attempted (no captured payment) is REUSED: same order, no second gateway order, record untouched', async function () {
  silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const first = await placeOrder(buyer, plan);
  assert.equal(first.status, 201);
  stub.payOrder(first.body.orderId, { status: 'failed' });

  const second = await placeOrder(buyer, plan);

  assert.equal(second.status, 200);
  assert.equal(second.body.reused, true);
  assert.equal(second.body.orderId, first.body.orderId);
  assert.equal(stub.state.createCalls.length, 1, 'no second gateway order');

  const records = await recordsFor(buyer, plan);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, 'pending');
  assert.equal(await lockCount(buyer), 0);
});
