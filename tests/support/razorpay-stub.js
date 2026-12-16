'use strict';

// A controllable stand-in for the Razorpay gateway, used ONLY by the QA tests. It replaces
// src/services/razorpayService in the module cache BEFORE the application loads, so the real
// controllers and the real fulfilment service run unchanged against it. No network, no real
// credentials: the key id and secrets below are fixed dummy strings.
//
// Because the gateway is simulated, tests using it prove the SERVER-SIDE logic (guards, locks,
// verification, fulfilment, idempotency). They do not prove the real Razorpay behaviour; that
// needs the separately authorised sandbox run.

const crypto = require('crypto');
const Module = require('module');

const STUB_KEY_ID = 'rzp_test_QA_STUB_NOT_REAL';
const STUB_KEY_SECRET = 'qa-stub-key-secret-not-real';
const STUB_WEBHOOK_SECRET = 'qa-stub-webhook-secret-not-real';

// Browser E2E runs the stub in its own long-lived server process against the SAME database the backend suite uses.
// A per-process salt keeps its order and payment ids from ever colliding with another process's ids (unique indexes).
const ID_SALT = process.env.QA_STUB_ID_SALT ? process.env.QA_STUB_ID_SALT + '_' : '';

const state = {
  orders: new Map(),
  payments: new Map(),
  counter: 0,
  createCalls: [],
  // When set, the NEXT orders.create call waits for this promise before returning (one-shot).
  createGate: null,
  createDelayMs: 0,
  createError: null,
  fetchError: null,
  // orders.fetch controls, all no-ops by default. fetchGate is one-shot like createGate.
  fetchGate: null,
  fetchDelayMs: 0,
  fetchCalls: [],
  // orders.fetchPayments controls (used by fulfilFromGateway), same idea, default off.
  fetchPaymentsGate: null,
  fetchPaymentsDelayMs: 0,
  fetchPaymentsCalls: [],
  allCalls: []
};

