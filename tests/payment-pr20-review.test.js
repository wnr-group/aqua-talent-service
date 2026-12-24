'use strict';

// Regression tests for the PR #20 review findings, written BEFORE the fixes (they fail on the old code).
//   A  attempted / authorised / captured payments are never replaced by a new order (fetchPayments is
//      consulted before any invalidation), a genuinely failed payment is retried safely on the same order
//   B  a refunded / paid / failed payment never blocks an upgrade; only pending / processing does
//   D  an add-on retried after an upgrade lands on the CURRENT subscription, never on the replaced one
//   H  permanent fulfilment failures end in a terminal 'held' state instead of retrying forever
// Real routes, real controllers, real isolated QA database, SIMULATED gateway (tests/support/razorpay-stub.js):
// these prove SERVER-SIDE behaviour only, not real Razorpay behaviour.

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const stub = require('./support/razorpay-stub');
stub.install();

const harness = require('./support/test-harness');
const fixtures = require('./support/payment-fixtures');

const PREFIX = 'qapr';

let ctx;
let X;

function silence() {
  test.mock.method(console, 'error', function () {});
  test.mock.method(console, 'log', function () {});
}

test.before(async function () {
  ctx = await harness.boot();
  stub.applyEnv();
  X = fixtures.loadExtraModels();
  await X.OrderLock.init();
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

async function makePlan(label, priceINR) {
  return ctx.models.AvailableService.create({
    name: fixtures.NAME_PREFIX + label + ' ' + harness.uniqueToken(''),
    tier: 'paid',
    description: 'QA plan for the PR 20 review regressions',
    maxApplications: 5,
    price: 10,
    priceINR: priceINR || 500,
    priceUSD: 7,
    isActive: true
  });
}

const authed = (buyer) => ({ Authorization: 'Bearer ' + buyer.token });

function planOrder(buyer, plan, currency) {
  return Promise.resolve(request(ctx.app).post('/api/payments/create-order').set(authed(buyer))
    .send({ serviceId: String(plan._id), currency: currency || 'INR' }));
}

function planVerify(buyer, orderId, payment) {
  return Promise.resolve(request(ctx.app).post('/api/payments/verify').set(authed(buyer))
    .send({ razorpay_order_id: orderId, razorpay_payment_id: payment.id, razorpay_signature: stub.signCheckout(orderId, payment.id) }));
}

// Orders, pays (captured) and returns a verify function, through the real endpoints.
async function buyPlan(buyer, plan) {
  const order = await planOrder(buyer, plan);
  assert.equal(order.status, 201, 'plan order fixture: ' + JSON.stringify(order.body));
  const payment = stub.payOrder(order.body.orderId, { status: 'captured' });
  return { orderId: order.body.orderId, payment: payment, verify: () => planVerify(buyer, order.body.orderId, payment) };
}

const currentSub = async (buyer) => {
  const student = await ctx.models.Student.findById(buyer.student._id).lean();
  return ctx.models.ActiveSubscription.findById(student.currentSubscriptionId).lean();
};

const recordFor = (orderId) => X.PaymentRecord.findOne({ razorpayOrderId: orderId }).lean();

// ---- A: attempted / authorised / captured payments are never replaced ------------------------------------

test('A: a STALE (price changed) order that the gateway still lists as created but that already has an AUTHORISED payment is reused, never invalidated', async function () {
  silence();
  const plan = await makePlan('stale auth');
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const first = await planOrder(buyer, plan);
  assert.equal(first.status, 201);
  stub.payOrder(first.body.orderId, { status: 'authorized' });
  stub.setOrderStatus(first.body.orderId, 'created'); // the order status lags behind the payment
  await ctx.models.AvailableService.updateOne({ _id: plan._id }, { $set: { priceINR: 900 } });

  const second = await planOrder(buyer, plan);

  assert.equal(second.status, 200);
  assert.equal(second.body.orderId, first.body.orderId, 'the in-flight order is reused');
  assert.equal(stub.state.createCalls.length, 1, 'no replacement order');
  assert.equal((await recordFor(first.body.orderId)).status, 'pending', 'the original record is preserved for recovery');
  assert.ok(stub.state.fetchPaymentsCalls.includes(first.body.orderId), 'the order payments were consulted before any invalidation');
});

test('A: a STALE order that already has a CAPTURED payment is fulfilled, not replaced', async function () {
  silence();
  const plan = await makePlan('stale captured');
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const first = await planOrder(buyer, plan);
  stub.payOrder(first.body.orderId, { status: 'captured' });
  stub.setOrderStatus(first.body.orderId, 'created');
  await ctx.models.AvailableService.updateOne({ _id: plan._id }, { $set: { priceINR: 900 } });

  const second = await planOrder(buyer, plan);

  assert.equal(second.status, 409);
  assert.equal(second.body.code, 'PAYMENT_ALREADY_APPLIED');
  assert.equal(stub.state.createCalls.length, 1);
  assert.equal((await recordFor(first.body.orderId)).status, 'completed');
});

test('A: if the order payments cannot be checked, a stale order is NOT invalidated (503, nothing created, record untouched)', async function () {
  silence();
  const plan = await makePlan('stale unknown');
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const first = await planOrder(buyer, plan);
  await ctx.models.AvailableService.updateOne({ _id: plan._id }, { $set: { priceINR: 900 } });
  test.mock.method(stub.client.orders, 'fetchPayments', async function () { throw Object.assign(new Error('gateway down'), { statusCode: 502 }); });

  const second = await planOrder(buyer, plan);

  assert.equal(second.status, 503);
  assert.equal(stub.state.createCalls.length, 1);
  assert.equal((await recordFor(first.body.orderId)).status, 'pending');
});

test('A: a stale order with NO payments is still replaced safely (price change keeps working)', async function () {
  silence();
  const plan = await makePlan('stale clean');
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const first = await planOrder(buyer, plan);
  await ctx.models.AvailableService.updateOne({ _id: plan._id }, { $set: { priceINR: 900 } });

  const second = await planOrder(buyer, plan);

  assert.equal(second.status, 201);
  assert.notEqual(second.body.orderId, first.body.orderId);
  assert.equal((await recordFor(first.body.orderId)).status, 'failed');
  assert.equal((await recordFor(second.body.orderId)).status, 'pending');
});

test('A: payment completion racing with invalidation: a record completed by the webhook while the gateway lookup is running is NOT overwritten and no new order is issued', async function () {
  silence();
  const { fulfilPaymentRecord } = require('../src/services/paymentFulfilmentService');
  const plan = await makePlan('race complete');
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const first = await planOrder(buyer, plan);
  const payment = stub.payOrder(first.body.orderId, { status: 'captured' });
  stub.setOrderStatus(first.body.orderId, 'created');
  await ctx.models.AvailableService.updateOne({ _id: plan._id }, { $set: { priceINR: 900 } });

  const realFetch = stub.client.orders.fetch;
  test.mock.method(stub.client.orders, 'fetch', async function (orderId) {
    const snapshot = await realFetch(orderId);
    const record = await X.PaymentRecord.findOne({ razorpayOrderId: orderId });
    await fulfilPaymentRecord(record._id, { source: 'webhook', payment: payment });
    return snapshot;
  });

  const second = await planOrder(buyer, plan);

  assert.notEqual(second.status, 201, 'no new payable order');
  assert.equal(stub.state.createCalls.length, 1);
  const record = await recordFor(first.body.orderId);
  assert.equal(record.status, 'completed', 'the completed record is never overwritten');
  assert.equal(await ctx.models.ActiveSubscription.countDocuments({ paymentRecordId: record._id }), 1);
});

test('A: a genuinely FAILED payment is followed by a safe retry on the SAME order, which is then fulfilled exactly once', async function () {
  silence();
  const plan = await makePlan('failed retry');
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const first = await planOrder(buyer, plan);
  stub.payOrder(first.body.orderId, { status: 'failed' });

  const again = await planOrder(buyer, plan);
  assert.equal(again.status, 200);
  assert.equal(again.body.orderId, first.body.orderId, 'the failed attempt is retried on the same order');
  assert.equal(stub.state.createCalls.length, 1, 'no second order, so no second charge is possible');
  assert.equal((await recordFor(first.body.orderId)).status, 'pending');

  const retryPayment = stub.payOrder(first.body.orderId, { status: 'captured' });
  const verified = await planVerify(buyer, first.body.orderId, retryPayment);

  assert.equal(verified.status, 200);
  assert.equal(await ctx.models.ActiveSubscription.countDocuments({ studentId: buyer.student._id, serviceId: plan._id }), 1);
  assert.equal((await recordFor(first.body.orderId)).status, 'completed');
});

test('A: verify and webhook racing for one captured plan payment fulfil exactly once', async function () {
  silence();
  const plan = await makePlan('verify webhook');
  const buyer = await fixtures.registerStudent(ctx, PREFIX);
  const bought = await buyPlan(buyer, plan);

  const raw = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: bought.payment } } });
  const hook = () => request(ctx.app).post('/api/payments/webhooks/razorpay')
    .set('Content-Type', 'application/json').set('x-razorpay-signature', stub.signWebhook(raw)).send(raw);

  const results = await Promise.all([bought.verify(), hook(), bought.verify(), hook()]);

  results.forEach(function (r) { assert.ok([200, 202, 503].includes(r.status), 'unexpected status ' + r.status); });
  const finalVerify = await bought.verify();
  assert.equal(finalVerify.status, 200);
  assert.equal(await ctx.models.ActiveSubscription.countDocuments({ studentId: buyer.student._id, serviceId: plan._id }), 1);
  assert.equal((await recordFor(bought.orderId)).status, 'completed');
});

