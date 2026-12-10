'use strict';

// T4.0 spike (AT2-QA-001): can the approved OrderLock mechanism be built on MongoDB?
//
// Mechanism under test: a single-document pipeline update with upsert, keyed by a unique index,
// where every timestamp comes from the MongoDB server clock ($$NOW), takeover happens only when
// the stored expiry has passed, each takeover increments a fence counter, and release / commit
// checks require the matching owner token AND fence.
//
// Runs only against the isolated QA database (guard first) in a throwaway collection that is
// dropped at the end. Exit code 0 means every check passed.

const crypto = require('crypto');
const mongoose = require('mongoose');

const guard = require('../support/isolation-guard');

const COLLECTION = '__spike_order_lock';
const results = [];

function record(name, pass, detail) {
  results.push({ name: name, pass: pass });
  console.log((pass ? 'PASS  ' : 'FAIL  ') + name + (detail ? '  ::  ' + detail : ''));
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function unwrap(result) {
  // Driver versions differ: a bare document or { value }.
  if (result && Object.prototype.hasOwnProperty.call(result, 'value') && Object.prototype.hasOwnProperty.call(result, 'ok')) {
    return result.value;
  }

  return result;
}

const stats = { duplicateKeyRetries: 0 };

// Atomic acquire. The caller owns the lock only if the stored ownerToken is its own afterwards.
async function acquire(col, key, token, lifetimeMs) {
  const isFree = {
    $or: [
      { $eq: [{ $ifNull: ['$ownerToken', null] }, null] },
      { $lte: ['$expiresAt', '$$NOW'] }
    ]
  };

  const pipeline = [{
    $set: {
      ownerToken: { $cond: [isFree, token, '$ownerToken'] },
      fence: { $cond: [isFree, { $add: [{ $ifNull: ['$fence', 0] }, 1] }, '$fence'] },
      acquiredAt: { $cond: [isFree, '$$NOW', '$acquiredAt'] },
      expiresAt: { $cond: [isFree, { $add: ['$$NOW', lifetimeMs] }, '$expiresAt'] }
    }
  }];

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const doc = unwrap(await col.findOneAndUpdate({ key: key }, pipeline, { upsert: true, returnDocument: 'after' }));
      return { owned: doc.ownerToken === token, doc: doc };
    } catch (error) {
      if (error && error.code === 11000) {
        // Two upserts raced to insert the same key: the loser retries against the winner's doc.
        stats.duplicateKeyRetries += 1;
        continue;
      }

      throw error;
    }
  }

  throw new Error('acquire did not settle after retries');
}

// Owner-only release: matches token AND fence, so a stale owner can never delete a newer lock.
async function release(col, key, token, fence) {
  const res = await col.deleteOne({ key: key, ownerToken: token, fence: fence });
  return res.deletedCount;
}

// Commit check: still the owner (token and fence) AND at least marginMs of lifetime left.
async function commitCheck(col, key, token, fence, marginMs) {
  const res = await col.findOneAndUpdate(
    { key: key, ownerToken: token, fence: fence, $expr: { $gt: ['$expiresAt', { $add: ['$$NOW', marginMs] }] } },
    { $set: { state: 'committing' } },
    { returnDocument: 'after' }
  );

  return unwrap(res) !== null;
}

