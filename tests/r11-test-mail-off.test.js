'use strict';

// R11 (assessment: docs/assessments/R11-test-mail-endpoint.md): by default the unauthenticated /api/test-mail
// route must not exist. Real Express app, real isolated QA database; no mail is sent in any case.

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

delete process.env.ENABLE_TEST_MAIL;

const harness = require('./support/test-harness');

let ctx;

test.before(async function () {
  ctx = await harness.boot();
});

test.after(async function () {
  await harness.shutdown();
});

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

test('by default GET /api/test-mail does not exist (404), even after the app has finished starting up', async function () {
  await sleep(400); // the old code registered the route asynchronously; give any such registration time to happen

  const res = await request(ctx.app).get('/api/test-mail');

  assert.equal(res.status, 404);
});
