'use strict';

// QA launcher. Starts the real backend (src/app.js) against the isolated QA database only.
// It deliberately does NOT use src/server.js, because that file loads the service .env.
//
// Order matters: guard first, explicit environment second, application code last.

const mongoose = require('mongoose');

const cfg = require('./qa-config');
const guard = require('./isolation-guard');
const qaEnv = require('./qa-env');

const main = async () => {
  const uri = guard.buildQaUri();

  // 1. Full isolation check before any application code is loaded.
  const verified = await guard.connectIsolated(uri);
  await verified.conn.close();
  console.log('[qa] isolation verified: ' + cfg.DB_HOST + ':' + cfg.DB_PORT + '/' + cfg.DB_NAME +
    ' container=' + verified.container.id + ' run=' + verified.runId);

  // 2. Explicit environment (scrubs inherited AWS/Mailgun/Razorpay/Mongo variables first).
  qaEnv.applyQaEnv(uri);

  if (process.env.RAZORPAY_KEY_ID) {
    throw new Error('Razorpay variables must be absent in the QA backend until credentials are confirmed');
  }

  // 3. Load the application only now, then connect. connectDB() performs startup writes.
  const app = require('../../src/app');
  const connectDB = require('../../src/db');
  await connectDB();

  const conn = mongoose.connection;

  if (conn.name !== cfg.DB_NAME || conn.host !== cfg.DB_HOST || Number(conn.port) !== cfg.DB_PORT) {
    console.error('[qa] FATAL: default connection points at ' + conn.host + ':' + conn.port + '/' + conn.name);
    process.exit(1);
  }

  console.log('[qa] backend connected to ' + conn.host + ':' + conn.port + '/' + conn.name);

  // Same start-up check as src/server.js: refuse to serve without the order lock's unique index.
  // Its log line also shows that this process loaded the current code.
  const { verifyIndexesOrExit } = require('../../src/services/orderLockService');

  if (!(await verifyIndexesOrExit())) {
    return;
  }

  app.listen(cfg.API_PORT, cfg.API_HOST, () => {
    console.log('[qa] API listening on http://' + cfg.API_HOST + ':' + cfg.API_PORT);
  });
};

main().catch((error) => {
  console.error('[qa] startup refused: ' + error.message);
  process.exit(1);
});
