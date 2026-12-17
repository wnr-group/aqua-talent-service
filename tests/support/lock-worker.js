'use strict';

// Separate-process contender for the OrderLock tests. Each worker is its own Node process with its
// own MongoDB connection (a stand-in for another backend instance). It passes the isolation guard,
// waits for a shared wall-clock start time so all workers collide at the same moment, tries to
// acquire the lock, prints one JSON line with the outcome and then exits WITHOUT releasing the
// lock. That doubles as the "process interruption" case: the owner dies and the lock must expire.
//
// argv[2] is a JSON object: { key, startAt, lifetimeMs? }

const guard = require('./isolation-guard');
const qaEnv = require('./qa-env');

async function main() {
  const options = JSON.parse(process.argv[2]);
  const uri = guard.buildQaUri();

  const verified = await guard.connectIsolated(uri);
  await verified.conn.close();

  qaEnv.applyQaEnv(uri);

  const mongoose = require('mongoose');
  await mongoose.connect(process.env.MONGODB_URI);

  const orderLock = require('../../src/services/orderLockService');

  if (options.lifetimeMs) {
    orderLock.timings.lifetimeMs = options.lifetimeMs;
  }

  const wait = options.startAt - Date.now();

  if (wait > 0) {
    await new Promise(function (resolve) { setTimeout(resolve, wait); });
  }

  const outcome = await orderLock.acquire(options.key, { purchaseType: 'worker' });

  process.stdout.write(JSON.stringify({
    pid: process.pid,
    acquired: outcome.acquired,
    fence: outcome.lock.fence,
    token: outcome.lock.ownerToken
  }) + '\n');

  // Exit immediately without releasing: the lock must be recovered by expiry alone.
  process.exit(0);
}

main().catch(function (error) {
  process.stdout.write(JSON.stringify({ pid: process.pid, error: error.message }) + '\n');
  process.exit(1);
});
