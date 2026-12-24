'use strict';

// fulfilFromGateway reads the order's payments from the gateway. When an earlier order is PAID and the
// gateway does not answer that read in time, order creation must answer "being applied, do not pay again"
// (409 PAYMENT_PENDING_FULFILMENT, reason GATEWAY_TIMEOUT): it must not hang while holding the order lock,
// must not offer a new payable order, and must grant nothing by itself. Once the gateway answers again the
// payment is applied exactly once. Real routes, real isolated QA database, SIMULATED gateway.
// These prove SERVER-SIDE behaviour only, not real Razorpay behaviour.

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const stub = require('./support/razorpay-stub');
stub.install();

const harness = require('./support/test-harness');
const fixtures = require('./support/payment-fixtures');

const PREFIX = 'qag5f';

let ctx;
let X;
let orderLock;
let fulfilment;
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

function jsonLines(lines, event) {
  return lines
    .filter(function (line) { return line.indexOf('"event":"' + event + '"') !== -1; })
    .map(function (line) { return JSON.parse(line); });
}

test.before(async function () {
  ctx = await harness.boot();
  stub.applyEnv();
  X = fixtures.loadExtraModels();
  orderLock = require('../src/services/orderLockService');
  fulfilment = require('../src/services/paymentFulfilmentService');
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

function lockCount(buyer) {
  return X.OrderLock.collection.countDocuments({ studentId: buyer.student._id });
}

async function makePlan() {
  return ctx.models.AvailableService.create({
    name: fixtures.NAME_PREFIX + 'fulfil timeout plan ' + harness.uniqueToken(''),
    tier: 'paid',
    description: 'QA plan for the fulfilFromGateway timeout tests',
    maxApplications: 5,
    price: 10,
    priceINR: 999,
    priceUSD: 12,
    isActive: true
  });
}

function placePlanOrder(buyer, plan) {
  return Promise.resolve(
    request(ctx.app)
      .post('/api/payments/create-order')
      .set({ Authorization: 'Bearer ' + buyer.token })
      .send({ serviceId: String(plan._id), currency: 'INR' })
  );
}

function planApplied(buyer, plan) {
  return ctx.models.ActiveSubscription.countDocuments({ studentId: buyer.student._id, serviceId: plan._id });
}

test('PLAN: a paid earlier order and a silent gateway answers 409 PAYMENT_PENDING_FULFILMENT (GATEWAY_TIMEOUT), grants nothing, creates nothing, releases the lock', async function () {
  const lines = silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const first = await placePlanOrder(buyer, plan);
  assert.equal(first.status, 201);
  stub.payOrder(first.body.orderId, { status: 'captured' });

  orderLock.timings.razorpayWaitMs = 150;
  stub.state.fetchPaymentsDelayMs = 1500;

  const started = Date.now();
  const second = await placePlanOrder(buyer, plan);
  const elapsed = Date.now() - started;

  assert.equal(second.status, 409);
  assert.equal(second.body.code, 'PAYMENT_PENDING_FULFILMENT');
  assert.equal(second.body.reason, 'GATEWAY_TIMEOUT');
  assert.ok(/do not pay again/i.test(second.body.error));
  assert.ok(elapsed < 1200, 'the request stopped waiting (took ' + elapsed + ' ms)');
  assert.equal(stub.state.createCalls.length, 1, 'no new payable order');
  assert.equal(await planApplied(buyer, plan), 0, 'nothing is granted by a timed-out lookup');
  assert.equal(await lockCount(buyer), 0, 'the lock is released');
  assert.equal(jsonLines(lines, 'payment_lookup_timeout').length, 1);

  // The abandoned read answers later: logged, and it still grants nothing by itself.
  await waitFor(function () { return jsonLines(lines, 'order_call_late_result').length >= 1; }, 'the late lookup to be logged', 4000);
  assert.equal(jsonLines(lines, 'order_call_late_result')[0].label, 'Razorpay payment lookup');
  assert.equal(await planApplied(buyer, plan), 0);

  // The gateway answers again: the SAME request now applies the payment, exactly once.
  stub.state.fetchPaymentsDelayMs = 0;
  Object.assign(orderLock.timings, savedTimings);

  const third = await placePlanOrder(buyer, plan);
  assert.equal(third.status, 409);
  assert.equal(third.body.code, 'PAYMENT_ALREADY_APPLIED');
  assert.equal(await planApplied(buyer, plan), 1, 'applied exactly once');
  assert.equal(stub.state.createCalls.length, 1);
});

for (const type of Object.keys(fixtures.TYPES)) {
  test('[' + type + '] a paid earlier order and a silent gateway answers 409 PAYMENT_PENDING_FULFILMENT, grants nothing, issues no new order, then recovers', async function () {
    silence();
    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();

    const first = await sc.placeOrder(buyer);
    stub.payOrder(first.body.orderId, { status: 'captured' });

    const before = await sc.entitlement(buyer);

    orderLock.timings.razorpayWaitMs = 150;
    stub.state.fetchPaymentsDelayMs = 1500;

    const second = await sc.placeOrder(buyer);

    assert.equal(second.status, 409);
    assert.equal(second.body.code, 'PAYMENT_PENDING_FULFILMENT');
    assert.equal(second.body.reason, 'GATEWAY_TIMEOUT');
    assert.equal(stub.state.createCalls.length, 1, 'no new payable order');
    assert.deepEqual(await sc.entitlement(buyer), before, 'nothing is granted by a timed-out lookup');
    assert.equal(await lockCount(buyer), 0, 'the lock is released');

    stub.state.fetchPaymentsDelayMs = 0;
    Object.assign(orderLock.timings, savedTimings);

    const third = await sc.placeOrder(buyer);
    assert.equal(third.status, 409);
    assert.equal(third.body.code, 'PAYMENT_ALREADY_APPLIED');
    assert.notDeepEqual(await sc.entitlement(buyer), before, 'the paid order is now applied');
    assert.equal(stub.state.createCalls.length, 1);
  });
}

test('SERVICE: fulfilFromGateway with gatewayTimeoutMs throws ORDER_CALL_TIMEOUT before any claim; without the option it behaves as before', async function () {
  silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const first = await placePlanOrder(buyer, plan);
  stub.payOrder(first.body.orderId, { status: 'captured' });

  const record = await X.PaymentRecord.findOne({ razorpayOrderId: first.body.orderId });
  const statusBefore = record.status;

  stub.state.fetchPaymentsDelayMs = 400;

  await assert.rejects(
    fulfilment.fulfilFromGateway(record._id, { source: 'test', gatewayTimeoutMs: 100 }),
    function (error) { return error.code === 'ORDER_CALL_TIMEOUT'; }
  );

  assert.equal((await X.PaymentRecord.findById(record._id)).status, statusBefore, 'the record is untouched by a timed-out lookup');
  assert.equal(await planApplied(buyer, plan), 0);

  // No option: the same slow gateway is simply waited for (the reconciliation script's behaviour).
  const outcome = await fulfilment.fulfilFromGateway(record._id, { source: 'test' });
  assert.equal(outcome.status, fulfilment.OUTCOME.FULFILLED);
  assert.equal(await planApplied(buyer, plan), 1);
});
