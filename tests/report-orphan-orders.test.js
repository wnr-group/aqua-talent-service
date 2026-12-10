'use strict';

// scripts/report-orphan-orders.js is a READ-ONLY diagnostic: it lists gateway orders that have no PaymentRecord.
// These tests prove the classification, the paging, the live-key refusal, that no personal data is printed, and
// above all that it never changes anything: the only gateway call is the order list, and no record, subscription
// or order is created or changed. Real isolated QA database; SIMULATED gateway (tests/support/razorpay-stub.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const stub = require('./support/razorpay-stub');
stub.install();

const harness = require('./support/test-harness');
const fixtures = require('./support/payment-fixtures');
const reportTool = require('../scripts/report-orphan-orders');

const PREFIX = 'qaorp';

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

test.before(async function () {
  ctx = await harness.boot();
  stub.applyEnv();
  X = fixtures.loadExtraModels();
  orderLock = require('../src/services/orderLockService');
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

function quietServer() {
  test.mock.method(console, 'error', function () {});
  test.mock.method(console, 'log', function () {});
}

// The gateway client as the report sees it, recording every method it calls.
function watchedGateway() {
  const calls = [];
  const watch = function (name, target) {
    return new Proxy(target, {
      get: function (t, key) {
        const value = t[key];
        return typeof value === 'function'
          ? function () { calls.push(name + '.' + String(key)); return value.apply(t, arguments); }
          : value;
      }
    });
  };

  return { calls: calls, razorpay: { orders: watch('orders', stub.client.orders), payments: watch('payments', stub.client.payments) } };
}

const ARGS = Object.assign({}, { allowLive: false, days: 1, limit: 500, pageSize: 100, pauseMs: 0 });

async function makePlan() {
  return ctx.models.AvailableService.create({
    name: fixtures.NAME_PREFIX + 'orphan report plan ' + harness.uniqueToken(''),
    tier: 'paid',
    description: 'QA plan for the orphan order report tests',
    maxApplications: 5,
    price: 10,
    priceINR: 999,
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

// Builds a real orphan: the gateway creates the order AFTER our timeout, so no record exists for it.
async function makeLateOrphan(buyer, plan) {
  orderLock.timings.razorpayWaitMs = 100;
  stub.state.createDelayMs = 400;

  const response = await placeOrder(buyer, plan);
  assert.equal(response.status, 503, 'the timed-out request answers 503');

  await waitFor(function () { return stub.state.orders.size === 1; }, 'the late gateway order to exist');

  stub.state.createDelayMs = 0;
  Object.assign(orderLock.timings, savedTimings);

  return Array.from(stub.state.orders.keys())[0];
}

test('classification: paid, attempted, created with our notes, created without notes; known orders are excluded', function () {
  const ours = { studentId: 'x', serviceId: 'y' };
  const orders = [
    { id: 'o_paid', status: 'paid', amount: 100, currency: 'INR', notes: ours },
    { id: 'o_att', status: 'attempted', amount: 100, currency: 'INR', notes: ours },
    { id: 'o_new', status: 'created', amount: 100, currency: 'INR', notes: ours },
    { id: 'o_bare', status: 'created', amount: 100, currency: 'INR', notes: {} },
    { id: 'o_known', status: 'paid', amount: 100, currency: 'INR', notes: ours }
  ];

  const found = reportTool.findOrphans(orders, new Set(['o_known']));
  const byId = Object.fromEntries(found.map(function (o) { return [o.orderId, o]; }));

  assert.deepEqual(found.map(function (o) { return o.orderId; }).sort(), ['o_att', 'o_bare', 'o_new', 'o_paid']);
  assert.equal(byId.o_paid.class, 'paid_no_record');
  assert.equal(byId.o_paid.action, 'ACT');
  assert.equal(byId.o_att.class, 'attempted_no_record');
  assert.equal(byId.o_att.action, 'INVESTIGATE');
  assert.equal(byId.o_new.class, 'created_no_record');
  assert.equal(byId.o_new.action, 'HARMLESS');
  assert.equal(byId.o_bare.class, 'created_no_notes');
  assert.equal(byId.o_bare.hasOurNotes, false);
});

test('arguments: defaults are safe; an apply mode does not exist; bad values are refused', function () {
  const defaults = reportTool.parseArgs([]);
  assert.equal(defaults.allowLive, false);
  assert.equal(defaults.days, 7);

  assert.throws(function () { reportTool.parseArgs(['--apply']); }, /read-only/);
  assert.throws(function () { reportTool.parseArgs(['--confirm-db=x']); }, /read-only/);
  assert.throws(function () { reportTool.parseArgs(['--surprise']); }, /Unknown argument/);
  assert.throws(function () { reportTool.parseArgs(['--days=0']); }, /positive/);
  assert.throws(function () { reportTool.parseArgs(['--limit=abc']); }, /positive/);
  assert.equal(reportTool.parseArgs(['--allow-live']).allowLive, true);
});

test('a late order with no record is reported, a normal order is not, and a paid orphan raises needsAction', async function () {
  quietServer();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const orphanId = await makeLateOrphan(buyer, plan);
  const normal = await placeOrder(buyer, plan);
  assert.equal(normal.status, 201);

  const lines = [];
  const first = await reportTool.report({ razorpay: stub.client, PaymentRecord: X.PaymentRecord, dbName: 'qa', keyMode: 'test' }, ARGS, function (l) { lines.push(l); });

  assert.equal(first.scanned, 2);
  assert.deepEqual(first.orphans.map(function (o) { return o.orderId; }), [orphanId], 'only the late order has no record');
  assert.equal(first.orphans[0].class, 'created_no_record');
  assert.equal(first.needsAction, false);

  // The orphan gets paid at the gateway (nobody was ever given its id, so this is the rare case).
  stub.payOrder(orphanId, { status: 'captured' });

  const second = await reportTool.report({ razorpay: stub.client, PaymentRecord: X.PaymentRecord, dbName: 'qa', keyMode: 'test' }, ARGS, function () {});

  assert.equal(second.orphans[0].class, 'paid_no_record');
  assert.equal(second.orphans[0].action, 'ACT');
  assert.equal(second.needsAction, true);

  // Personal data is never printed: ids, statuses and amounts only.
  const printed = lines.join('\n');
  assert.ok(printed.indexOf(String(buyer.student._id)) === -1, 'the student id from the order notes is not printed');
  assert.ok(printed.indexOf('@') === -1, 'no email address is printed');
  assert.ok(printed.indexOf(orphanId) !== -1);
});

test('READ-ONLY: the only gateway call is the order list, and nothing is created, fulfilled or changed', async function () {
  quietServer();
  const plan = await makePlan();
  const buyer = await fixtures.registerStudent(ctx, PREFIX);

  const orphanId = await makeLateOrphan(buyer, plan);
  stub.payOrder(orphanId, { status: 'captured' });

  const before = {
    records: await X.PaymentRecord.countDocuments({}),
    subscriptions: await ctx.models.ActiveSubscription.countDocuments({}),
    locks: await X.OrderLock.collection.countDocuments({}),
    gatewayOrders: stub.state.orders.size,
    createCalls: stub.state.createCalls.length,
    orderStatuses: JSON.stringify(Array.from(stub.state.orders.values()).map(function (o) { return [o.id, o.status]; }))
  };

  const watched = watchedGateway();
  await reportTool.report({ razorpay: watched.razorpay, PaymentRecord: X.PaymentRecord, dbName: 'qa', keyMode: 'test' }, ARGS, function () {});

  assert.deepEqual(Array.from(new Set(watched.calls)), ['orders.all'], 'no gateway method other than the order list was called');
  assert.equal(stub.state.fetchPaymentsCalls.length, 0);
  assert.equal(stub.state.createCalls.length, before.createCalls);
  assert.equal(stub.state.orders.size, before.gatewayOrders);
  assert.equal(JSON.stringify(Array.from(stub.state.orders.values()).map(function (o) { return [o.id, o.status]; })), before.orderStatuses);
  assert.equal(await X.PaymentRecord.countDocuments({}), before.records, 'no PaymentRecord was created');
  assert.equal(await ctx.models.ActiveSubscription.countDocuments({}), before.subscriptions, 'nothing was fulfilled');
  assert.equal(await X.OrderLock.collection.countDocuments({}), before.locks);
});

test('a live Razorpay key is refused without --allow-live and accepted with it', async function () {
  await assert.rejects(
    reportTool.report({ razorpay: stub.client, PaymentRecord: X.PaymentRecord, dbName: 'qa', keyMode: 'live' }, ARGS, function () {}),
    /live Razorpay key/
  );

  assert.equal(stub.state.allCalls.length, 0, 'the gateway was not even asked');

  const result = await reportTool.report(
    { razorpay: stub.client, PaymentRecord: X.PaymentRecord, dbName: 'qa', keyMode: 'live' },
    Object.assign({}, ARGS, { allowLive: true }),
    function () {}
  );

  assert.equal(result.scanned, 0);
});

test('paging walks every page, pauses between pages, and respects the limit', async function () {
  for (let i = 0; i < 5; i += 1) {
    await stub.client.orders.create({ amount: 100 + i, currency: 'INR', notes: {} });
  }

  const pauses = [];
  const all = await reportTool.report(
    { razorpay: stub.client, PaymentRecord: X.PaymentRecord, dbName: 'qa', keyMode: 'test', sleep: async function (ms) { pauses.push(ms); } },
    Object.assign({}, ARGS, { pageSize: 2, pauseMs: 5 }),
    function () {}
  );

  assert.equal(all.scanned, 5);
  assert.deepEqual(stub.state.allCalls.map(function (c) { return c.skip; }), [0, 2, 4]);
  assert.deepEqual(pauses, [5, 5], 'it pauses between pages');

  stub.state.allCalls.length = 0;

  const limited = await reportTool.report(
    { razorpay: stub.client, PaymentRecord: X.PaymentRecord, dbName: 'qa', keyMode: 'test' },
    Object.assign({}, ARGS, { pageSize: 2, limit: 3 }),
    function () {}
  );

  assert.equal(limited.scanned, 3);
});
