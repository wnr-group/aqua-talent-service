'use strict';

// T5 / G5 backend: duplicate-order protection on the three add-on style purchases, through the real
// routes and controllers, against the isolated QA database and a simulated gateway
// (tests/support/razorpay-stub.js). Each scenario runs once per purchase type.
//
// These tests prove SERVER-SIDE behaviour only. They do not prove real Razorpay behaviour, and they
// deliberately document that two Razorpay orders CAN exist for one purchase (a request that loses
// its lock after calling the gateway leaves an unexposed order behind); what is guaranteed is that
// only one of them is ever exposed to the student and recorded.

const test = require('node:test');
const assert = require('node:assert/strict');

const stub = require('./support/razorpay-stub');
stub.install();

const harness = require('./support/test-harness');
const fixtures = require('./support/payment-fixtures');

const PREFIX = 'qag5';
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

async function lockCount(buyer) {
  return X.OrderLock.collection.countDocuments({ studentId: buyer.student._id });
}

for (const type of TYPE_NAMES) {
  test('[' + type + '] a purchase creates one payable order, records it with its purchase key, and releases the lock', async function () {
    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();

    const res = await sc.placeOrder(buyer);

    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.match(res.body.orderId, /^order_stub_/);
    assert.equal(res.body.key, stub.STUB_KEY_ID);
    assert.equal(res.body.reused, undefined);

    const records = await sc.records(buyer);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 'pending');
    assert.equal(records[0].razorpayOrderId, res.body.orderId);
    assert.equal(records[0].metadata.purchaseKey, sc.keyFor(buyer));
    assert.equal(stub.state.createCalls.length, 1);
    assert.equal(await lockCount(buyer), 0, 'lock released');
  });

  test('[' + type + '] a second request for the same purchase reuses the still-open order (no new gateway order)', async function () {
    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();

    const first = await sc.placeOrder(buyer);
    const second = await sc.placeOrder(buyer);

    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(second.body.orderId, first.body.orderId);
    assert.equal(second.body.reused, true);
    assert.equal(stub.state.createCalls.length, 1);
    assert.equal((await sc.records(buyer)).length, 1);
  });

  test('[' + type + '] concurrent identical requests: one is served, the others get 409 PAYMENT_IN_PROGRESS, one gateway call, one record', async function () {
    silence();
    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();

    let openGate;
    stub.state.createGate = new Promise(function (resolve) { openGate = resolve; });

    const finished = [];
    const requests = [];

    for (let i = 0; i < 6; i += 1) {
      requests.push(Promise.resolve(sc.placeOrder(buyer)).then(function (r) { finished.push(r); return r; }));
    }

    // The five losers answer while the winner is still waiting for the gateway.
    await waitFor(function () { return finished.length === 5; }, 'five losers to be refused');
    assert.equal(stub.state.createCalls.length, 1, 'only the lock owner calls the gateway');

    openGate();
    const all = await Promise.all(requests);

    const ok = all.filter(function (r) { return r.status === 200; });
    const busy = all.filter(function (r) { return r.status === 409; });

    assert.equal(ok.length, 1);
    assert.equal(busy.length, 5);
    assert.ok(busy.every(function (r) { return r.body.code === 'PAYMENT_IN_PROGRESS'; }));
    assert.equal((await sc.records(buyer)).length, 1);
    assert.equal(await lockCount(buyer), 0);
  });

  test('[' + type + '] different students buying the same item do not block each other', async function () {
    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const a = await sc.newBuyer();
    const b = await sc.newBuyer();

    const results = await Promise.all([sc.placeOrder(a), sc.placeOrder(b)]);

    assert.deepEqual(results.map(function (r) { return r.status; }), [200, 200]);
    assert.notEqual(results[0].body.orderId, results[1].body.orderId);
  });

  test('[' + type + '] STALE OWNER: a request whose lock expired and was taken over must not expose or record its order', async function () {
    const lines = silence();
    orderLock.timings.lifetimeMs = 800;
    orderLock.timings.commitMarginMs = 150;
    orderLock.timings.razorpayWaitMs = 8000;

    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();

    let releaseA;
    stub.state.createGate = new Promise(function (resolve) { releaseA = resolve; });

    // A takes the lock and stalls inside the gateway call.
    const aPromise = Promise.resolve(sc.placeOrder(buyer));
    await waitFor(function () { return stub.state.createCalls.length === 1; }, 'A to reach the gateway');

    await sleep(1000); // A's lock expires (database clock)

    // B takes the lock over and completes normally.
    const b = await sc.placeOrder(buyer);
    assert.equal(b.status, 200, 'B takes over and is served');

    // A's stalled gateway call finally returns: A has lost its lock.
    releaseA();
    const a = await aPromise;

    assert.equal(a.status, 409);
    assert.equal(a.body.code, 'PAYMENT_IN_PROGRESS');

    const records = await sc.records(buyer);
    assert.equal(records.length, 1, 'only one order is recorded');
    assert.equal(records[0].razorpayOrderId, b.body.orderId, 'the recorded order is the new owner order');

    const orderIds = Array.from(stub.state.orders.keys());
    const staleOrderId = orderIds.find(function (id) { return id !== b.body.orderId; });

    assert.equal(orderIds.length, 2, 'DOCUMENTED LIMIT: two gateway orders exist; only one is exposed and recorded');
    assert.ok(JSON.stringify(a.body).indexOf(staleOrderId) === -1, 'the stale order id is never exposed');
    assert.equal(await X.PaymentRecord.countDocuments({ razorpayOrderId: staleOrderId }), 0);
    assert.ok(lines.some(function (l) { return l.indexOf('order_lock_lost') !== -1 && l.indexOf(staleOrderId) !== -1; }), 'the lost lock is logged with the orphan order id');
    assert.equal(await lockCount(buyer), 0, 'no lock left behind (the stale release was a no-op)');
  });

  test('[' + type + '] gateway timeout: 503 PAYMENT_GATEWAY_TIMEOUT, lock released, nothing recorded; retry succeeds', async function () {
    silence();
    orderLock.timings.razorpayWaitMs = 200;

    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();

    stub.state.createDelayMs = 700;
    const slow = await sc.placeOrder(buyer);

    assert.equal(slow.status, 503);
    assert.equal(slow.body.code, 'PAYMENT_GATEWAY_TIMEOUT');
    assert.equal(await lockCount(buyer), 0);
    assert.equal((await sc.records(buyer)).length, 0);

    stub.state.createDelayMs = 0;
    const retry = await sc.placeOrder(buyer);
    assert.equal(retry.status, 200);

    await sleep(800); // the abandoned first gateway call completes late
    const records = await sc.records(buyer);

    assert.equal(records.length, 1);
    assert.equal(records[0].razorpayOrderId, retry.body.orderId);
    assert.equal(stub.state.orders.size, 2, 'DOCUMENTED LIMIT: the abandoned gateway call also created an (unexposed) order');
  });

  test('[' + type + '] gateway failure: generic 500, lock released, nothing recorded; retry succeeds', async function () {
    silence();
    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();

    stub.state.createError = new Error('gateway down');
    const failed = await sc.placeOrder(buyer);

    assert.equal(failed.status, 500);
    assert.deepEqual(failed.body, { error: 'Server error' });
    assert.equal(await lockCount(buyer), 0);
    assert.equal((await sc.records(buyer)).length, 0);

    stub.state.createError = null;
    assert.equal((await sc.placeOrder(buyer)).status, 200);
  });

  test('[' + type + '] record persistence failure: 500, lock released, no record; retry succeeds', async function () {
    silence();
    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();

    test.mock.method(X.PaymentRecord, 'create', async function () { throw new Error('forced persistence failure'); });
    const failed = await sc.placeOrder(buyer);

    assert.equal(failed.status, 500);
    assert.equal(await lockCount(buyer), 0);

    test.mock.restoreAll();
    silence();

    assert.equal((await sc.records(buyer)).length, 0);
    assert.equal((await sc.placeOrder(buyer)).status, 200);
    assert.equal((await sc.records(buyer)).length, 1);
  });

  test('[' + type + '] an earlier order that is already PAID is applied once and no second payable order is issued', async function () {
    silence();
    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();

    const first = await sc.placeOrder(buyer);
    stub.payOrder(first.body.orderId, { status: 'captured' });

    const before = await sc.entitlement(buyer);
    const second = await sc.placeOrder(buyer);
    const after = await sc.entitlement(buyer);

    assert.equal(second.status, 409);
    assert.equal(second.body.code, 'PAYMENT_ALREADY_APPLIED');
    assert.equal(stub.state.createCalls.length, 1, 'no new gateway order');
    assert.notDeepEqual(after, before, 'the paid order was applied');

    const third = await sc.placeOrder(buyer);
    assert.deepEqual(await sc.entitlement(buyer), after, 'applying again changes nothing');
    assert.ok(third.status === 200 || third.status === 400 || third.status === 409);
  });

  // History: this test used to expect the attempted order to be invalidated and a NEW order issued. That let a
  // student pay twice while a first payment was still in flight (review finding D), so the rule is now: an order
  // that only has an attempted or authorised payment is REUSED on the same order, never replaced.
  test('[' + type + '] an earlier order with only an authorised (uncaptured) payment grants nothing and is REUSED (no second payable order)', async function () {
    silence();
    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();

    const first = await sc.placeOrder(buyer);
    stub.payOrder(first.body.orderId, { status: 'authorized' });

    const before = await sc.entitlement(buyer);
    const second = await sc.placeOrder(buyer);

    assert.equal(second.status, 200);
    assert.equal(second.body.orderId, first.body.orderId, 'the same order is handed out again');
    assert.equal(stub.state.createCalls.length, 1, 'no second gateway order is created');
    assert.deepEqual(await sc.entitlement(buyer), before, 'an uncaptured payment grants nothing');

    const records = await sc.records(buyer);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 'pending', 'the record is left untouched');
  });

  test('[' + type + '] an earlier order missing at the gateway (404) is invalidated and a new order is issued', async function () {
    silence();
    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();

    const first = await sc.placeOrder(buyer);
    stub.state.orders.delete(first.body.orderId);

    const second = await sc.placeOrder(buyer);

    assert.equal(second.status, 200);
    assert.notEqual(second.body.orderId, first.body.orderId);
    assert.equal((await sc.records(buyer))[0].gatewayResponse.razorpayStatus, 'not_found');
  });

  test('[' + type + '] a gateway ERROR while checking the earlier order is 503 and issues no new order', async function () {
    silence();
    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();

    await sc.placeOrder(buyer);
    stub.state.fetchError = Object.assign(new Error('gateway unavailable'), { statusCode: 500 });

    const second = await sc.placeOrder(buyer);

    assert.equal(second.status, 503);
    assert.equal(stub.state.createCalls.length, 1, 'no second payable order while the first cannot be checked');
    assert.equal(await lockCount(buyer), 0);

    stub.state.fetchError = null;
    assert.equal((await sc.placeOrder(buyer)).status, 200, 'works again once the gateway answers');
  });

  test('[' + type + '] a legacy pending record without a purchase key is matched by its metadata and its open order is reused unchanged', async function () {
    silence();
    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();

    const amountMajor = type === 'jobs_addon' ? 300 : (type === 'zone_addon' ? 500 : 2500);
    const legacyOrder = await stub.client.orders.create({ amount: amountMajor * 100, currency: 'INR', notes: {} });
    const metadata = type === 'pay_per_job'
      ? { jobPostingId: String(sc.shared.job._id), purchaseId: String(new ctx.mongoose.Types.ObjectId()) }
      : (type === 'zone_addon'
        ? { addonId: String(sc.shared.addon._id), zoneIds: [String(sc.shared.zone._id)] }
        : { addonId: String(sc.shared.addon._id) });

    await X.PaymentRecord.create({
      studentId: buyer.student._id,
      purchaseType: type,
      amount: amountMajor,
      currency: 'INR',
      status: 'pending',
      razorpayOrderId: legacyOrder.id,
      transactionId: legacyOrder.id,
      metadata: metadata
    });

    const res = await sc.placeOrder(buyer);

    assert.equal(res.status, 200);
    assert.equal(res.body.orderId, legacyOrder.id);
    assert.equal(res.body.reused, true);
    assert.equal(stub.state.createCalls.length, 1, 'only the fixture created a gateway order');

    const records = await sc.records(buyer);
    assert.equal(records.length, 1);
    assert.equal(records[0].metadata.purchaseKey, undefined, 'the existing record is not modified');
  });
}

