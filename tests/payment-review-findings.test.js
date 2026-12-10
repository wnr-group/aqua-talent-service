'use strict';

// Regression tests for the payment review findings A-E (and the currency-error recovery):
//   A  an earlier order is invalidated only while it is still open (atomic, never overwrites a claimed or
//      completed record), for the plan and for every add-on type
//   B  the add-on / pay-per-job earlier-order lookup is time-bounded and re-checks lock ownership
//   C  one plan can never have two payable orders (INR and USD), even when requested at the same time
//   D  an earlier order with an attempted or authorised payment is reused, never replaced
//   E  a webhook with no payment entity does not fail a good record; a late failure never resets another
//      caller's live claim
// Real routes and controllers, real isolated QA database, SIMULATED gateway (tests/support/razorpay-stub.js).
// These prove SERVER-SIDE behaviour only, not real Razorpay behaviour.

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const stub = require('./support/razorpay-stub');
stub.install();

const harness = require('./support/test-harness');
const fixtures = require('./support/payment-fixtures');

const PREFIX = 'qarf';
const TYPE_NAMES = Object.keys(fixtures.TYPES);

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

function notFound() {
  return Object.assign(new Error('The requested resource was not found'), { statusCode: 404 });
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

// ---- plan helpers ---------------------------------------------------------------------------------------

async function makePlan() {
  return ctx.models.AvailableService.create({
    name: fixtures.NAME_PREFIX + 'rf plan ' + harness.uniqueToken(''),
    tier: 'paid',
    description: 'QA plan for the review-finding regressions',
    maxApplications: 5,
    price: 10,
    priceINR: 500,
    priceUSD: 7,
    isActive: true
  });
}

function planOrder(buyer, plan, currency) {
  return Promise.resolve(
    request(ctx.app)
      .post('/api/payments/create-order')
      .set({ Authorization: 'Bearer ' + buyer.token })
      .send({ serviceId: String(plan._id), currency: currency || 'INR' })
  );
}

const planRecords = (buyer, plan) => X.PaymentRecord.find({ studentId: buyer.student._id, serviceId: plan._id }).sort({ createdAt: 1 }).lean();
const lockCount = (buyer) => X.OrderLock.collection.countDocuments({ studentId: buyer.student._id });

// ---- A: conditional invalidation ------------------------------------------------------------------------

test('A [plan]: an earlier order that gets CLAIMED between the gateway lookup and the invalidation is never overwritten, and no new order is issued', async function () {
  silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const first = await planOrder(buyer, plan);
  assert.equal(first.status, 201);

  // The gateway no longer knows the order (404) AND, at that very moment, a webhook claims the record.
  test.mock.method(stub.client.orders, 'fetch', async function (orderId) {
    await X.PaymentRecord.updateOne({ razorpayOrderId: orderId }, { $set: { status: 'processing', processingStartedAt: new Date() } });
    throw notFound();
  });

  const second = await planOrder(buyer, plan);

  assert.equal(second.status, 409);
  assert.equal(second.body.code, 'PAYMENT_PENDING_FULFILMENT');
  assert.equal(stub.state.createCalls.length, 1, 'no second payable order');

  const records = await planRecords(buyer, plan);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, 'processing', 'the claimed record is NOT overwritten with failed');
  assert.equal(await lockCount(buyer), 0);
});

for (const type of TYPE_NAMES) {
  test('A [' + type + ']: an earlier order claimed between the lookup and the invalidation is never overwritten, and no new order is issued', async function () {
    silence();
    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();

    const first = await sc.placeOrder(buyer);
    assert.equal(first.status, 200);

    test.mock.method(stub.client.orders, 'fetch', async function (orderId) {
      await X.PaymentRecord.updateOne({ razorpayOrderId: orderId }, { $set: { status: 'processing', processingStartedAt: new Date() } });
      throw notFound();
    });

    const second = await sc.placeOrder(buyer);

    assert.equal(second.status, 409);
    assert.equal(second.body.code, 'PAYMENT_PENDING_FULFILMENT');
    assert.equal(stub.state.createCalls.length, 1);

    const records = await sc.records(buyer);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 'processing');
  });
}

// ---- B: add-on lookup is bounded and ownership-checked --------------------------------------------------

