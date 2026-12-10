'use strict';

// T4: orderLockService against the real isolated QA database. Deterministic: stalls are injected
// by awaiting explicit gates or very short lifetimes, never by hoping for a race.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { execFile } = require('child_process');

const harness = require('./support/test-harness');

const KEY_PREFIX = 'qaol:';
const WORKER = path.join(__dirname, 'support', 'lock-worker.js');

let ctx;
let orderLock;
let OrderLock;
const savedTimings = {};

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function freshKey(label) {
  return KEY_PREFIX + label + ':' + harness.uniqueToken('');
}

async function purgeLocks() {
  await OrderLock.collection.deleteMany({ key: new RegExp('^' + KEY_PREFIX) });
}

test.before(async function () {
  ctx = await harness.boot();
  OrderLock = require('../src/models/OrderLock');
  orderLock = require('../src/services/orderLockService');
  await OrderLock.init();
  Object.assign(savedTimings, orderLock.timings);
});

test.after(async function () {
  await purgeLocks();
  await harness.shutdown();
});

test.afterEach(async function () {
  test.mock.restoreAll();
  Object.assign(orderLock.timings, savedTimings);
  await purgeLocks();
});

function runWorker(options) {
  return new Promise(function (resolve) {
    execFile(process.execPath, [WORKER, JSON.stringify(options)], { timeout: 60000 }, function (error, stdout) {
      const line = String(stdout || '').trim().split('\n').pop();

      try {
        resolve(JSON.parse(line));
      } catch (parseError) {
        resolve({ error: 'unparseable worker output: ' + line + ' ' + (error ? error.message : '') });
      }
    });
  });
}

test('purchase keys: equivalent requests give the same key, different purchases differ', function () {
  const k = orderLock.buildPurchaseKey;
  const base = { studentId: 's1', purchaseType: 'zone_addon', addonId: 'a1', zoneIds: ['z2', 'z1'] };

  assert.equal(k(base), k({ studentId: 's1', purchaseType: 'zone_addon', addonId: 'a1', zoneIds: ['z1', 'z2', 'z1'] }));
  assert.equal(k({ studentId: { toString: function () { return 's1'; } }, purchaseType: 'zone_addon', addonId: 'a1', zoneIds: ['z1', 'z2'] }), k(base));
  assert.notEqual(k(base), k({ studentId: 's2', purchaseType: 'zone_addon', addonId: 'a1', zoneIds: ['z1', 'z2'] }));
  assert.notEqual(k(base), k({ studentId: 's1', purchaseType: 'zone_addon', addonId: 'a2', zoneIds: ['z1', 'z2'] }));
  assert.notEqual(k(base), k({ studentId: 's1', purchaseType: 'zone_addon', addonId: 'a1', zoneIds: ['z1'] }));
  assert.notEqual(k({ studentId: 's1', purchaseType: 'jobs_addon', addonId: 'a1' }), k({ studentId: 's1', purchaseType: 'zone_addon', addonId: 'a1' }));
  assert.equal(k({ studentId: 's1', purchaseType: 'pay_per_job', jobPostingId: 'j1' }), 's1:pay_per_job:j1');
});

test('indexes: unique key and TTL cleanup index are declared on order_locks', async function () {
  const indexes = await OrderLock.collection.indexes();
  assert.ok(indexes.some(function (ix) { return ix.unique === true && ix.key.key === 1; }), 'unique(key)');
  assert.ok(indexes.some(function (ix) { return ix.key.cleanupAt === 1 && ix.expireAfterSeconds === 0; }), 'TTL on cleanupAt');
});

test('concurrent acquisition in one process: 24 simultaneous acquirers, exactly one owner', async function () {
  const key = freshKey('same-process');
  const attempts = [];

  for (let i = 0; i < 24; i += 1) {
    attempts.push(orderLock.acquire(key, { purchaseType: 'test' }));
  }

  const outcomes = await Promise.all(attempts);
  const owners = outcomes.filter(function (o) { return o.acquired; });
  const stored = await OrderLock.collection.findOne({ key: key });

  assert.equal(owners.length, 1);
  assert.equal(stored.ownerToken, owners[0].lock.ownerToken);
  assert.equal(stored.fence, 1);
});

test('separate-process contention: 6 worker processes acquire the same key at the same instant, exactly one owner (3 rounds)', async function () {
  for (let round = 0; round < 3; round += 1) {
    const key = freshKey('multi-process-' + round);
    const startAt = Date.now() + 3500;
    const workers = [];

    for (let i = 0; i < 6; i += 1) {
      workers.push(runWorker({ key: key, startAt: startAt }));
    }

    const results = await Promise.all(workers);
    const failures = results.filter(function (r) { return r.error; });
    assert.equal(failures.length, 0, 'workers must run: ' + JSON.stringify(failures));

    const owners = results.filter(function (r) { return r.acquired; });
    const pids = new Set(results.map(function (r) { return r.pid; }));
    const stored = await OrderLock.collection.findOne({ key: key });

    assert.equal(pids.size, 6, 'six distinct processes');
    assert.equal(owners.length, 1, 'round ' + round + ': exactly one owner across processes, got ' + owners.length);
    assert.equal(stored.ownerToken, owners[0].token);
    assert.equal(stored.fence, 1);
  }
});

