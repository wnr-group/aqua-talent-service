'use strict';

// Start-up check for the order lock: the unique index on order_locks.key must exist, because it is what
// stops two first-time requests from both owning the lock. Fake models prove each decision without a
// database; one test runs the real model against the isolated QA database.

const test = require('node:test');
const assert = require('node:assert/strict');

const harness = require('./support/test-harness');
const orderLock = require('../src/services/orderLockService');

const ID = { name: '_id_', key: { _id: 1 } };
const KEY_UNIQUE = { name: 'key_1', key: { key: 1 }, unique: true };
const KEY_PLAIN = { name: 'key_1', key: { key: 1 } };
const TTL = { name: 'cleanupAt_1', key: { cleanupAt: 1 }, expireAfterSeconds: 0 };

function fakeModel(indexes, initError) {
  return {
    init: async function () { if (initError) { throw initError; } },
    collection: { indexes: async function () { return indexes; } }
  };
}

function captureLog() {
  const lines = [];
  test.mock.method(console, 'log', function () { lines.push(Array.prototype.slice.call(arguments).map(String).join(' ')); });
  return lines;
}

test.afterEach(function () {
  test.mock.restoreAll();
});

test('a missing key index is fatal: ORDER_LOCK_INDEX_MISSING', async function () {
  await assert.rejects(
    orderLock.ensureOrderLockIndexes({ model: fakeModel([ID, TTL]) }),
    function (error) { return error.code === 'ORDER_LOCK_INDEX_MISSING'; }
  );
});

test('a key index that is NOT unique is fatal (it would not stop a double insert)', async function () {
  await assert.rejects(
    orderLock.ensureOrderLockIndexes({ model: fakeModel([ID, KEY_PLAIN, TTL]) }),
    function (error) { return error.code === 'ORDER_LOCK_INDEX_MISSING'; }
  );
});

test('a unique key index passes; the TTL index is reported but not required', async function () {
  assert.deepEqual(await orderLock.ensureOrderLockIndexes({ model: fakeModel([ID, KEY_UNIQUE, TTL]) }), { unique: true, ttl: true });
  assert.deepEqual(await orderLock.ensureOrderLockIndexes({ model: fakeModel([ID, KEY_UNIQUE]) }), { unique: true, ttl: false });
  assert.deepEqual(
    await orderLock.ensureOrderLockIndexes({ model: fakeModel([ID, KEY_UNIQUE, { name: 'cleanupAt_1', key: { cleanupAt: 1 }, expireAfterSeconds: 60 }]) }),
    { unique: true, ttl: false },
    'a TTL index that does not expire at once is not the expected one'
  );
});

test('a compound index that merely contains key does not count', async function () {
  const compound = { name: 'key_1_x_1', key: { key: 1, x: 1 }, unique: true };

  await assert.rejects(
    orderLock.ensureOrderLockIndexes({ model: fakeModel([ID, compound]) }),
    function (error) { return error.code === 'ORDER_LOCK_INDEX_MISSING'; }
  );
});

test('a failure while building the indexes is not swallowed', async function () {
  const failure = Object.assign(new Error('not authorized to create index'), { code: 13 });

  await assert.rejects(orderLock.ensureOrderLockIndexes({ model: fakeModel([ID], failure) }), function (error) { return error === failure; });
});

test('start-up: a failed check logs error name and code only, exits 1 and does not start', async function () {
  const lines = captureLog();
  const exits = [];
  const secretMessage = 'cannot reach mongodb://user:hunter2@db.example.com/aqua';
  const failure = Object.assign(new Error(secretMessage), { name: 'MongoServerError', code: 13 });

  const started = await orderLock.verifyIndexesOrExit({
    ensure: async function () { throw failure; },
    exit: function (code) { exits.push(code); }
  });

  assert.equal(started, false);
  assert.deepEqual(exits, [1]);

  const entry = JSON.parse(lines.find(function (line) { return line.indexOf('order_lock_index_check_failed') !== -1; }));
  assert.deepEqual(Object.keys(entry).sort(), ['code', 'error', 'event']);
  assert.equal(entry.error, 'MongoServerError');
  assert.equal(entry.code, 13);
  assert.ok(lines.join('\n').indexOf('hunter2') === -1, 'no connection string or password is logged');
});

test('start-up: a passing check logs it and lets the server start', async function () {
  const lines = captureLog();
  const exits = [];

  const started = await orderLock.verifyIndexesOrExit({
    ensure: async function () { return { unique: true, ttl: true }; },
    exit: function (code) { exits.push(code); }
  });

  assert.equal(started, true);
  assert.deepEqual(exits, []);
  assert.ok(lines.some(function (line) { return line.indexOf('"event":"order_lock_indexes_verified"') !== -1; }));
});

test('start-up: a missing TTL index is logged as a warning but does not stop the server', async function () {
  const lines = captureLog();
  const exits = [];

  const started = await orderLock.verifyIndexesOrExit({
    ensure: async function () { return { unique: true, ttl: false }; },
    exit: function (code) { exits.push(code); }
  });

  assert.equal(started, true);
  assert.deepEqual(exits, []);
  assert.ok(lines.some(function (line) { return line.indexOf('order_lock_ttl_index_missing') !== -1; }));
});

test('the real model on the isolated QA database has the unique and TTL indexes', async function () {
  await harness.boot();

  try {
    const result = await orderLock.ensureOrderLockIndexes();
    assert.deepEqual(result, { unique: true, ttl: true });
  } finally {
    await harness.shutdown();
  }
});
