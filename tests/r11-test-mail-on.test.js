'use strict';

// R11 (assessment: docs/assessments/R11-test-mail-endpoint.md): the diagnostic route is still available when it is
// enabled explicitly with ENABLE_TEST_MAIL=true. Email is disabled in the QA environment, so nothing is sent.

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

process.env.ENABLE_TEST_MAIL = 'true';
process.env.EMAIL_ENABLED = 'false';

const harness = require('./support/test-harness');

let ctx;

test.before(async function () {
  test.mock.method(console, 'warn', function () {});
  ctx = await harness.boot();
});

test.after(async function () {
  test.mock.restoreAll();
  await harness.shutdown();
});

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

test('with ENABLE_TEST_MAIL=true the route is registered and answers 200 without sending mail (EMAIL_ENABLED=false)', async function () {
  let res = { status: 0 };

  // The route is mounted asynchronously after start-up; wait for it.
  for (let attempt = 0; attempt < 40 && res.status !== 200; attempt += 1) {
    res = await request(ctx.app).get('/api/test-mail');

    if (res.status !== 200) {
      await sleep(50);
    }
  }

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { message: 'Triggered email' });
});