// ---- B: upgrade eligibility by the state of the current subscription's payment ---------------------------

for (const state of ['pending', 'processing']) {
  test('B: an upgrade is BLOCKED while the current subscription payment is ' + state + ' (nothing granted, retryable)', async function () {
    silence();
    const planA = await makePlan('upg A');
    const planB = await makePlan('upg B', 800);
    const buyer = await fixtures.registerStudent(ctx, PREFIX);

    const a = await buyPlan(buyer, planA);
    assert.equal((await a.verify()).status, 200);
    await X.PaymentRecord.updateOne({ razorpayOrderId: a.orderId }, { $set: { status: state } });
    const subA = await currentSub(buyer);

    const b = await buyPlan(buyer, planB);
    const res = await b.verify();

    assert.equal(res.status, 202);
    assert.equal(res.body.code, 'PAYMENT_PROCESSING');
    assert.equal(String((await currentSub(buyer))._id), String(subA._id), 'the student stays on the current subscription');
    assert.equal(await ctx.models.ActiveSubscription.countDocuments({ studentId: buyer.student._id, serviceId: planB._id }), 0);
    assert.equal((await recordFor(b.orderId)).status, 'pending', 'the new payment stays recoverable');
  });
}

for (const state of ['completed', 'paid', 'refunded', 'failed', 'held']) {
  test('B: an upgrade is ALLOWED when the current subscription payment is ' + state, async function () {
    silence();
    const planA = await makePlan('upg A');
    const planB = await makePlan('upg B', 800);
    const buyer = await fixtures.registerStudent(ctx, PREFIX);

    const a = await buyPlan(buyer, planA);
    assert.equal((await a.verify()).status, 200);
    await X.PaymentRecord.updateOne({ razorpayOrderId: a.orderId }, { $set: { status: state } });
    const subA = await currentSub(buyer);

    const b = await buyPlan(buyer, planB);
    const res = await b.verify();

    assert.equal(res.status, 200, JSON.stringify(res.body));
    const now = await currentSub(buyer);
    assert.equal(String(now.serviceId), String(planB._id));
    assert.equal(String(now.previousSubscriptionId), String(subA._id));
    assert.equal((await ctx.models.ActiveSubscription.findById(subA._id).lean()).status, 'exhausted');
    assert.equal((await recordFor(b.orderId)).status, 'completed');
  });
}

