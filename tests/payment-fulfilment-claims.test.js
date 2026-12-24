'use strict';

// Stale payment claims, add-on ledger replay and webhook edge cases, asserted on database state.
// Real routes and fulfilment service, isolated QA database, SIMULATED gateway.

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const stub = require('./support/razorpay-stub');
stub.install();

const harness = require('./support/test-harness');
const fixtures = require('./support/payment-fixtures');
const { STALE_PROCESSING_MS } = require('../src/services/paymentFulfilmentService');

const PREFIX = 'qapc';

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

async function paidAddon(type) {
  const sc = await fixtures.makeScenario(ctx, PREFIX, type);
  const buyer = await sc.newBuyer();
  const placed = await sc.placeOrder(buyer);
  assert.equal(placed.status, 200, JSON.stringify(placed.body));
  const payment = stub.payOrder(placed.body.orderId, { status: 'captured' });
  const verify = () => sc.verify(buyer, placed.body.orderId, payment.id, stub.signCheckout(placed.body.orderId, payment.id));
  return { sc, buyer, orderId: placed.body.orderId, payment, verify };
}

const recordFor = (orderId) => X.PaymentRecord.findOne({ razorpayOrderId: orderId }).lean();

for (const type of ['jobs_addon', 'zone_addon']) {
  test('[' + type + '] STALE CLAIM: a claim older than the stale window is taken over and fulfilled exactly once', async function () {
    silence();
    const s = await paidAddon(type);
    await X.PaymentRecord.updateOne({ razorpayOrderId: s.orderId }, {
      $set: { status: 'processing', processingStartedAt: new Date(Date.now() - STALE_PROCESSING_MS - 60 * 1000), fulfilmentAttempts: 1 }
    });

    const res = await s.verify();

    assert.equal(res.status, 200, JSON.stringify(res.body));
    const record = await recordFor(s.orderId);
    assert.equal(record.status, 'completed');
    assert.equal(record.fulfilmentAttempts, 2, 'the takeover is a second claimed attempt');
    assert.equal((await s.sc.entitlement(s.buyer)).quantity, 1);
  });

  test('[' + type + '] FRESH CLAIM: a live claim is respected (202, nothing granted, claim untouched)', async function () {
    silence();
    const s = await paidAddon(type);
    const startedAt = new Date(Date.now() - 60 * 1000);
    await X.PaymentRecord.updateOne({ razorpayOrderId: s.orderId }, { $set: { status: 'processing', processingStartedAt: startedAt, fulfilmentAttempts: 1 } });

    const res = await s.verify();

    assert.equal(res.status, 202);
    const record = await recordFor(s.orderId);
    assert.equal(record.status, 'processing');
    assert.equal(record.processingStartedAt.getTime(), startedAt.getTime());
    assert.equal((await s.sc.entitlement(s.buyer)).quantity || 0, 0);
  });

  test('[' + type + '] LEDGER REPLAY: a grant that was applied before a crash is replayed (claim taken over) without counting twice', async function () {
    silence();
    const s = await paidAddon(type);

    assert.equal((await s.verify()).status, 200);
    const before = await s.sc.entitlement(s.buyer);

    // The process died after the grant but before the record was finalised; the claim then went stale.
    await X.PaymentRecord.updateOne({ razorpayOrderId: s.orderId }, {
      $set: { status: 'processing', fulfilledAt: null, processingStartedAt: new Date(Date.now() - STALE_PROCESSING_MS - 1000) }
    });

    for (let i = 0; i < 3; i += 1) {
      assert.equal((await s.verify()).status, 200);
    }

    const after = await s.sc.entitlement(s.buyer);
    assert.equal(before.quantity, 1);
    assert.deepEqual(after, before, 'quantity, ledger entries and zone rows are unchanged by the replays');
    assert.equal((await recordFor(s.orderId)).status, 'completed');
  });
}

// ---- webhook edge cases ---------------------------------------------------------------------------------

const WEBHOOK_PATH = '/api/payments/webhooks/razorpay';