async function main() {
  const uri = guard.buildQaUri();
  const verified = await guard.connectIsolated(uri);
  const admin = verified.conn.db.admin();
  const build = await admin.command({ buildInfo: 1 });

  console.log('[spike] target ' + verified.conn.host + ':' + verified.conn.port + '/' + verified.conn.name + '  server ' + build.version);

  const setupCol = verified.conn.db.collection(COLLECTION);
  const extra = [];

  try {
    await setupCol.drop().catch(function () {});
    await setupCol.createIndex({ key: 1 }, { unique: true });
    await setupCol.createIndex({ cleanupAt: 1 }, { expireAfterSeconds: 0 });

    // A. Server version supports pipeline updates and $$NOW (4.2+).
    const v = build.versionArray;
    record('A. server version >= 4.2 (pipeline updates, $$NOW)', v[0] > 4 || (v[0] === 4 && v[1] >= 2), build.version);

    // B. Indexes: unique key and TTL cleanup index exist as declared.
    const indexes = await setupCol.indexes();
    const uniqueKey = indexes.some(function (ix) { return ix.unique === true && ix.key && ix.key.key === 1; });
    const ttl = indexes.some(function (ix) { return ix.key && ix.key.cleanupAt === 1 && ix.expireAfterSeconds === 0; });
    record('B. unique(key) and TTL(cleanupAt) indexes created', uniqueKey && ttl);

    // C. Atomicity under contention across SEPARATE connections (multi-instance stand-in).
    for (let i = 0; i < 8; i += 1) {
      extra.push(await mongoose.createConnection(uri, { maxPoolSize: 4 }).asPromise());
    }

    const cols = extra.map(function (c) { return c.db.collection(COLLECTION); });
    const KEYS = 40;
    const CONTENDERS = 16;
    let keysWithExactlyOneOwner = 0;
    let multiOwner = 0;
    let noOwner = 0;

    for (let k = 0; k < KEYS; k += 1) {
      const key = 'contend-' + k + '-' + crypto.randomBytes(3).toString('hex');
      const tokens = [];
      const attempts = [];

      for (let c = 0; c < CONTENDERS; c += 1) {
        const token = crypto.randomUUID();
        tokens.push(token);
        attempts.push(acquire(cols[c % cols.length], key, token, 60000));
      }

      const outcomes = await Promise.all(attempts);
      const owners = outcomes.filter(function (o) { return o.owned; }).length;
      const stored = await setupCol.findOne({ key: key });
      const storedOwnerIsOneOfThem = tokens.indexOf(stored.ownerToken) !== -1;

      if (owners === 1 && storedOwnerIsOneOfThem && stored.fence === 1) {
        keysWithExactlyOneOwner += 1;
      } else if (owners > 1) {
        multiOwner += 1;
      } else if (owners === 0) {
        noOwner += 1;
      }
    }

    record('C. ' + KEYS + ' contested keys x ' + CONTENDERS + ' simultaneous acquirers over 8 connections: exactly one owner each',
      keysWithExactlyOneOwner === KEYS,
      'ok=' + keysWithExactlyOneOwner + ' multiOwner=' + multiOwner + ' noOwner=' + noOwner + ' duplicateKeyRetries=' + stats.duplicateKeyRetries);

    // D. A losing acquire does not modify the held lock (token, fence and expiry unchanged).
    const heldKey = 'held-' + crypto.randomBytes(3).toString('hex');
    const first = await acquire(setupCol, heldKey, 'owner-1', 60000);
    const second = await acquire(setupCol, heldKey, 'owner-2', 60000);
    record('D. a losing acquire leaves token, fence and expiry untouched',
      first.owned && !second.owned && second.doc.ownerToken === 'owner-1' && second.doc.fence === 1 &&
      String(second.doc.expiresAt) === String(first.doc.expiresAt));

    // E. Expiry, takeover and fencing (the stale-owner case).
    const lifetime = 1500;
    const staleKey = 'stale-' + crypto.randomBytes(3).toString('hex');
    const ownerA = await acquire(setupCol, staleKey, 'A', lifetime);
    const earlyB = await acquire(setupCol, staleKey, 'B', lifetime);
    await sleep(lifetime + 300);
    const expiredButUntaken = await commitCheck(setupCol, staleKey, 'A', ownerA.doc.fence, 0);
    const takeoverB = await acquire(setupCol, staleKey, 'B', 60000);

    record('E1. before expiry a second acquirer cannot take the lock', ownerA.owned && !earlyB.owned);
    record('E2. an expired owner fails the commit check even before anyone takes over (no margin left)', expiredButUntaken === false);
    record('E3. after server-time expiry the lock is taken over with fence + 1',
      takeoverB.owned && takeoverB.doc.fence === ownerA.doc.fence + 1, 'fence ' + ownerA.doc.fence + ' -> ' + takeoverB.doc.fence);

    const staleCheckAfter = await commitCheck(setupCol, staleKey, 'A', ownerA.doc.fence, 0);
    const staleRelease = await release(setupCol, staleKey, 'A', ownerA.doc.fence);
    const stillHeld = await setupCol.findOne({ key: staleKey });
    const newOwnerCheck = await commitCheck(setupCol, staleKey, 'B', takeoverB.doc.fence, 1000);

    record('E4. after takeover the stale owner fails the commit check (token and fence mismatch)', staleCheckAfter === false);
    record('E5. the stale owner release deletes nothing and the new owner lock survives',
      staleRelease === 0 && stillHeld && stillHeld.ownerToken === 'B' && stillHeld.fence === takeoverB.doc.fence);
    record('E6. the new owner passes its commit check and can release', newOwnerCheck === true && (await release(setupCol, staleKey, 'B', takeoverB.doc.fence)) === 1);

    // F. Commit margin: with 3000ms lifetime and a 2000ms margin, the check passes early and fails late.
    const marginKey = 'margin-' + crypto.randomBytes(3).toString('hex');
    const m = await acquire(setupCol, marginKey, 'M', 3000);
    const early = await commitCheck(setupCol, marginKey, 'M', m.doc.fence, 2000);
    await sleep(1400);
    const late = await commitCheck(setupCol, marginKey, 'M', m.doc.fence, 2000);
    record('F. commit margin: passes with >= margin left, fails with < margin left', early === true && late === false, 'early=' + early + ' late=' + late);

    // G. Expiry arithmetic uses the server clock: expiresAt - acquiredAt equals the lifetime exactly.
    const clockKey = 'clock-' + crypto.randomBytes(3).toString('hex');
    const clk = await acquire(setupCol, clockKey, 'C', 120000);
    const delta = new Date(clk.doc.expiresAt).getTime() - new Date(clk.doc.acquiredAt).getTime();
    const appSkew = Math.abs(new Date(clk.doc.acquiredAt).getTime() - Date.now());
    record('G. expiry is server-clock based (expiresAt - acquiredAt == lifetime)', delta === 120000,
      'delta=' + delta + 'ms; app-vs-server clock difference on this machine ' + appSkew + 'ms (irrelevant to the design)');

    // H. Release of a held lock by its owner works and a fresh acquire then starts a new fence cycle.
    const relKey = 'rel-' + crypto.randomBytes(3).toString('hex');
    const r1 = await acquire(setupCol, relKey, 'R1', 60000);
    const deleted = await release(setupCol, relKey, 'R1', r1.doc.fence);
    const r2 = await acquire(setupCol, relKey, 'R2', 60000);
    record('H. owner release then re-acquire works', deleted === 1 && r2.owned);
  } finally {
    await setupCol.drop().catch(function () {});

    for (const conn of extra) {
      await conn.close();
    }

    await verified.conn.close();
  }

  const failed = results.filter(function (r) { return !r.pass; });
  console.log('\n[spike] ' + (results.length - failed.length) + '/' + results.length + ' checks passed');
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch(function (error) {
  console.error('[spike] aborted: ' + error.message);
  process.exit(2);
});
