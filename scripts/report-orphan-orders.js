/**
 * READ-ONLY diagnostic: lists Razorpay orders that exist at the gateway but have NO PaymentRecord here
 * ("orphan" orders), so a person can look at them. See docs/assessments/late-razorpay-orders-reconciliation.md.
 *
 * It never changes anything. There is no apply mode: it does not fulfil, capture, refund, cancel or create
 * records, it does not write to the database, and an --apply argument is rejected. The only gateway call it
 * makes is the order list (orders.all); the only database call is a find on PaymentRecord.
 *
 * Safe by default:
 *   - Refuses a live Razorpay key (rzp_live_) unless --allow-live is given explicitly.
 *   - Connects with autoIndex off, so it never creates or changes indexes.
 *   - Prints order ids, statuses and amounts only: never names, emails or other personal data.
 *   - Exits with code 1 when it finds a PAID order with no record (money taken, nothing recorded), so a
 *     scheduler can alert on it.
 *
 * Classes:
 *   paid_no_record      ACT        money was taken and nothing here records it
 *   attempted_no_record INVESTIGATE a payment was attempted (failed or authorised, not captured)
 *   created_no_record   HARMLESS   an unpaid order we created and never exposed (it stays "created")
 *   created_no_notes    HARMLESS   an unpaid order with none of our notes (the legacy amount-only branch)
 *
 * Usage:
 *   node scripts/report-orphan-orders.js
 *   Options: --days=7 (default)  --limit=500 (default)  --page-size=100 (default)  --pause-ms=250 (default)
 *            --allow-live
 *
 * NOTE: the list call (orders.all with from, to, count, skip, all in unix seconds) follows the Razorpay SDK
 * documentation but has NOT been confirmed against the real API in QA; confirm it in an authorised sandbox.
 */

const DEFAULTS = { days: 7, limit: 500, pageSize: 100, pauseMs: 250 };

const CLASSES = Object.freeze({
  PAID_NO_RECORD: 'paid_no_record',
  ATTEMPTED_NO_RECORD: 'attempted_no_record',
  CREATED_NO_RECORD: 'created_no_record',
  CREATED_NO_NOTES: 'created_no_notes'
});

const ACTIONS = Object.freeze({
  [CLASSES.PAID_NO_RECORD]: 'ACT',
  [CLASSES.ATTEMPTED_NO_RECORD]: 'INVESTIGATE',
  [CLASSES.CREATED_NO_RECORD]: 'HARMLESS',
  [CLASSES.CREATED_NO_NOTES]: 'HARMLESS'
});