test('duplicate-key retry path: a lost insert race is retried against the winner and reported as not acquired', async function () {
  const key = freshKey('dup-retry');
  const winner = await orderLock.acquire(key, { purchaseType: 'test' });
  assert.equal(winner.acquired, true);

  const original = OrderLock.collection.findOneAndUpdate.bind(OrderLock.collection);
  let calls = 0;

  test.mock.method(OrderLock.collection, 'findOneAndUpdate', async function () {
    calls += 1;

    if (calls === 1) {
      const error = new Error('E11000 duplicate key');
      error.code = 11000;
      throw error;
    }

    return original.apply(null, arguments);
  });

  const loser = await orderLock.acquire(key, { purchaseType: 'test' });

  assert.equal(calls, 2, 'one duplicate-key failure, then one successful retry');
  assert.equal(loser.acquired, false, 'retrying against the winner must not take the lock');
  assert.equal((await OrderLock.collection.findOne({ key: key })).ownerToken, winner.lock.ownerToken);
});

test('duplicate-key retry path: repeated conflicts never report success', async function () {
  const key = freshKey('dup-always');
  let calls = 0;

  test.mock.method(OrderLock.collection, 'findOneAndUpdate', async function () {
    calls += 1;
    const error = new Error('E11000 duplicate key');
    error.code = 11000;
    throw error;
  });

  await assert.rejects(function () { return orderLock.acquire(key, {}); }, /did not settle/);
  assert.equal(calls, 3);
  assert.equal(await OrderLock.collection.countDocuments({ key: key }), 0);
});

test('a held lock is not modified by a failed acquisition (token, fence and expiry unchanged)', async function () {
  const key = freshKey('held');
  const first = await orderLock.acquire(key, { purchaseType: 'test' });
  const second = await orderLock.acquire(key, { purchaseType: 'test' });
  const stored = await OrderLock.collection.findOne({ key: key });

  assert.equal(first.acquired, true);
  assert.equal(second.acquired, false);
  assert.equal(stored.ownerToken, first.lock.ownerToken);
  assert.equal(stored.fence, 1);
  assert.equal(String(stored.expiresAt), String(first.lock.expiresAt));
});

test('server-side expiry: expiresAt - acquiredAt equals the lifetime exactly (database clock)', async function () {
  orderLock.timings.lifetimeMs = 45000;
  const key = freshKey('clock');
  await orderLock.acquire(key, { purchaseType: 'test' });
  const stored = await OrderLock.collection.findOne({ key: key });

  assert.equal(new Date(stored.expiresAt).getTime() - new Date(stored.acquiredAt).getTime(), 45000);
});

test('expiry and takeover: after server-time expiry another request takes the lock with fence + 1', async function () {
  orderLock.timings.lifetimeMs = 700;
  const key = freshKey('takeover');
  const a = await orderLock.acquire(key, { purchaseType: 'test' });
  const early = await orderLock.acquire(key, { purchaseType: 'test' });

  await sleep(1000);

  const b = await orderLock.acquire(key, { purchaseType: 'test' });

  assert.equal(a.acquired, true);
  assert.equal(early.acquired, false, 'cannot take it before expiry');
  assert.equal(b.acquired, true, 'can take it after expiry');
  assert.equal(b.lock.fence, a.lock.fence + 1);
  assert.notEqual(b.lock.ownerToken, a.lock.ownerToken);
});

test('fencing: a stale owner fails the commit check, cannot release the new lock, and the new owner is unaffected', async function () {
  orderLock.timings.lifetimeMs = 700;
  const key = freshKey('fence');
  const a = await orderLock.acquire(key, { purchaseType: 'test' });

  await sleep(1000);

  const b = await orderLock.acquire(key, { purchaseType: 'test' });
  orderLock.timings.lifetimeMs = 60000;

  assert.equal(await orderLock.verifyStillOwner(a.lock, 0), false, 'stale owner must fail the commit check');
  assert.equal(await orderLock.release(a.lock), 0, 'stale owner release deletes nothing');

  const stored = await OrderLock.collection.findOne({ key: key });
  assert.equal(stored.ownerToken, b.lock.ownerToken);
  assert.equal(stored.fence, b.lock.fence);
});

test('owner-only release: the owner releases once, a second release is a no-op, a foreign token cannot release', async function () {
  const key = freshKey('release');
  const a = await orderLock.acquire(key, { purchaseType: 'test' });

  assert.equal(await orderLock.release({ key: key, ownerToken: 'someone-else', fence: a.lock.fence }), 0);
  assert.equal(await OrderLock.collection.countDocuments({ key: key }), 1);
  assert.equal(await orderLock.release(a.lock), 1);
  assert.equal(await orderLock.release(a.lock), 0);

  const again = await orderLock.acquire(key, { purchaseType: 'test' });
  assert.equal(again.acquired, true, 'a released key can be acquired again');
});

