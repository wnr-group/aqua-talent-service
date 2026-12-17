'use strict';

// Proves that the backend's startup writes (connectDB -> Student.updateMany backfills) land in the
// isolated QA database. A canary student document that lacks the backfilled fields is inserted,
// the real connectDB() runs, and the canary must come back with the fields set. The canary is then
// removed. Every step runs after the isolation guard.

const mongoose = require('mongoose');

const cfg = require('./qa-config');
const guard = require('./isolation-guard');
const qaEnv = require('./qa-env');

const main = async () => {
  const uri = guard.buildQaUri();
  const verified = await guard.connectIsolated(uri);
  const students = verified.conn.db.collection('students');
  const canaryId = new mongoose.Types.ObjectId();
  let result = 'NOT RUN';

  try {
    // Raw insert on purpose: the canary must lack subscriptionTier and currentSubscriptionId.
    await students.insertOne({
      _id: canaryId,
      userId: new mongoose.Types.ObjectId(),
      studentId: 'QA-CANARY',
      fullName: 'QA Canary',
      email: 'canary@at2-qa.invalid'
    });

    qaEnv.applyQaEnv(uri);
    const connectDB = require('../../src/db');
    await connectDB();

    const conn = mongoose.connection;
    const where = conn.host + ':' + conn.port + '/' + conn.name;
    const after = await students.findOne({ _id: canaryId });

    const landed = after && after.subscriptionTier === 'free' && after.currentSubscriptionId === null;
    result = landed ? 'PASS' : 'FAIL';

    console.log('[qa] backend default connection target: ' + where);
    console.log('[qa] canary after connectDB: subscriptionTier=' + (after && after.subscriptionTier) +
      ' currentSubscriptionId=' + (after && after.currentSubscriptionId));
    console.log('[qa] startup writes landed in the isolated database: ' + result);
  } finally {
    // mongoose.disconnect() closes every connection, including the guard's, so cleanup uses a
    // fresh guarded connection and always runs, even if the check above failed.
    await mongoose.disconnect();
    const cleanup = await guard.connectIsolated(uri);

    try {
      const removed = await cleanup.conn.db.collection('students').deleteOne({ _id: canaryId });
      console.log('[qa] canary removed: ' + (removed.deletedCount === 1));
    } finally {
      await cleanup.conn.close();
    }
  }

  process.exit(result === 'PASS' ? 0 : 1);
};

main().catch((error) => {
  console.error('[qa] verification failed: ' + error.message);
  process.exit(1);
});