function reset() {
  state.orders.clear();
  state.payments.clear();
  state.counter = 0;
  state.createCalls.length = 0;
  state.createGate = null;
  state.createDelayMs = 0;
  state.createError = null;
  state.fetchError = null;
  state.fetchGate = null;
  state.fetchDelayMs = 0;
  state.fetchCalls.length = 0;
  state.fetchPaymentsGate = null;
  state.fetchPaymentsDelayMs = 0;
  state.fetchPaymentsCalls.length = 0;
  state.allCalls.length = 0;
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function notFound() {
  const error = new Error('The requested resource was not found');
  error.statusCode = 404;
  return error;
}

const client = {
  orders: {
    create: async function (params) {
      state.createCalls.push(clone(params));

      const gate = state.createGate;
      state.createGate = null;

      if (gate) {
        await gate;
      }

      if (state.createDelayMs) {
        await sleep(state.createDelayMs);
      }

      if (state.createError) {
        throw state.createError;
      }

      state.counter += 1;
      const order = {
        id: 'order_stub_' + ID_SALT + state.counter,
        entity: 'order',
        amount: params.amount,
        currency: params.currency,
        status: 'created',
        notes: params.notes || {},
        created_at: Math.floor(Date.now() / 1000)
      };

      state.orders.set(order.id, order);
      return clone(order);
    },

    fetch: async function (orderId) {
      state.fetchCalls.push(orderId);

      // The order is read BEFORE any wait, like a gateway that answered and then stalled in transit,
      // so a gated call returns what the order looked like when it was asked.
      const order = state.orders.get(orderId);
      const snapshot = order ? clone(order) : null;

      const gate = state.fetchGate;
      state.fetchGate = null;

      if (gate) {
        await gate;
      }

      if (state.fetchDelayMs) {
        await sleep(state.fetchDelayMs);
      }

      if (state.fetchError) {
        throw state.fetchError;
      }

      if (!snapshot) {
        throw notFound();
      }

      return snapshot;
    },

    // Order list, as the read-only orphan report uses it: from/to in unix seconds, count and skip paging.
    all: async function (params) {
      state.allCalls.push(clone(params || {}));

      const p = params || {};
      const items = Array.from(state.orders.values())
        .filter(function (o) { return (!p.from || o.created_at >= p.from) && (!p.to || o.created_at <= p.to); });
      const skip = p.skip || 0;
      const count = p.count || 10;

      return { entity: 'collection', count: items.slice(skip, skip + count).length, items: clone(items.slice(skip, skip + count)) };
    },

    fetchPayments: async function (orderId) {
      state.fetchPaymentsCalls.push(orderId);

      // Read BEFORE any wait, like a gateway that answered and then stalled in transit.
      const items = Array.from(state.payments.values()).filter(function (p) { return p.order_id === orderId; });
      const snapshot = clone(items);

      const gate = state.fetchPaymentsGate;
      state.fetchPaymentsGate = null;

      if (gate) {
        await gate;
      }

      if (state.fetchPaymentsDelayMs) {
        await sleep(state.fetchPaymentsDelayMs);
      }

      return { items: snapshot };
    }
  },

  payments: {
    fetch: async function (paymentId) {
      const payment = state.payments.get(paymentId);

      if (!payment) {
        throw notFound();
      }

      return clone(payment);
    }
  }
};

// Simulates a customer paying an order. status: 'captured' (order becomes paid), 'authorized'
// (money held, not captured), or 'failed'. Overrides can break amount/currency/order id to
// simulate mismatches.
function payOrder(orderId, options) {
  const opts = options || {};
  const order = state.orders.get(orderId);

  if (!order) {
    throw new Error('stub: unknown order ' + orderId);
  }

  state.counter += 1;
  const payment = {
    id: 'pay_stub_' + ID_SALT + state.counter,
    entity: 'payment',
    order_id: opts.order_id === undefined ? orderId : opts.order_id,
    amount: opts.amount === undefined ? order.amount : opts.amount,
    currency: opts.currency === undefined ? order.currency : opts.currency,
    status: opts.status || 'captured',
    method: 'card'
  };

  state.payments.set(payment.id, payment);

  if (payment.status === 'captured') {
    order.status = 'paid';
  } else if (payment.status === 'authorized' || payment.status === 'failed') {
    order.status = 'attempted';
  }

  return clone(payment);
}

function setOrderStatus(orderId, status) {
  state.orders.get(orderId).status = status;
}

function install() {
  const target = require.resolve('../../src/services/razorpayService');
  const stubModule = new Module(target);

  stubModule.filename = target;
  stubModule.loaded = true;
  stubModule.exports = {
    getRazorpayInstance: function () { return client; },
    getRazorpayCredentials: function () { return { keyId: STUB_KEY_ID, keySecret: STUB_KEY_SECRET }; },
    getRazorpayKeyMode: function () { return 'test'; },
    RAZORPAY_CONFIG_ERROR_CODES: {}
  };

  require.cache[target] = stubModule;
  applyEnv();
}

// The QA environment builder scrubs RAZORPAY_* variables, so tests call this again after boot.
function applyEnv() {
  process.env.RAZORPAY_KEY_ID = STUB_KEY_ID;
  process.env.RAZORPAY_WEBHOOK_SECRET = STUB_WEBHOOK_SECRET;
}

function signCheckout(orderId, paymentId) {
  return crypto.createHmac('sha256', STUB_KEY_SECRET).update(orderId + '|' + paymentId).digest('hex');
}

function signWebhook(rawBody) {
  return crypto.createHmac('sha256', STUB_WEBHOOK_SECRET).update(rawBody).digest('hex');
}

module.exports = {
  STUB_KEY_ID: STUB_KEY_ID,
  state: state,
  client: client,
  reset: reset,
  install: install,
  applyEnv: applyEnv,
  payOrder: payOrder,
  setOrderStatus: setOrderStatus,
  signCheckout: signCheckout,
  signWebhook: signWebhook
};