test('B: the same-plan rule is preserved (the same plan with applications remaining is still not an upgrade)', async function () {
  silence();
  const planA = await makePlan('same A');
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const a = await buyPlan(buyer, planA);
  assert.equal((await a.verify()).status, 200);
  await X.PaymentRecord.updateOne({ razorpayOrderId: a.orderId }, { $set: { status: 'refunded' } });

  const again = await planOrder(buyer, planA);

  assert.equal(again.status, 400);
  assert.equal(again.body.code, 'SAME_PLAN_ACTIVE');
});

test('B: two different upgrade payments verified at the same moment produce exactly one replacement of the current subscription', async function () {
  silence();
  const planA = await makePlan('conc A');
  const planB = await makePlan('conc B', 800);
  const planC = await makePlan('conc C', 900);
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const a = await buyPlan(buyer, planA);
  assert.equal((await a.verify()).status, 200);
  const subA = await currentSub(buyer);

  const b = await buyPlan(buyer, planB);
  const c = await buyPlan(buyer, planC);

  await Promise.all([b.verify(), c.verify()]);
  for (let i = 0; i < 3; i += 1) {
    await b.verify();
    await c.verify();
  }

  assert.equal(await ctx.models.ActiveSubscription.countDocuments({ previousSubscriptionId: subA._id }), 1, 'the original subscription is replaced exactly once');
  assert.equal((await recordFor(b.orderId)).status, 'completed');
  assert.equal((await recordFor(c.orderId)).status, 'completed');
  const active = await ctx.models.ActiveSubscription.find({ studentId: buyer.student._id, status: 'active' }).lean();
  assert.equal(active.length, 1, 'one active subscription remains');
  assert.equal(String(active[0]._id), String((await currentSub(buyer))._id));
});