test('WEBHOOK: an unsigned, wrongly signed or body-less request is refused with 400 and changes nothing', async function () {
  silence();
  const s = await paidAddon('jobs_addon');
  const raw = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: s.payment } } });

  const missing = await request(ctx.app).post(WEBHOOK_PATH).set('Content-Type', 'application/json').send(raw);
  const wrong = await request(ctx.app).post(WEBHOOK_PATH).set('Content-Type', 'application/json')
    .set('x-razorpay-signature', stub.signWebhook(raw + ' ')).send(raw);
  const noBody = await request(ctx.app).post(WEBHOOK_PATH).set('x-razorpay-signature', stub.signWebhook('')).send();

  assert.equal(missing.status, 400);
  assert.equal(wrong.status, 400);
  assert.equal(noBody.status, 400, 'a signature over bytes we cannot see is never accepted');
  assert.equal((await recordFor(s.orderId)).status, 'pending');
});

test('WEBHOOK: an order.paid event whose payment is not captured yet is answered 503 so Razorpay redelivers, and the record stays pending', async function () {
  silence();
  const s = await paidAddon('jobs_addon');
  stub.state.payments.get(s.payment.id).status = 'authorized';
  const raw = JSON.stringify({ event: 'order.paid', payload: { order: { entity: { id: s.orderId, status: 'paid' } } } });

  const res = await request(ctx.app).post(WEBHOOK_PATH).set('Content-Type', 'application/json')
    .set('x-razorpay-signature', stub.signWebhook(raw)).send(raw);

  assert.equal(res.status, 503);
  assert.equal((await recordFor(s.orderId)).status, 'pending');

  stub.state.payments.get(s.payment.id).status = 'captured';
  const redelivery = await request(ctx.app).post(WEBHOOK_PATH).set('Content-Type', 'application/json')
    .set('x-razorpay-signature', stub.signWebhook(raw)).send(raw);

  assert.equal(redelivery.status, 200);
  assert.equal((await recordFor(s.orderId)).status, 'completed');
});

test('WEBHOOK: a held payment is acknowledged (200) and never retried by the webhook', async function () {
  silence();
  const s = await paidAddon('jobs_addon');
  await X.PaymentRecord.updateOne({ razorpayOrderId: s.orderId }, { $set: { status: 'held', fulfilmentAttempts: 10 } });
  const raw = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: s.payment } } });

  const res = await request(ctx.app).post(WEBHOOK_PATH).set('Content-Type', 'application/json')
    .set('x-razorpay-signature', stub.signWebhook(raw)).send(raw);

  assert.equal(res.status, 200);
  const record = await recordFor(s.orderId);
  assert.equal(record.status, 'held');
  assert.equal(record.fulfilmentAttempts, 10);
});

test('HELD WINS: an older held payment still blocks a new order when a newer open record exists for the same purchase', async function () {
  silence();
  const s = await paidAddon('jobs_addon');
  const older = await X.PaymentRecord.findOneAndUpdate({ razorpayOrderId: s.orderId }, { $set: { status: 'held', fulfilmentError: 'forced' } }, { returnDocument: 'after' }).lean();
  const newer = { ...older, status: 'pending', razorpayOrderId: 'order_stub_newer', transactionId: 'txn_newer', fulfilmentError: null, createdAt: new Date(Date.now() + 1000) };
  delete newer._id;
  await X.PaymentRecord.collection.insertOne(newer);
  stub.state.orders.set('order_stub_newer', { id: 'order_stub_newer', amount: older.amount * 100, currency: older.currency, status: 'created', notes: {} });
  const before = stub.state.createCalls.length;

  const res = await s.sc.placeOrder(s.buyer);

  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'PAYMENT_HELD_FOR_REVIEW');
  assert.equal(stub.state.createCalls.length, before, 'no new gateway order');
});

test('WEBHOOK: an OLD order whose payment is still not captured is acknowledged (200), not retried for ever; a recent one is retried (503)', async function () {
  silence();
  const s = await paidAddon('jobs_addon');
  stub.state.payments.get(s.payment.id).status = 'authorized';
  const raw = JSON.stringify({ event: 'order.paid', payload: { order: { entity: { id: s.orderId, status: 'paid' } } } });
  const send = () => request(ctx.app).post(WEBHOOK_PATH).set('Content-Type', 'application/json').set('x-razorpay-signature', stub.signWebhook(raw)).send(raw);

  assert.equal((await send()).status, 503, 'recent: redelivery wanted');

  await X.PaymentRecord.collection.updateOne({ razorpayOrderId: s.orderId }, { $set: { createdAt: new Date(Date.now() - 48 * 60 * 60 * 1000) } });

  assert.equal((await send()).status, 200, 'old: left to reconciliation');
  assert.equal((await recordFor(s.orderId)).status, 'pending');
});
