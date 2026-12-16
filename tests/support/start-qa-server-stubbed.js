'use strict';

// QA launcher for BROWSER E2E of the payment flows. Identical to start-qa-server.js (isolation guard first,
// explicit QA environment, real src/app.js, isolated QA database only) with ONE difference: the Razorpay gateway
// is the SIMULATED stand-in from razorpay-stub.js, and a small control API lets the test drive that gateway.
//
//   SIMULATED GATEWAY. Nothing here talks to Razorpay, uses a real key or moves money. Evidence produced against
//   this launcher is "real application + real backend + real QA database + SIMULATED gateway". It is NOT
//   Razorpay sandbox verification.
//
// Control API (127.0.0.1 only, JSON):
//   POST /control/pay        { orderId, status }       customer pays an order; returns { payment, signature }
//   POST /control/capture    { paymentId }             an authorized payment is captured (order becomes paid)
//   POST /control/sign       { rawBody }               webhook signature over exactly these bytes
//   POST /control/reconcile  { apply, retryHeld, limit, minAgeMinutes }   runs scripts/reconcile-payments in-process
//   GET  /control/state                                counters for assertions (orders created, lookups)

const crypto = require('crypto');
const http = require('http');
const mongoose = require('mongoose');

const cfg = require('./qa-config');
const guard = require('./isolation-guard');
const qaEnv = require('./qa-env');
// Set BEFORE the stub is loaded: this process's simulated order/payment ids get their own namespace.
process.env.QA_STUB_ID_SALT = process.env.QA_STUB_ID_SALT || crypto.randomBytes(3).toString('hex');

const stub = require('./razorpay-stub');

const CONTROL_PORT = Number(process.env.QA_GATEWAY_CONTROL_PORT || 3098);

const readJson = (req) => new Promise((resolve, reject) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    try {
      resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
    } catch (error) {
      reject(error);
    }
  });
});

const startControl = (deps) => http.createServer(async (req, res) => {
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  try {
    if (req.method === 'GET' && req.url === '/control/state') {
      return send(200, {
        simulated: true,
        ordersCreated: stub.state.createCalls.length,
        orderLookups: stub.state.fetchCalls.length,
        paymentLookups: stub.state.fetchPaymentsCalls.length,
        orders: Array.from(stub.state.orders.values()).map((o) => ({ id: o.id, status: o.status, amount: o.amount, currency: o.currency })),
        payments: Array.from(stub.state.payments.values()).map((p) => ({ id: p.id, order_id: p.order_id, status: p.status }))
      });
    }

    if (req.method !== 'POST') {
      return send(404, { error: 'not found' });
    }

    const body = await readJson(req);

    if (req.url === '/control/pay') {
      const payment = stub.payOrder(body.orderId, { status: body.status || 'captured' });
      return send(200, { payment, signature: stub.signCheckout(body.orderId, payment.id) });
    }

    if (req.url === '/control/capture') {
      const payment = stub.state.payments.get(body.paymentId);

      if (!payment) {
        return send(404, { error: 'unknown payment' });
      }

      payment.status = 'captured';
      stub.setOrderStatus(payment.order_id, 'paid');
      return send(200, { payment, signature: stub.signCheckout(payment.order_id, payment.id) });
    }

    if (req.url === '/control/sign') {
      return send(200, { signature: stub.signWebhook(String(body.rawBody)) });
    }

    if (req.url === '/control/reconcile') {
      const lines = [];
      const script = require('../../scripts/reconcile-payments');
      const args = Object.assign(script.parseArgs([]), {
        apply: Boolean(body.apply),
        retryHeld: Boolean(body.retryHeld),
        confirmDb: body.apply ? cfg.DB_NAME : undefined,
        minAgeMinutes: Number(body.minAgeMinutes || 1)
      }, body.limit ? { limit: Number(body.limit) } : {});
      const result = await script.reconcile({
        PaymentRecord: deps.PaymentRecord,
        fulfilFromGateway: deps.fulfilFromGateway,
        dbName: cfg.DB_NAME,
        keyMode: 'test'
      }, args, (line) => lines.push(line));

      return send(200, { counts: result.counts, visited: result.candidates, failures: result.failures.length, log: lines });
    }

    return send(404, { error: 'not found' });
  } catch (error) {
    return send(500, { error: String(error && error.message) });
  }
});

const main = async () => {
  const uri = guard.buildQaUri();

  const verified = await guard.connectIsolated(uri);
  await verified.conn.close();
  console.log('[qa-stubbed] isolation verified: ' + cfg.DB_HOST + ':' + cfg.DB_PORT + '/' + cfg.DB_NAME);

  qaEnv.applyQaEnv(uri);

  // The simulated gateway is installed BEFORE the application loads, and its dummy values are applied AFTER the
  // QA environment builder has scrubbed every RAZORPAY_* variable.
  stub.install();
  stub.applyEnv();

  const app = require('../../src/app');
  const connectDB = require('../../src/db');
  await connectDB();

  const conn = mongoose.connection;

  if (conn.name !== cfg.DB_NAME || conn.host !== cfg.DB_HOST || Number(conn.port) !== cfg.DB_PORT) {
    console.error('[qa-stubbed] FATAL: default connection points at ' + conn.host + ':' + conn.port + '/' + conn.name);
    process.exit(1);
  }

  const { verifyIndexesOrExit } = require('../../src/services/orderLockService');

  if (!(await verifyIndexesOrExit())) {
    return;
  }

  const deps = {
    PaymentRecord: require('../../src/models/PaymentRecord'),
    fulfilFromGateway: require('../../src/services/paymentFulfilmentService').fulfilFromGateway
  };

  startControl(deps).listen(CONTROL_PORT, '127.0.0.1', () => {
    console.log('[qa-stubbed] SIMULATED gateway control on http://127.0.0.1:' + CONTROL_PORT);
  });

  app.listen(cfg.API_PORT, cfg.API_HOST, () => {
    console.log('[qa-stubbed] API listening on http://' + cfg.API_HOST + ':' + cfg.API_PORT + ' (SIMULATED Razorpay gateway)');
  });
};

main().catch((error) => {
  console.error('[qa-stubbed] startup refused: ' + error.message);
  process.exit(1);
});