const parseArgs = (argv) => {
  const args = { allowLive: false, ...DEFAULTS };

  for (const arg of argv) {
    if (arg === '--allow-live') {
      args.allowLive = true;
    } else if (arg.startsWith('--days=')) {
      args.days = Number(arg.slice('--days='.length));
    } else if (arg.startsWith('--limit=')) {
      args.limit = Number(arg.slice('--limit='.length));
    } else if (arg.startsWith('--page-size=')) {
      args.pageSize = Number(arg.slice('--page-size='.length));
    } else if (arg.startsWith('--pause-ms=')) {
      args.pauseMs = Number(arg.slice('--pause-ms='.length));
    } else if (arg === '--apply' || arg.startsWith('--confirm-db')) {
      throw new Error('This script is read-only and has no apply mode. Use scripts/reconcile-payments.js for existing records.');
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  for (const key of ['days', 'limit', 'pageSize']) {
    if (!Number.isFinite(args[key]) || args[key] <= 0) {
      throw new Error(`${key} must be a positive number`);
    }
  }

  if (!Number.isFinite(args.pauseMs) || args.pauseMs < 0) {
    throw new Error('pauseMs must be zero or more');
  }

  return args;
};

// Does the order carry any note OUR server sets when it creates an order?
const hasOurNotes = (order) => {
  const notes = (order && order.notes) || {};
  return Boolean(notes.studentId || notes.serviceId || notes.type);
};

const classifyOrder = (order) => {
  if (order.status === 'paid') {
    return CLASSES.PAID_NO_RECORD;
  }

  if (order.status === 'attempted') {
    return CLASSES.ATTEMPTED_NO_RECORD;
  }

  return hasOurNotes(order) ? CLASSES.CREATED_NO_RECORD : CLASSES.CREATED_NO_NOTES;
};

// Pure: the gateway orders that have no record, each with its class. `knownIds` is a Set of order ids.
const findOrphans = (gatewayOrders, knownIds) =>
  gatewayOrders
    .filter((order) => order && order.id && !knownIds.has(order.id))
    .map((order) => {
      const cls = classifyOrder(order);

      return {
        orderId: order.id,
        status: order.status,
        amount: order.amount,
        currency: order.currency,
        createdAt: order.created_at ? new Date(order.created_at * 1000).toISOString() : null,
        hasOurNotes: hasOurNotes(order),
        class: cls,
        action: ACTIONS[cls]
      };
    });

const chunk = (items, size) => {
  const chunks = [];

  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }

  return chunks;
};

const report = async ({ razorpay, PaymentRecord, dbName, keyMode, now = Date.now(), sleep }, args, log) => {
  if (keyMode === 'live' && !args.allowLive) {
    throw new Error('Refusing to run against a live Razorpay key without --allow-live.');
  }

  const wait = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const to = Math.floor(now / 1000);
  const from = to - Math.floor(args.days * 24 * 60 * 60);

  log(`Connected database: ${dbName}; Razorpay key mode: ${keyMode}; READ-ONLY`);
  log(`Gateway orders created in the last ${args.days} day(s), scanning at most ${args.limit}`);

  // 1. Read the gateway's orders page by page (the only gateway call this script makes).
  const gatewayOrders = [];
  let skip = 0;

  while (gatewayOrders.length < args.limit) {
    const page = await razorpay.orders.all({ from, to, count: args.pageSize, skip });
    const items = (page && page.items) || [];

    gatewayOrders.push(...items);

    if (items.length < args.pageSize) {
      break;
    }

    skip += args.pageSize;

    if (args.pauseMs > 0) {
      await wait(args.pauseMs);
    }
  }

  const scanned = gatewayOrders.slice(0, args.limit);

  // 2. Which of them do we know? (a read-only find)
  const knownIds = new Set();

  for (const ids of chunk(scanned.map((order) => order.id).filter(Boolean), 500)) {
    const records = await PaymentRecord.find({ razorpayOrderId: { $in: ids } }).select('razorpayOrderId').lean();
    records.forEach((record) => knownIds.add(record.razorpayOrderId));
  }

  // 3. Classify and report.
  const orphans = findOrphans(scanned, knownIds);
  const counts = {};

  for (const orphan of orphans) {
    counts[orphan.class] = (counts[orphan.class] || 0) + 1;
    log(`  ${orphan.action.padEnd(11)} ${orphan.class.padEnd(20)} order=${orphan.orderId} status=${orphan.status} `
      + `amount=${orphan.amount} ${orphan.currency} created=${orphan.createdAt} ourNotes=${orphan.hasOurNotes}`);
  }

  log(`\nScanned ${scanned.length} gateway order(s); ${scanned.length - orphans.length} have a record; ${orphans.length} have none.`);
  log(`Summary: ${JSON.stringify(counts)}`);
  log('READ-ONLY: nothing was changed. See docs/assessments/late-razorpay-orders-reconciliation.md for what to do with each class.');

  return { scanned: scanned.length, orphans, counts, needsAction: (counts[CLASSES.PAID_NO_RECORD] || 0) > 0 };
};

const main = async () => {
  const mongoose = require('mongoose');
  require('dotenv').config();

  const args = parseArgs(process.argv.slice(2));

  if (!process.env.MONGODB_URI) {
    throw new Error('MONGODB_URI is not set');
  }

  const { getRazorpayCredentials, getRazorpayKeyMode, getRazorpayInstance } = require('../src/services/razorpayService');
  const keyMode = getRazorpayKeyMode(getRazorpayCredentials().keyId);

  // autoIndex off: connecting must never create or change indexes.
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false });

  try {
    const PaymentRecord = require('../src/models/PaymentRecord');

    const result = await report(
      { razorpay: getRazorpayInstance(), PaymentRecord, dbName: mongoose.connection.name, keyMode },
      args,
      console.log
    );

    if (result.needsAction) {
      process.exitCode = 1;
    }
  } finally {
    await mongoose.disconnect();
  }
};

if (require.main === module) {
  main().catch((error) => {
    console.error('Orphan order report failed:', error.message);
    process.exit(1);
  });
}

module.exports = { CLASSES, ACTIONS, parseArgs, classifyOrder, findOrphans, report };
