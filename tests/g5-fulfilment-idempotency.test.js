'use strict';

// Entitlement idempotency, verified separately from order creation: every CAPTURED payment is
// fulfilled exactly once (replay, concurrent verify, concurrent verify + webhook), and nothing
// unsuccessful ever grants anything. Real verify / webhook handlers and the real fulfilment
// service against the isolated QA database, with a simulated gateway. These prove the SERVER-SIDE
// logic; real Razorpay behaviour needs the separately authorised sandbox run.

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const stub = require('./support/razorpay-stub');
stub.install();

const harness = require('./support/test-harness');
const fixtures = require('./support/payment-fixtures');

const PREFIX = 'qag5';
const TYPE_NAMES = Object.keys(fixtures.TYPES);
const WEBHOOK_PATH = '/api/payments/webhooks/razorpay';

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

// Places an order through the real endpoint and (optionally) pays it at the simulated gateway.
async function buy(sc, buyer, paymentOptions) {
  const placed = await sc.placeOrder(buyer);
  assert.equal(placed.status, 200, 'order fixture: ' + JSON.stringify(placed.body));
  const payment = paymentOptions === null ? null : stub.payOrder(placed.body.orderId, paymentOptions || { status: 'captured' });
  return { orderId: placed.body.orderId, payment: payment };
}

function verifyPaid(sc, buyer, bought) {
  return sc.verify(buyer, bought.orderId, bought.payment.id, stub.signCheckout(bought.orderId, bought.payment.id));
}

function webhookFor(payment, eventName) {
  const raw = JSON.stringify({ event: eventName || 'payment.captured', payload: { payment: { entity: payment } } });
  return request(ctx.app)
    .post(WEBHOOK_PATH)
    .set('Content-Type', 'application/json')
    .set('x-razorpay-signature', stub.signWebhook(raw))
    .send(raw);
}

function units(entitlement) {
  // The headline grant counter for a purchase type.
  return entitlement.completedPurchases !== undefined ? entitlement.completedPurchases : entitlement.quantity;
}

// Ledger invariant: every entitlement traces to exactly one completed PaymentRecord (and for
// add-ons to exactly one ledger entry), and unsuccessful records carry no grant.
async function assertLedger(sc, buyer) {
  const records = await sc.records(buyer);
  const completed = records.filter(function (r) { return r.status === 'completed'; });
  const ent = await sc.entitlement(buyer);

  if (sc.type === 'pay_per_job') {
    assert.ok(ent.completedPurchases <= 1, 'at most one completed purchase per job');
    assert.ok(completed.length >= ent.completedPurchases);
  } else {
    assert.equal(ent.quantity, completed.length, 'quantity equals the number of completed payments');
    assert.equal(ent.ledgerEntries, completed.length, 'one ledger entry per completed payment');
  }

  records.filter(function (r) { return r.status !== 'completed'; }).forEach(function (r) {
    assert.equal(r.fulfilledAt, null, 'an unfinished record must not look fulfilled');
  });
}

