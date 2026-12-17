'use strict';

// Hardening tests for the subscription PLAN createOrder lock, added after the code review:
//   1. the lookup of the earlier order (orders.fetch) is bounded, so a hung gateway cannot hold the lock open;
//   2. a request whose lock expired and was taken over must not reuse, invalidate or fulfil anything
//      (ownership/fencing check after the lookup), shown for the reuse, price-change and paid branches;
//   3. a gateway answer that arrives AFTER the timeout is logged (ids and status codes only), never exposed.
// Real route and controller, real isolated QA database, SIMULATED gateway (tests/support/razorpay-stub.js).
// These prove SERVER-SIDE behaviour only, not real Razorpay behaviour.

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const stub = require('./support/razorpay-stub');
stub.install();

const harness = require('./support/test-harness');
const fixtures = require('./support/payment-fixtures');

const PREFIX = 'qag5h';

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
    name: fixtures.NAME_PREFIX + 'hardening plan ' + harness.uniqueToken(''),
    tier: 'paid',
    description: 'QA plan for the createOrder hardening tests',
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

function jsonLines(lines, event) {
  return lines
    .filter(function (line) { return line.indexOf('"event":"' + event + '"') !== -1; })
    .map(function (line) { return JSON.parse(line); });
}

// Starts request A with its lookup of the earlier order held at the gateway, lets A's lock expire, then lets
// request C take the lock over and finish. Returns A's promise (still waiting), a function that releases A, and C's answer.
async function holdLookupThroughTakeover(buyer, plan) {
  orderLock.timings.lifetimeMs = 800;
  orderLock.timings.commitMarginMs = 150;
  orderLock.timings.razorpayWaitMs = 8000;

  let releaseA;
  stub.state.fetchGate = new Promise(function (resolve) { releaseA = resolve; });

  const aPromise = placeOrder(buyer, plan);
  await waitFor(function () { return stub.state.fetchCalls.length === 1; }, 'A to reach the order lookup');

  await sleep(1000); // A's lock expires (database clock)

  const c = await placeOrder(buyer, plan);

  return { aPromise: aPromise, releaseA: releaseA, c: c };
}

test('a hung lookup of the earlier order is bounded: 503 PAYMENT_GATEWAY_TIMEOUT, nothing created, lock released, a retry is served', async function () {
  const lines = silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const first = await placeOrder(buyer, plan);
  assert.equal(first.status, 201);

  orderLock.timings.razorpayWaitMs = 150;
  stub.state.fetchDelayMs = 1500;

  const started = Date.now();
  const hung = await placeOrder(buyer, plan);
  const elapsed = Date.now() - started;

  assert.equal(hung.status, 503);
  assert.equal(hung.body.code, 'PAYMENT_GATEWAY_TIMEOUT');
  assert.ok(elapsed < 1200, 'the request stopped waiting for the gateway (took ' + elapsed + ' ms)');
  assert.equal(stub.state.createCalls.length, 1, 'no second order while the earlier one cannot be checked');
  assert.equal((await recordsFor(buyer, plan)).length, 1);
  assert.equal(await lockCount(buyer), 0, 'the lock is released after the timeout');
  assert.equal(jsonLines(lines, 'order_lookup_timeout').length, 1);

  // The abandoned lookup answers later: it is logged with the order id only and changes nothing.
  await waitFor(function () { return jsonLines(lines, 'order_call_late_result').length === 1; }, 'the late lookup to be logged', 4000);
  const late = jsonLines(lines, 'order_call_late_result')[0];
  assert.deepEqual(Object.keys(late).sort(), ['event', 'label', 'orderId']);
  assert.equal(late.label, 'Razorpay order lookup');
  assert.equal(late.orderId, first.body.orderId);

  stub.state.fetchDelayMs = 0;
  Object.assign(orderLock.timings, savedTimings);

  const retry = await placeOrder(buyer, plan);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.reused, true);
  assert.equal(retry.body.orderId, first.body.orderId);
});

test('STALE OWNER during the lookup, reuse path: the old request must not return the earlier order', async function () {
  const lines = silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const first = await placeOrder(buyer, plan);
  assert.equal(first.status, 201);

  const run = await holdLookupThroughTakeover(buyer, plan);
  assert.equal(run.c.status, 200, 'the new owner is served and reuses the earlier order');
  assert.equal(run.c.body.reused, true);

  run.releaseA();
  const a = await run.aPromise;

  assert.equal(a.status, 409);
  assert.equal(a.body.code, 'PAYMENT_IN_PROGRESS');
  assert.ok(jsonLines(lines, 'order_lock_lost').some(function (entry) { return entry.stage === 'earlier_order_check'; }), 'the lost lock is logged');
  assert.equal(stub.state.createCalls.length, 1);
  assert.equal((await recordsFor(buyer, plan)).length, 1);
  assert.equal(await lockCount(buyer), 0);
});