for (const type of TYPE_NAMES) {
  test('B [' + type + ']: a gateway that never answers the earlier-order lookup gives 503 PAYMENT_GATEWAY_TIMEOUT, creates nothing, leaves the record alone and releases the lock', async function () {
    silence();
    orderLock.timings.razorpayWaitMs = 150;
    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();

    const first = await sc.placeOrder(buyer);
    assert.equal(first.status, 200);

    test.mock.method(stub.client.orders, 'fetch', function () { return new Promise(function () {}); });

    const second = await sc.placeOrder(buyer);

    assert.equal(second.status, 503);
    assert.equal(second.body.code, 'PAYMENT_GATEWAY_TIMEOUT');
    assert.equal(stub.state.createCalls.length, 1);

    const records = await sc.records(buyer);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 'pending');
    assert.equal(await lockCount(buyer), 0, 'the lock is released after the timeout');
  });

  test('B [' + type + ']: a request whose lock expired during the earlier-order lookup must not reuse or invalidate anything (409 PAYMENT_IN_PROGRESS)', async function () {
    const lines = silence();
    orderLock.timings.lifetimeMs = 2500;
    orderLock.timings.commitMarginMs = 150;
    orderLock.timings.razorpayWaitMs = 12000;

    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();

    const first = await sc.placeOrder(buyer);
    assert.equal(first.status, 200);

    // The FIRST lookup stalls; later lookups pass straight through.
    const realFetch = stub.client.orders.fetch.bind(stub.client.orders);
    let release;
    const gate = new Promise(function (resolve) { release = resolve; });
    let calls = 0;

    test.mock.method(stub.client.orders, 'fetch', async function (orderId) {
      calls += 1;

      if (calls === 1) {
        await gate;
      }

      return realFetch(orderId);
    });

    const stale = Promise.resolve(sc.placeOrder(buyer));
    await waitFor(function () { return calls === 1; }, 'the stale request to reach the lookup');
    await sleep(2700); // the stale request's lock expires (database clock)

    const takeover = await sc.placeOrder(buyer);
    assert.equal(takeover.status, 200, 'the new owner reuses the open order');
    assert.equal(takeover.body.orderId, first.body.orderId);

    release();
    const late = await stale;

    assert.equal(late.status, 409);
    assert.equal(late.body.code, 'PAYMENT_IN_PROGRESS');
    assert.ok(lines.some(function (l) { return l.indexOf('order_lock_lost') !== -1 && l.indexOf('earlier_order_check') !== -1; }), 'the lost lock is logged');
    assert.equal(stub.state.createCalls.length, 1, 'still exactly one gateway order');

    const records = await sc.records(buyer);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 'pending', 'the stale request did not invalidate the record');
  });
}

// ---- C: one payable order per plan, whatever the currency -----------------------------------------------

// Deterministic on purpose: the first (INR) request is held at the gateway, so the USD request is certain to
// arrive while the lock is held. (Whether two requests that merely start together overlap depends on timing;
// when they do not, the second one simply invalidates the first, which the next test shows.)
test('C: while an INR order is being created, a USD request for the same plan is refused (409 PAYMENT_IN_PROGRESS) and only one order exists', async function () {
  silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  let release;
  stub.state.createGate = new Promise(function (resolve) { release = resolve; });

  const inr = planOrder(buyer, plan, 'INR');
  await waitFor(function () { return stub.state.createCalls.length === 1; }, 'the INR request to reach the gateway');

  const usd = await planOrder(buyer, plan, 'USD');

  assert.equal(usd.status, 409);
  assert.equal(usd.body.code, 'PAYMENT_IN_PROGRESS');
  assert.equal(stub.state.createCalls.length, 1, 'the USD request never reached the gateway');

  release();
  assert.equal((await inr).status, 201);

  const records = await planRecords(buyer, plan);
  assert.equal(records.length, 1);
  assert.equal(records[0].currency, 'INR');
  assert.equal(records[0].status, 'pending');
  assert.equal(await lockCount(buyer), 0);
});

test('C: after switching currency the old order is invalidated with reason currency_changed and only the new one is payable', async function () {
  silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  assert.equal((await planOrder(buyer, plan, 'INR')).status, 201);
  assert.equal((await planOrder(buyer, plan, 'USD')).status, 201);

  const records = await planRecords(buyer, plan);
  const open = records.filter(function (r) { return r.status === 'pending'; });

  assert.equal(records.length, 2);
  assert.equal(open.length, 1);
  assert.equal(open[0].currency, 'USD');
  assert.equal(records[0].status, 'failed');
  assert.equal(records[0].gatewayResponse.reason, 'currency_changed');
});

// ---- D: an attempted / authorised order is reused -------------------------------------------------------

test('D [plan]: an order with an AUTHORISED payment in flight is reused and the record is left untouched', async function () {
  silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const first = await planOrder(buyer, plan);
  stub.payOrder(first.body.orderId, { status: 'authorized' });

  const second = await planOrder(buyer, plan);

  assert.equal(second.status, 200);
  assert.equal(second.body.orderId, first.body.orderId);
  assert.equal(second.body.reused, true);
  assert.equal(stub.state.createCalls.length, 1);
  assert.equal((await planRecords(buyer, plan))[0].status, 'pending');
});

// ---- E: webhook without a payment entity; a late failure never resets someone else's claim --------------

function signedWebhook(payload) {
  const body = JSON.stringify(payload);

  return request(ctx.app)
    .post('/api/webhooks/razorpay')
    .set({ 'content-type': 'application/json', 'x-razorpay-signature': stub.signWebhook(body) })
    .send(body);
}