for (const type of TYPE_NAMES) {
  test('[' + type + '] verify grants the entitlement exactly once and completes the record', async function () {
    silence();
    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();
    const before = await sc.entitlement(buyer);
    const bought = await buy(sc, buyer);

    const res = await verifyPaid(sc, buyer, bought);

    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.success, true);
    assert.equal(units(await sc.entitlement(buyer)), units(before) + 1);

    const records = await sc.records(buyer);
    assert.equal(records[0].status, 'completed');
    assert.ok(records[0].fulfilledAt);
    await assertLedger(sc, buyer);
  });

  test('[' + type + '] replayed verify (3 times in a row) never grants twice', async function () {
    silence();
    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();
    const before = units(await sc.entitlement(buyer));
    const bought = await buy(sc, buyer);

    for (let i = 0; i < 3; i += 1) {
      const res = await verifyPaid(sc, buyer, bought);
      assert.equal(res.status, 200, 'replay ' + i);
    }

    assert.equal(units(await sc.entitlement(buyer)), before + 1);
    await assertLedger(sc, buyer);
  });

  test('[' + type + '] six concurrent verifies grant exactly once', async function () {
    silence();
    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();
    const before = units(await sc.entitlement(buyer));
    const bought = await buy(sc, buyer);

    const results = await Promise.all([1, 2, 3, 4, 5, 6].map(function () { return verifyPaid(sc, buyer, bought); }));

    assert.ok(results.some(function (r) { return r.status === 200 && r.body.success === true; }), 'at least one caller is told it succeeded');
    results.forEach(function (r) { assert.ok(r.status === 200 || r.status === 202, 'unexpected status ' + r.status); });
    assert.equal(units(await sc.entitlement(buyer)), before + 1);
    await assertLedger(sc, buyer);

    const after = await verifyPaid(sc, buyer, bought);
    assert.equal(after.status, 200, 'once settled, every replay reports success');
  });

  test('[' + type + '] verify and webhook arriving concurrently (3 + 3) grant exactly once', async function () {
    silence();
    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();
    const before = units(await sc.entitlement(buyer));
    const bought = await buy(sc, buyer);

    const calls = [
      verifyPaid(sc, buyer, bought), webhookFor(bought.payment), verifyPaid(sc, buyer, bought),
      webhookFor(bought.payment), verifyPaid(sc, buyer, bought), webhookFor(bought.payment)
    ];
    const results = await Promise.all(calls);

    results.forEach(function (r) { assert.ok([200, 202, 503].indexOf(r.status) !== -1, 'unexpected status ' + r.status); });
    assert.equal(units(await sc.entitlement(buyer)), before + 1);
    await assertLedger(sc, buyer);

    // Anything the webhook answered with a retry status settles on redelivery, still once.
    const redelivered = await webhookFor(bought.payment);
    assert.equal(redelivered.status, 200);
    assert.equal(units(await sc.entitlement(buyer)), before + 1);
  });

  test('[' + type + '] the browser never calls verify: the webhook alone fulfils, once, and replays are harmless', async function () {
    silence();
    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();
    const before = units(await sc.entitlement(buyer));
    const bought = await buy(sc, buyer);

    for (let i = 0; i < 3; i += 1) {
      assert.equal((await webhookFor(bought.payment)).status, 200);
    }

    assert.equal(units(await sc.entitlement(buyer)), before + 1);
    await assertLedger(sc, buyer);
  });

  test('[' + type + '] UNSUCCESSFUL payments never grant: bad signature, uncaptured, failed, mismatched, foreign order, bad webhook', async function () {
    silence();
    const sc = await fixtures.makeScenario(ctx, PREFIX, type);

    // Each scenario uses its own student: a second order request from the same student would
    // (correctly) make the order guard apply an earlier PAID order, which would hide what is
    // being tested here.
    const students = [];
    async function fresh() {
      const b = await sc.newBuyer();
      students.push(b);
      return b;
    }

    const pristine = await fresh();
    const baseline = await sc.entitlement(pristine);

    // 1. invalid checkout signature (the payment itself is captured)
    const s1 = await fresh();
    const bought = await buy(sc, s1);
    const badSig = await sc.verify(s1, bought.orderId, bought.payment.id, 'f'.repeat(64));
    assert.equal(badSig.status, 400);

    // 2. valid signature but the payment is only authorised (not captured)
    const s2 = await fresh();
    const authOrder = await buy(sc, s2, { status: 'authorized' });
    const uncaptured = await verifyPaid(sc, s2, authOrder);
    assert.equal(uncaptured.status, 202);
    assert.equal(uncaptured.body.success, false);
    assert.equal(uncaptured.body.code, 'PAYMENT_PROCESSING');

    // 3. a failed payment
    const s3 = await fresh();
    const failedOrder = await buy(sc, s3, { status: 'failed' });
    assert.notEqual((await verifyPaid(sc, s3, failedOrder)).status, 200);

    // 4. captured but for the wrong amount
    const s4 = await fresh();
    const wrongAmount = await buy(sc, s4, { status: 'captured', amount: 100 });
    const mismatch = await verifyPaid(sc, s4, wrongAmount);
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.body.code, 'PAYMENT_MISMATCH');

    // 5. captured but in the wrong currency
    const s5 = await fresh();
    const wrongCurrency = await buy(sc, s5, { status: 'captured', currency: 'USD' });
    assert.equal((await verifyPaid(sc, s5, wrongCurrency)).status, 409);

    // 6. another student cannot verify this student order (valid signature, captured payment)
    const owner = await fresh();
    const outsider = await fresh();
    const ownerOrder = await buy(sc, owner);
    const foreign = await sc.verify(outsider, ownerOrder.orderId, ownerOrder.payment.id, stub.signCheckout(ownerOrder.orderId, ownerOrder.payment.id));
    assert.equal(foreign.status, 404);

    // 7. webhook with a missing or wrong signature (for a captured payment)
    const raw = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: bought.payment } } });
    const unsigned = await request(ctx.app).post(WEBHOOK_PATH).set('Content-Type', 'application/json').send(raw);
    const wrongSig = await request(ctx.app).post(WEBHOOK_PATH).set('Content-Type', 'application/json').set('x-razorpay-signature', 'a'.repeat(64)).send(raw);
    assert.equal(unsigned.status, 400);
    assert.equal(wrongSig.status, 400);

    // 8. webhook event for an authorised-only payment is not fulfilled (asks for a retry)
    const authEvent = await webhookFor(authOrder.payment);
    assert.equal(authEvent.status, 503);

    // Nothing above granted anything to any student, and no record looks fulfilled.
    for (const student of students) {
      assert.deepEqual(await sc.entitlement(student), baseline);
      const records = await sc.records(student);
      records.forEach(function (r) {
        assert.notEqual(r.status, 'completed');
        assert.equal(r.fulfilledAt, null);
      });
    }
  });

  test('[' + type + '] a cancelled checkout (order never paid) grants nothing and leaves the record open', async function () {
    silence();
    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();
    const baseline = await sc.entitlement(buyer);

    await buy(sc, buyer, null);

    assert.deepEqual(await sc.entitlement(buyer), baseline);
    const records = await sc.records(buyer);
    assert.equal(records[0].status, 'pending');
    assert.equal(records[0].fulfilledAt, null);
  });

  test('[' + type + '] a deliberate second payment is accounted exactly once per captured payment (documented behaviour)', async function () {
    silence();
    const sc = await fixtures.makeScenario(ctx, PREFIX, type);
    const buyer = await sc.newBuyer();
    const before = units(await sc.entitlement(buyer));

    const first = await buy(sc, buyer);

    // Simulate the first order having been invalidated, so a second order can legitimately exist.
    await X.PaymentRecord.updateOne({ razorpayOrderId: first.orderId }, { $set: { status: 'failed' } });
    const second = await buy(sc, buyer);
    assert.notEqual(second.orderId, first.orderId);

    assert.equal((await verifyPaid(sc, buyer, first)).status, 200);
    assert.equal((await verifyPaid(sc, buyer, second)).status, 200);

    // Replays of both change nothing.
    await verifyPaid(sc, buyer, first);
    await verifyPaid(sc, buyer, second);

    const after = await sc.entitlement(buyer);
    const records = await sc.records(buyer);
    assert.equal(records.filter(function (r) { return r.status === 'completed'; }).length, 2, 'both captured payments are completed once');

    if (type === 'pay_per_job') {
      assert.equal(after.completedPurchases, 1, 'access to one job is granted once; the second payment is flagged');
      assert.ok(records.some(function (r) { return String(r.fulfilmentError || '').indexOf('DUPLICATE_ACCESS_PAYMENT') !== -1; }), 'the duplicate-access payment is flagged for refund review');
    } else {
      assert.equal(units(after), before + 2, 'each captured payment counts exactly once');
      await assertLedger(sc, buyer);
    }
  });
}