test('price change: an open order for the old price is invalidated and a new order for the new price is issued (jobs add-on)', async function () {
  silence();
  const sc = await fixtures.makeScenario(ctx, PREFIX, 'jobs_addon');
  const buyer = await sc.newBuyer();

  const first = await sc.placeOrder(buyer);
  await X.Addon.updateOne({ _id: sc.shared.addon._id }, { $set: { priceINR: 450 } });

  const second = await sc.placeOrder(buyer);

  assert.equal(second.status, 200);
  assert.notEqual(second.body.orderId, first.body.orderId);
  assert.equal(second.body.amount, 45000);

  const records = await sc.records(buyer);
  assert.equal(records[0].status, 'failed');
  assert.equal(records[0].gatewayResponse.reason, 'price_changed');
});

test('requests for different zone selections of the same add-on are different purchases (zone add-on keys)', async function () {
  const sc = await fixtures.makeScenario(ctx, PREFIX, 'zone_addon');
  const k = orderLock.buildPurchaseKey;
  const student = 's1';

  assert.notEqual(
    k({ studentId: student, purchaseType: 'zone_addon', addonId: 'a', zoneIds: ['z1'] }),
    k({ studentId: student, purchaseType: 'zone_addon', addonId: 'a', zoneIds: ['z2'] })
  );
  assert.ok(sc.shared.zone);
});

// History: this test used to assert that createOrder did NOT use the order lock (it was deliberately left
// untouched during G5). The user then approved fixing the createOrder race, so the rule is now the opposite:
// createOrder must serialise order creation with the lock (behaviour is covered by
// tests/g5-subscription-order-guard.test.js) and must keep its own same-plan guard.
test('the subscription createOrder flow uses the order lock (purchase type subscription) and keeps its same-plan guard', async function () {
  const source = require('fs').readFileSync(require.resolve('../src/controllers/paymentController'), 'utf8');
  const start = source.indexOf('exports.createOrder = async');
  const end = source.indexOf('exports.verifyPayment = ');

  assert.ok(start > 0 && end > start);
  assert.ok(source.slice(start, end).indexOf('orderLock.withOrderLock') !== -1, 'createOrder must serialise order creation with the order lock');
  assert.ok(source.slice(start, end).indexOf("purchaseType: 'subscription'") !== -1, 'the lock is keyed as a subscription purchase');
  assert.ok(source.slice(start, end).indexOf('getSamePlanConflict') !== -1, 'createOrder keeps its own guard');
});