test('STALE OWNER during the lookup, price-change path: the old request must not invalidate the record or create a third order', async function () {
  const lines = silence();
  const plan = await makePlan(500);
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const first = await placeOrder(buyer, plan);
  assert.equal(first.status, 201);
  await ctx.models.AvailableService.updateOne({ _id: plan._id }, { $set: { priceINR: 800 } });

  const run = await holdLookupThroughTakeover(buyer, plan);
  assert.equal(run.c.status, 201, 'the new owner invalidates the stale order and issues a new one');

  run.releaseA();
  const a = await run.aPromise;

  assert.equal(a.status, 409);
  assert.equal(a.body.code, 'PAYMENT_IN_PROGRESS');
  assert.equal(stub.state.createCalls.length, 2, 'the stale request created no third gateway order');

  const records = await recordsFor(buyer, plan);
  assert.equal(records.length, 2);
  assert.equal(records[0].status, 'failed');
  assert.equal(records[0].gatewayResponse.reason, 'price_changed');
  assert.equal(records[1].status, 'pending');
  assert.equal(records[1].razorpayOrderId, run.c.body.orderId, 'only the new owner order is recorded');
  assert.ok(jsonLines(lines, 'order_lock_lost').some(function (entry) { return entry.stage === 'earlier_order_check'; }));
  assert.equal(await lockCount(buyer), 0);
});

test('STALE OWNER during the lookup, paid path: the old request must not apply the payment; it is applied exactly once', async function () {
  silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const first = await placeOrder(buyer, plan);
  assert.equal(first.status, 201);
  stub.payOrder(first.body.orderId, { status: 'captured' });

  const run = await holdLookupThroughTakeover(buyer, plan);
  assert.equal(run.c.status, 409);
  assert.equal(run.c.body.code, 'PAYMENT_ALREADY_APPLIED', 'the new owner applies the payment');

  run.releaseA();
  const a = await run.aPromise;

  assert.equal(a.status, 409);
  assert.equal(a.body.code, 'PAYMENT_IN_PROGRESS', 'the stale request does not take part');
  assert.equal(stub.state.createCalls.length, 1);
  assert.equal(await ctx.models.ActiveSubscription.countDocuments({ studentId: buyer.student._id, serviceId: plan._id }), 1, 'applied exactly once');
  assert.equal(await lockCount(buyer), 0);
});

test('LATE RESULT: an order created by the gateway after the timeout is logged with its id only, never recorded or exposed', async function () {
  const lines = silence();
  orderLock.timings.razorpayWaitMs = 100;
  stub.state.createDelayMs = 400;

  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const response = await placeOrder(buyer, plan);

  assert.equal(response.status, 503);
  assert.equal(response.body.code, 'PAYMENT_GATEWAY_TIMEOUT');

  await waitFor(function () { return jsonLines(lines, 'order_call_late_result').length === 1; }, 'the late order to be logged', 4000);

  const late = jsonLines(lines, 'order_call_late_result')[0];
  assert.deepEqual(Object.keys(late).sort(), ['event', 'label', 'orderId'], 'ids only: no student, email or amount');
  assert.equal(late.label, 'Razorpay order creation');
  assert.equal(late.orderId, 'order_stub_1');
  assert.ok(JSON.stringify(response.body).indexOf('order_stub_1') === -1, 'the late order id is never exposed');
  assert.equal((await recordsFor(buyer, plan)).length, 0, 'a timed-out order is never recorded');
  assert.equal(stub.state.orders.size, 1, 'DOCUMENTED LIMIT: the abandoned gateway order exists at the gateway, unexposed');
  assert.equal(await lockCount(buyer), 0);
});

test('LATE FAILURE: a gateway error after the timeout is logged with its status code only (no message text) and causes no unhandled rejection', async function () {
  const lines = silence();
  orderLock.timings.razorpayWaitMs = 100;
  stub.state.createDelayMs = 300;
  stub.state.createError = Object.assign(new Error('gateway said something with private details'), { statusCode: 502, name: 'GatewayError' });

  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const unhandled = [];
  const onUnhandled = function (reason) { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);

  try {
    const response = await placeOrder(buyer, plan);
    assert.equal(response.status, 503);

    await waitFor(function () { return jsonLines(lines, 'order_call_late_failure').length === 1; }, 'the late failure to be logged', 4000);
    await sleep(100);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }

  const late = jsonLines(lines, 'order_call_late_failure')[0];
  assert.deepEqual(Object.keys(late).sort(), ['error', 'event', 'label', 'statusCode']);
  assert.equal(late.statusCode, 502);
  assert.ok(lines.join('\n').indexOf('private details') === -1, 'the gateway error text is not logged');
  assert.equal(unhandled.length, 0);
});

test('a call that answers in time logs nothing about being late', async function () {
  const lines = silence();

  const value = await orderLock.withTimeout(Promise.resolve({ id: 'order_fast' }), 200, 'fast call');
  await sleep(300);

  assert.equal(value.id, 'order_fast');
  assert.equal(jsonLines(lines, 'order_call_late_result').length, 0);
  assert.equal(jsonLines(lines, 'order_call_late_failure').length, 0);
});