test('commit margin: passes while at least the margin is left, fails once less is left', async function () {
  orderLock.timings.lifetimeMs = 3000;
  const key = freshKey('margin');
  const a = await orderLock.acquire(key, { purchaseType: 'test' });

  assert.equal(await orderLock.verifyStillOwner(a.lock, 2000), true);
  await sleep(1300);
  assert.equal(await orderLock.verifyStillOwner(a.lock, 2000), false);
  assert.equal(await orderLock.verifyStillOwner(a.lock, 0), true, 'still the owner, just inside the margin');
});

test('withOrderLock: a busy lock returns { acquired: false } without running the work', async function () {
  const key = freshKey('busy');
  const holder = await orderLock.acquire(key, { purchaseType: 'test' });
  let ran = false;

  test.mock.method(console, 'log', function () {});
  const outcome = await orderLock.withOrderLock(key, { purchaseType: 'test' }, async function () { ran = true; });

  assert.deepEqual(outcome, { acquired: false });
  assert.equal(ran, false);
  assert.equal((await OrderLock.collection.findOne({ key: key })).ownerToken, holder.lock.ownerToken);
});

test('withOrderLock: the lock is released after success and after the work throws (error propagates)', async function () {
  const key = freshKey('finally');

  const ok = await orderLock.withOrderLock(key, { purchaseType: 'test' }, async function (lock) { return 'done:' + lock.fence; });
  assert.deepEqual(ok, { acquired: true, result: 'done:1' });
  assert.equal(await OrderLock.collection.countDocuments({ key: key }), 0, 'released after success');

  await assert.rejects(
    function () { return orderLock.withOrderLock(key, { purchaseType: 'test' }, async function () { throw new Error('work failed'); }); },
    /work failed/
  );
  assert.equal(await OrderLock.collection.countDocuments({ key: key }), 0, 'released after failure');

  const retry = await orderLock.withOrderLock(key, { purchaseType: 'test' }, async function () { return 'retry ok'; });
  assert.equal(retry.acquired, true, 'retry after a failed attempt succeeds');
});

test('withOrderLock: a release failure is logged and does not break the caller; the lock then expires', async function () {
  orderLock.timings.lifetimeMs = 600;
  const key = freshKey('release-fails');
  const logs = [];

  test.mock.method(console, 'log', function () { logs.push(Array.prototype.slice.call(arguments).join(' ')); });
  test.mock.method(OrderLock.collection, 'deleteOne', async function () { throw new Error('forced release failure'); });

  const outcome = await orderLock.withOrderLock(key, { purchaseType: 'test' }, async function () { return 'ok'; });

  assert.deepEqual(outcome, { acquired: true, result: 'ok' });
  assert.ok(logs.some(function (l) { return l.indexOf('order_lock_release_failed') !== -1; }));

  test.mock.restoreAll();
  await sleep(900);

  const afterExpiry = await orderLock.acquire(key, { purchaseType: 'test' });
  assert.equal(afterExpiry.acquired, true, 'an unreleased lock is recovered by expiry');
});

test('process interruption: an owner process that dies without releasing blocks others until expiry, then is taken over', async function () {
  const key = freshKey('crash');
  const dead = await runWorker({ key: key, startAt: Date.now() + 500, lifetimeMs: 2500 });

  assert.equal(dead.error, undefined);
  assert.equal(dead.acquired, true, 'the worker owned the lock when it died');

  orderLock.timings.lifetimeMs = 60000;
  const blocked = await orderLock.acquire(key, { purchaseType: 'test' });
  assert.equal(blocked.acquired, false, 'retry is blocked while the dead owner lock is still valid');

  await sleep(2600);

  const recovered = await orderLock.acquire(key, { purchaseType: 'test' });
  assert.equal(recovered.acquired, true, 'recovered after expiry');
  assert.equal(recovered.lock.fence, dead.fence + 1);
});

test('timeout: a slow call stops being awaited with ORDER_CALL_TIMEOUT; a late result or failure causes no unhandled rejection', async function () {
  const unhandled = [];
  const listener = function (reason) { unhandled.push(reason); };
  process.on('unhandledRejection', listener);

  try {
    const fast = await orderLock.withTimeout(Promise.resolve('fast'), 200, 'fast call');
    assert.equal(fast, 'fast');

    const lateFailure = new Promise(function (resolve, reject) { setTimeout(function () { reject(new Error('late failure')); }, 250); });

    await assert.rejects(
      function () { return orderLock.withTimeout(lateFailure, 80, 'slow call'); },
      function (error) { return error.code === 'ORDER_CALL_TIMEOUT'; }
    );

    await sleep(400);
    assert.deepEqual(unhandled, []);
  } finally {
    process.removeListener('unhandledRejection', listener);
  }
});
