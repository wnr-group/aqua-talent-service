'use strict';

/**
 * Stops waiting for a slow external call after `ms`. The call itself cannot be aborted, so a late
 * result is discarded (and a late failure swallowed) instead of becoming an unhandled rejection.
 * The timeout error carries `code: 'ORDER_CALL_TIMEOUT'`.
 *
 * It lives here, not in orderLockService, so the payment fulfilment service can bound its gateway
 * read without depending on the order lock.
 */

const log = (event, fields) => {
  console.log(JSON.stringify({ event, ...fields }));
};

const withTimeout = (promise, ms, label) => {
  let timer;
  let timedOut = false;

  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const error = new Error(`${label} did not respond within ${ms}ms`);
      error.code = 'ORDER_CALL_TIMEOUT';
      reject(error);
    }, ms);
  });

  // Both handlers are attached before the race, so a late result or failure can never become an
  // unhandled rejection. After a timeout the outcome is only LOGGED, with ids and status codes and
  // never personal data or error text, so an abandoned gateway call that completed anyway (for
  // example an unexposed Razorpay order) can be found and reconciled.
  Promise.resolve(promise).then(
    (value) => {
      if (timedOut) {
        log('order_call_late_result', { label, orderId: value && value.id ? String(value.id) : null });
      }
    },
    (error) => {
      if (timedOut) {
        log('order_call_late_failure', {
          label,
          error: String((error && error.name) || 'Error'),
          statusCode: (error && error.statusCode) || null
        });
      }
    }
  );

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

module.exports = { withTimeout };
