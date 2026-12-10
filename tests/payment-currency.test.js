'use strict';

// Currency validation when a payment record is created or rebuilt, plus verification of the REAL unique
// indexes the fulfilment design relies on. Real routes and controllers, real isolated QA database, SIMULATED
// gateway (tests/support/razorpay-stub.js). Proves server-side behaviour only, not real Razorpay behaviour.

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const stub = require('./support/razorpay-stub');
stub.install();

const harness = require('./support/test-harness');
const fixtures = require('./support/payment-fixtures');

const PREFIX = 'qacur';

let ctx;
let X;

test.before(async function () {
  ctx = await harness.boot();
  stub.applyEnv();
  X = fixtures.loadExtraModels();
  await X.PaymentRecord.init();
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

function silence() {
  const lines = [];
  test.mock.method(console, 'error', function () { lines.push(Array.prototype.slice.call(arguments).map(String).join(' ')); });
  test.mock.method(console, 'log', function () { lines.push(Array.prototype.slice.call(arguments).map(String).join(' ')); });
  return lines;
}

async function makePlan() {
  return ctx.models.AvailableService.create({
    name: fixtures.NAME_PREFIX + 'currency plan ' + harness.uniqueToken(''),
    tier: 'paid',
    description: 'QA plan for the currency checks',
    maxApplications: 5,
    price: 10,
    priceINR: 500,
    priceUSD: 7,
    isActive: true
  });
}

// An order that exists at the gateway (simulated) but has NO payment record, as after a lost record write.
// Its notes identify the student and the plan, so the controller can rebuild the record from it.
async function gatewayOrderWithoutRecord(buyer, plan, currency, amount) {
  const order = await stub.client.orders.create({
    amount: amount,
    currency: currency,
    notes: { studentId: String(buyer.student._id), serviceId: String(plan._id) }
  });
  const payment = stub.payOrder(order.id, { status: 'captured' });
  return { order: order, payment: payment };
}

function sendWebhook(orderId, paymentId) {
  // A real Razorpay webhook entity carries the payment's amount and currency; fulfilment compares them
  // with the record, so they are taken from the (simulated) gateway payment here.
  const payment = stub.state.payments.get(paymentId);
  const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: paymentId, order_id: orderId, status: 'captured', amount: payment.amount, currency: payment.currency } } } });

  return request(ctx.app)
    .post('/api/webhooks/razorpay')
    .set({ 'content-type': 'application/json', 'x-razorpay-signature': stub.signWebhook(body) })
    .send(body);
}

function sendVerify(buyer, orderId, paymentId) {
  return request(ctx.app)
    .post('/api/payments/verify')
    .set({ Authorization: 'Bearer ' + buyer.token })
    .send({ razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: stub.signCheckout(orderId, paymentId) });
}

const paidSubscriptions = (buyer, plan) => ctx.models.ActiveSubscription.countDocuments({ studentId: buyer.student._id, serviceId: plan._id });
const recordsFor = (buyer) => X.PaymentRecord.find({ studentId: buyer.student._id }).lean();

test('webhook for an order in an unsupported currency: acknowledged (200), NO record rebuilt, nothing granted, logged', async function () {
  const lines = silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);
  const { order, payment } = await gatewayOrderWithoutRecord(buyer, plan, 'EUR', 50000);

  const res = await sendWebhook(order.id, payment.id);

  assert.equal(res.status, 200, 'the webhook is acknowledged so Razorpay does not retry it forever');
  assert.equal((await recordsFor(buyer)).length, 0, 'no record is created for an unsupported currency');
  assert.equal(await paidSubscriptions(buyer, plan), 0, 'nothing is granted');
  assert.ok(lines.some(function (l) { return l.indexOf('payment_record_rebuild_rejected') !== -1 && l.indexOf('UNSUPPORTED_CURRENCY') !== -1 && l.indexOf(order.id) !== -1; }), 'the rejection is logged with the order id');
});

test('verify for an order in an unsupported currency: 404, nothing created, nothing granted', async function () {
  silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);
  const { order, payment } = await gatewayOrderWithoutRecord(buyer, plan, 'EUR', 50000);

  const res = await sendVerify(buyer, order.id, payment.id);

  assert.equal(res.status, 404);
  assert.equal((await recordsFor(buyer)).length, 0);
  assert.equal(await paidSubscriptions(buyer, plan), 0);
});

test('control: the same lost-record order in INR is rebuilt and fulfilled exactly once (the check does not over-reject)', async function () {
  silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);
  const { order, payment } = await gatewayOrderWithoutRecord(buyer, plan, 'INR', 50000);

  assert.equal((await sendWebhook(order.id, payment.id)).status, 200);
  assert.equal((await sendWebhook(order.id, payment.id)).status, 200, 'a replay is harmless');

  const records = await recordsFor(buyer);

  assert.equal(records.length, 1);
  assert.equal(records[0].currency, 'INR');
  assert.equal(records[0].status, 'completed');
  assert.equal(await paidSubscriptions(buyer, plan), 1, 'exactly one subscription');
});

test('a lower-case gateway currency is normalised: the rebuilt record is saved as INR', async function () {
  silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);
  const { order, payment } = await gatewayOrderWithoutRecord(buyer, plan, 'inr', 50000);

  assert.equal((await sendWebhook(order.id, payment.id)).status, 200);

  const records = await recordsFor(buyer);

  assert.equal(records.length, 1);
  assert.equal(records[0].currency, 'INR');
});

