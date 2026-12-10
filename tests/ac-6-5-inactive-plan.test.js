'use strict';

// AC-6.5 (backend part): a plan the admin deactivated cannot be purchased. Real create-order route and
// controller, real isolated QA database, SIMULATED gateway (tests/support/razorpay-stub.js). This proves
// the server-side rule only; it is not browser evidence and not real Razorpay behaviour.

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const stub = require('./support/razorpay-stub');
stub.install();

const harness = require('./support/test-harness');
const fixtures = require('./support/payment-fixtures');

const PREFIX = 'qag65';

let ctx;
let X;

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

async function makePlan(isActive) {
  return ctx.models.AvailableService.create({
    name: fixtures.NAME_PREFIX + 'plan ' + harness.uniqueToken(''),
    tier: 'paid',
    description: 'QA plan for the inactive-plan purchase check',
    maxApplications: 5,
    price: 10,
    priceINR: 999,
    priceUSD: 12,
    isActive: isActive
  });
}

function createOrder(token, serviceId) {
  return request(ctx.app)
    .post('/api/payments/create-order')
    .set({ Authorization: 'Bearer ' + token })
    .send({ serviceId: String(serviceId), currency: 'INR' });
}

test('a deactivated plan cannot be purchased: 404, no gateway order, no payment record', async function () {
  const buyer = await fixtures.registerStudent(ctx, PREFIX);
  const plan = await makePlan(false);

  const res = await createOrder(buyer.token, plan._id);

  assert.equal(res.status, 404);
  assert.equal(stub.state.createCalls.length, 0, 'no order may be created at the gateway');
  assert.equal(await X.PaymentRecord.countDocuments({ studentId: buyer.student._id }), 0);
});

test('control: the same request for an ACTIVE plan creates an order', async function () {
  const buyer = await fixtures.registerStudent(ctx, PREFIX);
  const plan = await makePlan(true);

  const res = await createOrder(buyer.token, plan._id);

  assert.equal(res.status, 201);
  assert.equal(stub.state.createCalls.length, 1);
  assert.equal(await X.PaymentRecord.countDocuments({ studentId: buyer.student._id }), 1);
});

test('deactivating a plan after an order exists keeps the existing order record, but allows no NEW purchase', async function () {
  const buyer = await fixtures.registerStudent(ctx, PREFIX);
  const plan = await makePlan(true);

  assert.equal((await createOrder(buyer.token, plan._id)).status, 201);
  await ctx.models.AvailableService.updateOne({ _id: plan._id }, { $set: { isActive: false } });

  assert.equal(await X.PaymentRecord.countDocuments({ studentId: buyer.student._id, status: 'pending' }), 1);
  assert.equal((await createOrder(buyer.token, plan._id)).status, 404);
});
