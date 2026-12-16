/**
 * Repairs quota-based subscriptions that were wrongly marked 'expired'.
 *
 * Background: quota-based subscriptions (paid purchases and admin-assigned plans) are
 * created with endDate: null and never expire by date. Before the checkSubscriptionStatus
 * fix, reading such a subscription (GET /api/student/subscription) wrote status 'expired'.
 * That was the only code path that ever wrote 'expired', and it only ever evaluated a
 * student's CURRENT subscription.
 *
 * What it changes (and nothing else):
 *   - CURRENT victims: status 'expired' + endDate null + referenced by a student's
 *     currentSubscriptionId  ->  status 'active'.
 * What it only reports (never modifies):
 *   - SUPERSEDED victims: same state but no longer a student's current subscription. The
 *     student upgraded after the bug hit, so the upgrade did not carry over their remaining
 *     quota or add-on zones. These need a business decision, so they are listed for review.
 *
 * Safe by design:
 *   - Dry run by default: only find() calls, no writes. Does not build indexes (autoIndex off).
 *   - --apply additionally requires --confirm-db=<connected db name> and --backup-file=<path>.
 *   - Every update re-checks { status: 'expired', endDate: null } so it never overwrites a
 *     record that changed in the meantime, and re-running is a no-op (idempotent).
 *   - Subscriptions with a real endDate, cancelled, exhausted, pending or free-plan
 *     subscriptions are never selected.
 *
 * Usage:
 *   node scripts/repair-quota-subscription-status.js
 *   node scripts/repair-quota-subscription-status.js --apply --confirm-db=<dbName> --backup-file=<path.json>
 *   node scripts/repair-quota-subscription-status.js --rollback=<path.json> --apply --confirm-db=<dbName>
 */

const fs = require('fs');

const VICTIM_FILTER = { status: 'expired', endDate: null };

const parseArgs = (argv) => {
  const args = { apply: false };
  for (const arg of argv) {
    if (arg === '--apply') {
      args.apply = true;
    } else if (arg.startsWith('--confirm-db=')) {
      args.confirmDb = arg.slice('--confirm-db='.length);
    } else if (arg.startsWith('--backup-file=')) {
      args.backupFile = arg.slice('--backup-file='.length);
    } else if (arg.startsWith('--rollback=')) {
      args.rollbackFile = arg.slice('--rollback='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
};

const describe = (record) =>
  `sub=${record.subscriptionId} student=${record.studentId} plan="${record.plan}" `
  + `max=${record.maxApplications ?? 'unlimited'} used=${record.applicationsUsed} stacked=${record.stackedApplications}`;

const findVictims = async (db) => {
  const subs = await db.collection('activesubscriptions').find(VICTIM_FILTER).toArray();

  if (subs.length === 0) {
    return { current: [], superseded: [] };
  }

  const currentOwners = await db.collection('students')
    .find({ currentSubscriptionId: { $in: subs.map((s) => s._id) } }, { projection: { currentSubscriptionId: 1 } })
    .toArray();
  const currentIds = new Set(currentOwners.map((s) => String(s.currentSubscriptionId)));

  const plans = await db.collection('availableservices')
    .find({ _id: { $in: subs.map((s) => s.serviceId) } }, { projection: { name: 1, maxApplications: 1 } })
    .toArray();
  const planById = new Map(plans.map((p) => [String(p._id), p]));

  const toRecord = (sub) => {
    const plan = planById.get(String(sub.serviceId));
    return {
      _id: sub._id,
      subscriptionId: String(sub._id),
      studentId: String(sub.studentId),
      plan: plan?.name || '(unknown plan)',
      maxApplications: plan ? plan.maxApplications : null,
      applicationsUsed: sub.applicationsUsed || 0,
      stackedApplications: sub.stackedApplications || 0
    };
  };

  const current = [];
  const superseded = [];
  for (const sub of subs) {
    (currentIds.has(String(sub._id)) ? current : superseded).push(toRecord(sub));
  }

  return { current, superseded };
};

const assertConfirmedDb = (db, args) => {
  if (args.confirmDb !== db.databaseName) {
    throw new Error(
      `--apply requires --confirm-db=${db.databaseName} (connected database). Refusing to write.`
    );
  }
};

const repair = async (db, args, log) => {
  const { current, superseded } = await findVictims(db);

  log(`Connected database: ${db.databaseName}`);
  log(`Current subscriptions wrongly marked expired (would be set to 'active'): ${current.length}`);
  current.forEach((r) => log(`  ${describe(r)}`));
  log(`Superseded expired subscriptions (reported only, NOT modified): ${superseded.length}`);
  superseded.forEach((r) => log(`  ${describe(r)}`));

  if (!args.apply) {
    log('\nDRY RUN: no changes made. Re-run with --apply --confirm-db=<dbName> --backup-file=<path> to repair.');
    return { applied: 0, current: current.length, superseded: superseded.length };
  }

  assertConfirmedDb(db, args);
  if (!args.backupFile) {
    throw new Error('--apply requires --backup-file=<path> so the change can be rolled back.');
  }

  fs.writeFileSync(
    args.backupFile,
    JSON.stringify({
      database: db.databaseName,
      createdAt: new Date().toISOString(),
      records: current.map((r) => ({ id: r.subscriptionId, previousStatus: 'expired' }))
    }, null, 2),
    { flag: 'wx' }
  );
  log(`Backup written: ${args.backupFile}`);

  let applied = 0;
  for (const record of current) {
    const result = await db.collection('activesubscriptions').updateOne(
      { _id: record._id, ...VICTIM_FILTER },
      { $set: { status: 'active' } }
    );
    applied += result.modifiedCount;
  }

  log(`\nRepaired ${applied} of ${current.length} subscriptions.`);
  return { applied, current: current.length, superseded: superseded.length };
};

const rollback = async (db, args, log, ObjectId) => {
  const backup = JSON.parse(fs.readFileSync(args.rollbackFile, 'utf8'));

  log(`Connected database: ${db.databaseName}; backup database: ${backup.database}`);
  log(`Backup contains ${backup.records.length} subscriptions.`);

  if (backup.database !== db.databaseName) {
    throw new Error('Backup was taken from a different database. Refusing to roll back.');
  }

  if (!args.apply) {
    log('\nDRY RUN: no changes made. Re-run with --apply --confirm-db=<dbName> to roll back.');
    return { applied: 0 };
  }

  assertConfirmedDb(db, args);

  let applied = 0;
  for (const record of backup.records) {
    const result = await db.collection('activesubscriptions').updateOne(
      { _id: ObjectId ? new ObjectId(record.id) : record.id, status: 'active', endDate: null },
      { $set: { status: record.previousStatus } }
    );
    applied += result.modifiedCount;
  }

  log(`\nRolled back ${applied} of ${backup.records.length} subscriptions.`);
  return { applied };
};

const main = async () => {
  const mongoose = require('mongoose');
  require('dotenv').config();

  const args = parseArgs(process.argv.slice(2));

  if (!process.env.MONGODB_URI) {
    throw new Error('MONGODB_URI is not set');
  }

  // autoIndex off: connecting must never create or change indexes.
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false });

  try {
    const db = mongoose.connection.db;
    if (args.rollbackFile) {
      await rollback(db, args, console.log, mongoose.Types.ObjectId);
    } else {
      await repair(db, args, console.log);
    }
  } finally {
    await mongoose.disconnect();
  }
};

if (require.main === module) {
  main().catch((error) => {
    console.error('Repair failed:', error.message);
    process.exit(1);
  });
}

module.exports = { parseArgs, findVictims, repair, rollback };