test('E1: a signed webhook that carries only an ORDER entity does not fail the record; a captured payment found at the gateway still fulfils it exactly once', async function () {
  silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const created = await planOrder(buyer, plan);
  stub.payOrder(created.body.orderId, { status: 'captured' });

  const orderOnly = { event: 'order.paid', payload: { order: { entity: { id: created.body.orderId, status: 'paid' } } } };

  assert.equal((await signedWebhook(orderOnly)).status, 200);
  assert.equal((await signedWebhook(orderOnly)).status, 200, 'a redelivery is harmless');

  const records = await planRecords(buyer, plan);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, 'completed');
  assert.equal(await ctx.models.ActiveSubscription.countDocuments({ studentId: buyer.student._id, serviceId: plan._id }), 1, 'exactly one subscription');
});

test('E1: an order-only webhook for an order with NO captured payment leaves the record pending (it is not marked failed)', async function () {
  silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const created = await planOrder(buyer, plan);
  stub.payOrder(created.body.orderId, { status: 'failed' });

  await signedWebhook({ event: 'order.paid', payload: { order: { entity: { id: created.body.orderId, status: 'attempted' } } } });

  const records = await planRecords(buyer, plan);
  assert.equal(records[0].status, 'pending', 'a webhook that says nothing about a payment must not fail the record');
  assert.equal(await ctx.models.ActiveSubscription.countDocuments({ studentId: buyer.student._id, serviceId: plan._id }), 0);
});

test('E2: a caller that failed late must NOT reset a live claim that another caller took over', async function () {
  silence();
  const { fulfilPaymentRecord } = require('../src/services/paymentFulfilmentService');
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const created = await planOrder(buyer, plan);
  const payment = stub.payOrder(created.body.orderId, { status: 'captured' });
  const record = await X.PaymentRecord.findOne({ razorpayOrderId: created.body.orderId });

  // Caller A claims the record, then stalls inside the grant and finally fails.
  const realFindById = ctx.models.AvailableService.findById.bind(ctx.models.AvailableService);
  let release;
  const gate = new Promise(function (resolve) { release = resolve; });
  let stalled = 0;

  test.mock.method(ctx.models.AvailableService, 'findById', async function (id) {
    if (stalled === 0) {
      stalled += 1;
      await gate;
      throw new Error('forced grant failure for caller A');
    }

    return realFindById(id);
  });

  const callerA = fulfilPaymentRecord(record._id, { source: 'checkout', payment: payment });
  await waitFor(function () { return stalled === 1; }, 'caller A to stall inside the grant');

  const claimedByA = await X.PaymentRecord.findById(record._id).lean();
  assert.equal(claimedByA.status, 'processing');

  // Caller B takes the record over (what a stale-claim takeover does): a NEWER claim time.
  const bClaimTime = new Date(claimedByA.processingStartedAt.getTime() + 60 * 1000);
  await X.PaymentRecord.updateOne({ _id: record._id }, { $set: { processingStartedAt: bClaimTime } });

  release();
  const outcomeA = await callerA;
  assert.equal(outcomeA.status, 'retryable_failure', 'caller A reports its own failure');

  const after = await X.PaymentRecord.findById(record._id).lean();
  assert.equal(after.status, 'processing', "caller B's live claim must not be reset to pending by caller A");
  assert.equal(after.processingStartedAt.getTime(), bClaimTime.getTime(), "caller B's claim time is intact");
});

test('E2 control: with no takeover, a failing caller DOES release its own claim back to pending (the record stays recoverable)', async function () {
  silence();
  const { fulfilPaymentRecord } = require('../src/services/paymentFulfilmentService');
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const created = await planOrder(buyer, plan);
  const payment = stub.payOrder(created.body.orderId, { status: 'captured' });
  const record = await X.PaymentRecord.findOne({ razorpayOrderId: created.body.orderId });

  test.mock.method(ctx.models.AvailableService, 'findById', async function () { throw new Error('forced grant failure'); });

  const outcome = await fulfilPaymentRecord(record._id, { source: 'checkout', payment: payment });

  assert.equal(outcome.status, 'retryable_failure');

  const after = await X.PaymentRecord.findById(record._id).lean();
  assert.equal(after.status, 'pending', 'its own claim is released so a retry can fulfil it');
  assert.equal(after.processingStartedAt, null);
});

test('D [plan + currency switch]: an attempted order with a payment in flight is reused even if currency changes, never invalidated', async function () {
  silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const first = await planOrder(buyer, plan, 'INR');
  assert.equal(first.status, 201);
  stub.payOrder(first.body.orderId, { status: 'authorized' });

  const second = await planOrder(buyer, plan, 'USD');

  assert.equal(second.status, 200);
  assert.equal(second.body.orderId, first.body.orderId);
  assert.equal(second.body.currency, 'INR');
  assert.equal(second.body.reused, true);
  assert.equal(stub.state.createCalls.length, 1);

  const records = await planRecords(buyer, plan);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, 'pending');
});
