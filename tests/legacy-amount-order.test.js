'use strict';

// CHARACTERISATION of the legacy "no serviceId" order path (POST /api/payments/create-order with only an
// `amount`). This test records what the system does TODAY; it does not endorse it and it changes nothing.
// It exists so that removing or restricting the path later (see docs/assessments/legacy-amount-order.md) has
// a safety net. Real route and controller, real isolated QA database, SIMULATED gateway.

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const stub = require('./support/razorpay-stub');
stub.install();

const harness = require('./support/test-harness');
const fixtures = require('./support/payment-fixtures');

const PREFIX = 'qaleg';

let ctx;
let X;
let savedLegacyFlag;

test.before(async function () {
  savedLegacyFlag = process.env.ENABLE_LEGACY_AMOUNT_ORDERS;
  delete process.env.ENABLE_LEGACY_AMOUNT_ORDERS;
  ctx = await harness.boot();
  stub.applyEnv();
  X = fixtures.loadExtraModels();
});

test.after(async function () {
  if (savedLegacyFlag === undefined) {
    delete process.env.ENABLE_LEGACY_AMOUNT_ORDERS;
  } else {
    process.env.ENABLE_LEGACY_AMOUNT_ORDERS = savedLegacyFlag;
  }
  await fixtures.purgeAll(ctx, PREFIX);
  await harness.shutdown();
});

test.beforeEach(function () {
  delete process.env.ENABLE_LEGACY_AMOUNT_ORDERS;
  stub.reset();
});

test.afterEach(async function () {
  delete process.env.ENABLE_LEGACY_AMOUNT_ORDERS;
  test.mock.restoreAll();
  await fixtures.purgeAll(ctx, PREFIX);
});

function silence() {
  const lines = [];
  test.mock.method(console, 'error', function () { lines.push(Array.prototype.slice.call(arguments).map(String).join(' ')); });
  test.mock.method(console, 'warn', function () { lines.push(Array.prototype.slice.call(arguments).map(String).join(' ')); });
  test.mock.method(console, 'log', function () { lines.push(Array.prototype.slice.call(arguments).map(String).join(' ')); });
  return lines;
}

test('DEFAULT-OFF: amount-only create-order without serviceId is rejected (400) and creates no gateway order', async function () {
  silence();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const res = await request(ctx.app)
    .post('/api/payments/create-order')
    .set({ Authorization: 'Bearer ' + buyer.token })
    .send({ amount: 123456 });

  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'LEGACY_AMOUNT_ORDER_DISABLED');
  assert.equal(stub.state.createCalls.length, 0);
  assert.equal(await X.PaymentRecord.countDocuments({ studentId: buyer.student._id }), 0);
  assert.equal(await X.OrderLock.collection.countDocuments({ studentId: buyer.student._id }), 0);
});

test('OPT-IN: when ENABLE_LEGACY_AMOUNT_ORDERS=true, backward compatibility is preserved with Deprecation/Sunset headers and structured log', async function () {
  const lines = silence();
  process.env.ENABLE_LEGACY_AMOUNT_ORDERS = 'true';
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const res = await request(ctx.app)
    .post('/api/payments/create-order')
    .set({ Authorization: 'Bearer ' + buyer.token })
    .send({ amount: 123456 });

  assert.equal(res.status, 201);
  assert.equal(res.body.success, true);
  assert.equal(res.body.order.amount, 123456);
  assert.equal(res.body.order.currency, 'INR');
  assert.equal(res.headers.deprecation, 'true');
  assert.ok(res.headers.sunset, 'Sunset header is present');
  assert.equal(stub.state.createCalls.length, 1);
  assert.ok(lines.some(function (l) { return l.indexOf('legacy_amount_order_used') !== -1 && l.indexOf(res.body.order.id) !== -1; }));
});

test('INPUT CHECK: invalid amounts are still refused (400) even when ENABLE_LEGACY_AMOUNT_ORDERS=true', async function () {
  silence();
  process.env.ENABLE_LEGACY_AMOUNT_ORDERS = 'true';
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  for (const amount of [0, -5, 1.5, 'abc']) {
    const res = await request(ctx.app).post('/api/payments/create-order').set({ Authorization: 'Bearer ' + buyer.token }).send({ amount: amount });
    assert.equal(res.status, 400, 'amount ' + JSON.stringify(amount) + ' is refused');
  }

  assert.equal(stub.state.createCalls.length, 0);
});

test('AUTH: without a token the path is refused (401); it is a student-only route', async function () {
  silence();

  assert.equal((await request(ctx.app).post('/api/payments/create-order').send({ amount: 500 })).status, 401);
  assert.equal(stub.state.createCalls.length, 0);
});