// ---- D: add-on credits follow the CURRENT subscription ---------------------------------------------------

async function jobsAddonScenario() {
  const sc = await fixtures.makeScenario(ctx, PREFIX, 'jobs_addon');
  const buyer = await sc.newBuyer();
  const placed = await sc.placeOrder(buyer);
  assert.equal(placed.status, 200, JSON.stringify(placed.body));
  const payment = stub.payOrder(placed.body.orderId, { status: 'captured' });
  const verify = () => sc.verify(buyer, placed.body.orderId, payment.id, stub.signCheckout(placed.body.orderId, payment.id));
  return { sc, buyer, orderId: placed.body.orderId, verify };
}

const addonRows = (subscriptionId, addonId) => X.SubscriptionAddon.find({ subscriptionId, addonId }).lean();
const sumQuantity = (rows) => rows.reduce((n, r) => n + r.quantity, 0);

test('D: an add-on retried AFTER an upgrade is applied to the current subscription, not the replaced one', async function () {
  silence();
  const s = await jobsAddonScenario();
  const s1 = await currentSub(s.buyer);

  // First attempt fails after the payment was bound to S1.
  const mocked = test.mock.method(X.SubscriptionAddon, 'updateOne', async function () { throw new Error('forced grant failure'); });
  const first = await s.verify();
  assert.equal(first.status, 202);
  assert.ok(mocked.mock.callCount() >= 1);
  mocked.mock.restore();

  assert.equal(String((await recordFor(s.orderId)).metadata.grantSubscriptionId), String(s1._id), 'bound to S1 on the first attempt');

  // The student upgrades; S1 is replaced.
  const planB = await makePlan('addon upg');
  const b = await buyPlan(s.buyer, planB);
  assert.equal((await b.verify()).status, 200);
  const s2 = await currentSub(s.buyer);
  assert.notEqual(String(s2._id), String(s1._id));

  const retry = await s.verify();
  assert.equal(retry.status, 200, JSON.stringify(retry.body));

  const record = await recordFor(s.orderId);
  assert.equal(record.status, 'completed');
  assert.equal(String(record.metadata.grantSubscriptionId), String(s2._id), 'rebound to the current subscription');
  const onS2 = await addonRows(s2._id, s.sc.shared.addon._id);
  assert.equal(sumQuantity(onS2), 1);
  assert.deepEqual(onS2.flatMap((r) => (r.paymentRecordIds || []).map(String)), [String(record._id)], 'ledger entry on S2');
  assert.equal(sumQuantity(await addonRows(s1._id, s.sc.shared.addon._id)), 0, 'nothing granted to the replaced subscription');
});

test('D: a grant already counted on the old subscription before the upgrade is never granted a second time on retry', async function () {
  silence();
  const s = await jobsAddonScenario();
  const s1 = await currentSub(s.buyer);

  assert.equal((await s.verify()).status, 200);
  // The process stopped after the grant but before the record was finalised.
  await X.PaymentRecord.updateOne({ razorpayOrderId: s.orderId }, { $set: { status: 'pending', fulfilledAt: null } });

  const planB = await makePlan('addon counted');
  const b = await buyPlan(s.buyer, planB);
  assert.equal((await b.verify()).status, 200);
  const s2 = await currentSub(s.buyer);

  assert.equal((await s.verify()).status, 200);

  const addonId = s.sc.shared.addon._id;
  assert.equal(sumQuantity(await addonRows(s1._id, addonId)), 1, 'counted once on S1');
  assert.equal(sumQuantity(await addonRows(s2._id, addonId)), 0, 'not counted again on S2');
  assert.equal((await recordFor(s.orderId)).status, 'completed');
});

// ---- H: permanent failures end in a terminal held state --------------------------------------------------

test('H: a permanent failure (the add-on no longer exists) is HELD at once: terminal, attempted once, answered 202 with a clear message', async function () {
  silence();
  const s = await jobsAddonScenario();
  await X.Addon.deleteOne({ _id: s.sc.shared.addon._id });

  const first = await s.verify();
  assert.equal(first.status, 202);
  assert.equal(first.body.code, 'PAYMENT_PROCESSING');

  const held = await recordFor(s.orderId);
  assert.equal(held.status, 'held');
  assert.equal(held.fulfilmentAttempts, 1);
  assert.match(held.fulfilmentError, /Add-on not found/);

  const second = await s.verify();
  assert.equal(second.status, 202);
  assert.equal((await recordFor(s.orderId)).fulfilmentAttempts, 1, 'a held payment is not retried automatically');
});