test('a normal USD plan purchase records USD and a normal INR purchase records INR (no change for valid orders)', async function () {
  silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  for (const currency of ['INR', 'USD']) {
    const res = await request(ctx.app)
      .post('/api/payments/create-order')
      .set({ Authorization: 'Bearer ' + buyer.token })
      .send({ serviceId: String(plan._id), currency: currency });

    assert.equal(res.status, 201, currency + ' order is created');
  }

  const records = await recordsFor(buyer);
  const currencies = records.map(function (r) { return r.currency; }).sort();

  assert.deepEqual(currencies, ['INR', 'USD']);

  // One payable order per plan (review finding C): switching currency invalidates the earlier open order.
  const open = records.filter(function (r) { return r.status === 'pending'; });

  assert.equal(open.length, 1, 'only one payable order may exist for the plan');
  assert.equal(open[0].currency, 'USD');
  assert.equal(records.find(function (r) { return r.currency === 'INR'; }).gatewayResponse.reason, 'currency_changed');
});

test('a gateway order whose currency differs from the requested one is refused: 500, NO record is saved, and the orphan order id is LOGGED', async function () {
  const lines = silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  test.mock.method(stub.client.orders, 'create', async function (params) {
    return { id: 'order_stub_mismatch', entity: 'order', amount: params.amount, currency: 'USD', status: 'created', notes: params.notes || {} };
  });

  const res = await request(ctx.app)
    .post('/api/payments/create-order')
    .set({ Authorization: 'Bearer ' + buyer.token })
    .send({ serviceId: String(plan._id), currency: 'INR' });

  assert.equal(res.status, 500);
  assert.equal(res.body.error, 'Failed to create payment order');
  assert.equal((await recordsFor(buyer)).length, 0, 'a record whose currency disagrees with its gateway order must not be saved');
  assert.ok(
    lines.some(function (l) { return l.indexOf('payment_record_write_failed') !== -1 && l.indexOf('order_stub_mismatch') !== -1 && l.indexOf('CURRENCY_MISMATCH') !== -1; }),
    'the orphan gateway order id is logged with the currency reason, so it can be traced'
  );
});

// ---- real index creation (decision: verify actual unique index creation) ------------------------------------

function indexNamed(indexes, key) {
  return indexes.find(function (ix) { return JSON.stringify(ix.key) === JSON.stringify(key); });
}

test('REAL INDEXES in the isolated database: the unique indexes the fulfilment design depends on exist and are enforced', async function () {
  await ctx.models.ActiveSubscription.init();
  await X.SubscriptionAddon.init();

  const payment = await X.PaymentRecord.collection.indexes();
  const subs = await ctx.models.ActiveSubscription.collection.indexes();

  const orderIdx = indexNamed(payment, { razorpayOrderId: 1 });
  const txIdx = indexNamed(payment, { transactionId: 1 });
  const subIdx = indexNamed(subs, { paymentRecordId: 1 });

  assert.ok(orderIdx && orderIdx.unique === true, 'payment_records.razorpayOrderId is unique');
  assert.ok(orderIdx.sparse === true, 'and sparse, so records without an order id never collide');
  assert.ok(txIdx && txIdx.unique === true, 'payment_records.transactionId is unique');
  assert.ok(subIdx && subIdx.unique === true, 'activesubscriptions.paymentRecordId is unique');
  assert.ok(subIdx.partialFilterExpression && subIdx.partialFilterExpression.paymentRecordId, 'and partial, so free/admin subscriptions (no payment record) never collide');
  assert.ok(indexNamed(payment, { status: 1, createdAt: 1 }), 'payment_records {status, createdAt} index exists for the reconciler');
});

test('REAL INDEXES are enforced: a duplicate gateway order id and a second subscription for one payment record are refused', async function () {
  silence();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);
  const base = { studentId: buyer.student._id, serviceId: plan._id, amount: 1, currency: 'INR', status: 'pending', paymentGateway: 'razorpay', purchaseType: 'subscription' };

  await X.PaymentRecord.create(Object.assign({}, base, { razorpayOrderId: 'order_dup_1', transactionId: 'order_dup_1' }));

  await assert.rejects(
    X.PaymentRecord.create(Object.assign({}, base, { razorpayOrderId: 'order_dup_1', transactionId: 'order_dup_1b' })),
    function (error) { return error.code === 11000; },
    'the same gateway order id cannot be recorded twice'
  );

  const record = await X.PaymentRecord.create(Object.assign({}, base, { razorpayOrderId: 'order_dup_2', transactionId: 'order_dup_2' }));
  const sub = { studentId: buyer.student._id, serviceId: plan._id, status: 'active', paymentRecordId: record._id, startDate: new Date() };

  await ctx.models.ActiveSubscription.collection.insertOne(Object.assign({}, sub));
  await assert.rejects(
    ctx.models.ActiveSubscription.collection.insertOne(Object.assign({}, sub)),
    function (error) { return error.code === 11000; },
    'a payment record can back only one subscription'
  );

  // The partial index must NOT block ordinary subscriptions that have no payment record.
  await ctx.models.ActiveSubscription.collection.insertOne({ studentId: buyer.student._id, serviceId: plan._id, status: 'expired', paymentRecordId: null, startDate: new Date() });
  await ctx.models.ActiveSubscription.collection.insertOne({ studentId: buyer.student._id, serviceId: plan._id, status: 'expired', paymentRecordId: null, startDate: new Date() });
});
