/**
 * Recovers payments that were taken but never turned into an entitlement (for example the
 * browser closed after paying and the webhook was not delivered).
 *
 * It does exactly one thing: for PaymentRecords that are still pending, failed or stuck in
 * processing, it asks Razorpay for the order's payments and, if one is captured and matches
 * the record, fulfils the record through the SAME service that checkout verification and the
 * webhook use (src/services/paymentFulfilmentService.js). That service verifies the order id,
 * amount, currency and captured status, claims the record atomically and grants idempotently,
 * so running this repeatedly, or at the same time as live traffic, cannot grant anything twice.
 *
 * What it never does: create records, touch completed / paid / refunded records (the claim
 * refuses them), or change anything except through the fulfilment service.
 *
 * Safe by default:
 *   - Dry run unless --apply: reads records and asks Razorpay about each order, writes nothing.
 *   - Refuses a live Razorpay key (rzp_live_) unless --allow-live is given explicitly.
 *   - --apply additionally requires --confirm-db=<connected database name>.
 *   - Connects with autoIndex off, so it never creates or changes indexes.
 *
 * Usage:
 *   node scripts/reconcile-payments.js
 *   node scripts/reconcile-payments.js --apply --confirm-db=<dbName>
 *   Options: --min-age-minutes=15 (default)  --max-age-days=30 (default)  --limit=200 (default)
 *            --allow-live
 */

const DEFAULTS = { minAgeMinutes: 15, maxAgeDays: 30, limit: 200 };

const parseArgs = (argv) => {
  const args = { apply: false, allowLive: false, ...DEFAULTS };

  for (const arg of argv) {
    if (arg === '--apply') {
      args.apply = true;
    } else if (arg === '--allow-live') {
      args.allowLive = true;
    } else if (arg.startsWith('--confirm-db=')) {
      args.confirmDb = arg.slice('--confirm-db='.length);
    } else if (arg.startsWith('--min-age-minutes=')) {
      args.minAgeMinutes = Number(arg.slice('--min-age-minutes='.length));
    } else if (arg.startsWith('--max-age-days=')) {
      args.maxAgeDays = Number(arg.slice('--max-age-days='.length));
    } else if (arg.startsWith('--limit=')) {
      args.limit = Number(arg.slice('--limit='.length));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  for (const key of ['minAgeMinutes', 'maxAgeDays', 'limit']) {
    if (!Number.isFinite(args[key]) || args[key] <= 0) {
      throw new Error(`${key} must be a positive number`);
    }
  }

  return args;
};

// Only records a fulfilment could still act on. Completed, paid and refunded are excluded
// here and again by the claim in the service.
const buildQuery = (args, now = Date.now()) => ({
  status: { $in: ['pending', 'failed', 'processing'] },
  razorpayOrderId: { $type: 'string' },
  createdAt: {
    $lt: new Date(now - args.minAgeMinutes * 60 * 1000),
    $gt: new Date(now - args.maxAgeDays * 24 * 60 * 60 * 1000)
  }
});

const describeRecord = (record) =>
  `record=${record._id} type=${record.purchaseType || 'subscription'} order=${record.razorpayOrderId} `
  + `status=${record.status} amount=${record.amount} ${record.currency}`;

const reconcile = async ({ PaymentRecord, fulfilFromGateway, dbName, keyMode, now }, args, log) => {
  if (keyMode === 'live' && !args.allowLive) {
    throw new Error('Refusing to run against a live Razorpay key without --allow-live.');
  }

  if (args.apply && args.confirmDb !== dbName) {
    throw new Error(`--apply requires --confirm-db=${dbName} (connected database). Refusing to write.`);
  }

  const candidates = await PaymentRecord.find(buildQuery(args, now))
    .sort({ createdAt: 1 })
    .limit(args.limit)
    .lean();

  log(`Connected database: ${dbName}; Razorpay key mode: ${keyMode}`);
  log(`Candidates (pending / failed / processing, ${args.minAgeMinutes} min to ${args.maxAgeDays} days old): ${candidates.length}`);

  const counts = {};
  const failures = [];

  for (const record of candidates) {
    let outcome;

    try {
      outcome = await fulfilFromGateway(record._id, { source: 'reconciliation', dryRun: !args.apply });
    } catch (error) {
      outcome = { status: 'error', message: error.message };
    }

    counts[outcome.status] = (counts[outcome.status] || 0) + 1;

    if (outcome.status === 'error' || outcome.status === 'retryable_failure') {
      failures.push(record._id);
    }

    log(`  ${outcome.status.padEnd(20)} ${describeRecord(record)}${outcome.reason ? ` reason=${outcome.reason}` : ''}${outcome.message ? ` message=${outcome.message}` : ''}`);
  }

  log(`\nSummary: ${JSON.stringify(counts)}`);
  log(args.apply
    ? 'APPLIED: records above reported as "fulfilled" were fulfilled through the shared service.'
    : 'DRY RUN: nothing was changed. "would_fulfil" records would be fulfilled with --apply --confirm-db=<dbName>.');

  return { counts, failures, candidates: candidates.length };
};

const main = async () => {
  const mongoose = require('mongoose');
  require('dotenv').config();

  const args = parseArgs(process.argv.slice(2));

  if (!process.env.MONGODB_URI) {
    throw new Error('MONGODB_URI is not set');
  }

  // Credentials are validated up front; the key id prefix tells us test from live.
  const { getRazorpayCredentials, getRazorpayKeyMode } = require('../src/services/razorpayService');
  const keyMode = getRazorpayKeyMode(getRazorpayCredentials().keyId);

  // autoIndex off: connecting must never create or change indexes.
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false });

  try {
    const PaymentRecord = require('../src/models/PaymentRecord');
    const { fulfilFromGateway } = require('../src/services/paymentFulfilmentService');

    const result = await reconcile(
      { PaymentRecord, fulfilFromGateway, dbName: mongoose.connection.name, keyMode },
      args,
      console.log
    );

    if (result.failures.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    await mongoose.disconnect();
  }
};

if (require.main === module) {
  main().catch((error) => {
    console.error('Reconciliation failed:', error.message);
    process.exit(1);
  });
}

module.exports = { parseArgs, buildQuery, reconcile };