test('H: transient failures are capped: after MAX_FULFILMENT_ATTEMPTS the record is HELD and the loop stops', async function () {
  silence();
  const { MAX_FULFILMENT_ATTEMPTS } = require('../src/services/paymentFulfilmentService');
  assert.ok(Number.isInteger(MAX_FULFILMENT_ATTEMPTS) && MAX_FULFILMENT_ATTEMPTS > 1);
  const s = await jobsAddonScenario();

  const mocked = test.mock.method(X.SubscriptionAddon, 'updateOne', async function () { throw new Error('forced transient failure'); });

  for (let i = 0; i < MAX_FULFILMENT_ATTEMPTS + 3; i += 1) {
    await s.verify();
  }

  const record = await recordFor(s.orderId);
  assert.equal(record.status, 'held');
  assert.equal(record.fulfilmentAttempts, MAX_FULFILMENT_ATTEMPTS);
  assert.equal(mocked.mock.callCount(), MAX_FULFILMENT_ATTEMPTS, 'no attempts after the hold');
});

test('H: a held payment answers a new order for the same purchase with 409 PAYMENT_HELD_FOR_REVIEW (explicit, no second charge)', async function () {
  silence();
  const s = await jobsAddonScenario();
  await X.PaymentRecord.updateOne({ razorpayOrderId: s.orderId }, { $set: { status: 'held', fulfilmentError: 'forced' } });

  const again = await s.sc.placeOrder(s.buyer);

  assert.equal(again.status, 409);
  assert.equal(again.body.code, 'PAYMENT_HELD_FOR_REVIEW');
  assert.equal(stub.state.createCalls.length, 1, 'no new gateway order');
});

test('H: a held payment is recovered by an explicit retry-held fulfilment, exactly once', async function () {
  silence();
  const { fulfilFromGateway } = require('../src/services/paymentFulfilmentService');
  const s = await jobsAddonScenario();
  await X.PaymentRecord.updateOne({ razorpayOrderId: s.orderId }, { $set: { status: 'held', fulfilmentAttempts: 10, fulfilmentError: 'forced' } });
  const record = await recordFor(s.orderId);

  const untouched = await fulfilFromGateway(record._id, { source: 'reconciliation' });
  assert.equal(untouched.status, 'held', 'without retryHeld nothing happens');
  assert.equal((await recordFor(s.orderId)).status, 'held');

  const recovered = await fulfilFromGateway(record._id, { source: 'reconciliation', retryHeld: true });
  assert.equal(recovered.status, 'fulfilled');
  assert.equal((await recordFor(s.orderId)).status, 'completed');

  const again = await fulfilFromGateway(record._id, { source: 'reconciliation', retryHeld: true });
  assert.equal(again.status, 'already_fulfilled');
  assert.equal(sumQuantity(await addonRows((await currentSub(s.buyer))._id, s.sc.shared.addon._id)), 1);
});

test('H: a same-plan payment that the subscription rules reject is HELD (not left pending forever) and grants nothing', async function () {
  silence();
  const planA = await makePlan('held same');
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const first = await buyPlan(buyer, planA);
  assert.equal((await first.verify()).status, 200);

  // A second captured payment for the same plan on a different order, applied while the plan is still active.
  const extra = await X.PaymentRecord.create({
    studentId: buyer.student._id, serviceId: planA._id, amount: 500, currency: 'INR', status: 'pending',
    purchaseType: 'subscription', razorpayOrderId: 'order_stub_extra', paymentGateway: 'razorpay', transactionId: 'txn_qa_extra'
  });
  stub.state.orders.set('order_stub_extra', { id: 'order_stub_extra', amount: 50000, currency: 'INR', status: 'created', notes: {} });
  const paid = stub.payOrder('order_stub_extra', { status: 'captured' });
  const res = await planVerify(buyer, 'order_stub_extra', paid);

  assert.equal(res.status, 202);
  assert.equal((await X.PaymentRecord.findById(extra._id).lean()).status, 'held');
  assert.equal(await ctx.models.ActiveSubscription.countDocuments({ studentId: buyer.student._id, serviceId: planA._id }), 1);
});
