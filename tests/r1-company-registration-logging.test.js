'use strict';

// R1 follow-up (assessment section 9, R1-C): the catch-all of registerCompany used to print the whole error
// object, which can carry the submitted email, username or password (validation and duplicate-key errors embed
// them). It must now log only a structured, personal-data-free summary, as the student path does. Real Express
// app, real isolated QA database; failures are forced with test mocks.

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const harness = require('./support/test-harness');

const PREFIX = 'qar1l';
const DOMAIN = 'at2-qa-company.invalid';

let ctx;

async function purge() {
  const lower = new RegExp('^' + PREFIX);
  const users = await ctx.models.User.find({ username: lower }).select('_id').lean();
  const userIds = users.map(function (u) { return u._id; });

  await ctx.models.Company.deleteMany({ $or: [{ userId: { $in: userIds } }, { email: new RegExp('^' + PREFIX) }] });
  await ctx.models.User.deleteMany({ username: lower });
}

test.before(async function () {
  ctx = await harness.boot();
});

test.after(async function () {
  await purge();
  await harness.shutdown();
});

test.afterEach(async function () {
  test.mock.restoreAll();
  await purge();
});

function companyPayload() {
  const token = harness.uniqueToken(PREFIX);

  return {
    companyName: 'QA Company ' + token,
    username: token,
    email: token + '@' + DOMAIN,
    companyDomain: DOMAIN,
    password: 'qa-' + token + '-pw',
    confirmPassword: 'qa-' + token + '-pw'
  };
}

function register(payload) {
  return request(ctx.app).post('/api/auth/register/company').send(payload);
}

function captureLogs() {
  const lines = [];
  const take = function () { lines.push(Array.prototype.slice.call(arguments).map(function (a) { return typeof a === 'string' ? a : JSON.stringify(a); }).join(' ')); };
  test.mock.method(console, 'error', take);
  test.mock.method(console, 'log', take);
  test.mock.method(console, 'warn', take);
  return lines;
}

test('a validation failure while saving the company logs the failing field NAMES only, never the email, username or password', async function () {
  const lines = captureLogs();
  const payload = companyPayload();

  // What a Mongoose validation error looks like: its message embeds the submitted value.
  const failure = Object.assign(
    new Error('Company validation failed: email: Path `email` (`' + payload.email + '`) is invalid'),
    { name: 'ValidationError', errors: { email: { value: payload.email } } }
  );
  test.mock.method(ctx.models.Company, 'create', async function () { throw failure; });

  const res = await register(payload);

  assert.equal(res.status, 500);
  assert.equal(res.body.error, 'Registration failed. Please try again.');

  const entries = lines.filter(function (line) { return line.indexOf('"event":"registration_failed"') !== -1; }).map(JSON.parse);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].type, 'company');
  assert.deepEqual(entries[0].error, { name: 'ValidationError', paths: ['email'] });

  const everything = lines.join('\n');
  assert.ok(everything.indexOf(payload.email) === -1, 'the email is not logged');
  assert.ok(everything.indexOf(payload.username) === -1, 'the username is not logged');
  assert.ok(everything.indexOf(payload.password) === -1, 'the password is not logged');
  assert.ok(everything.indexOf('Register company error') === -1, 'the old whole-error log line is gone');
});

test('a non-validation failure logs its name and code and no request data', async function () {
  const lines = captureLogs();
  const payload = companyPayload();

  test.mock.method(ctx.models.User, 'create', async function () { throw Object.assign(new Error('socket closed'), { name: 'MongoNetworkError', code: 6 }); });

  const res = await register(payload);

  assert.equal(res.status, 500);

  const entry = JSON.parse(lines.find(function (line) { return line.indexOf('"event":"registration_failed"') !== -1; }));
  assert.equal(entry.error.name, 'MongoNetworkError');
  assert.equal(entry.error.code, 6);
  assert.ok(lines.join('\n').indexOf(payload.email) === -1);
});

test('invalid input is still answered 400 with the validation message and is not logged as a failure', async function () {
  const lines = captureLogs();
  const payload = companyPayload();
  payload.confirmPassword = 'does-not-match';

  const res = await register(payload);

  assert.equal(res.status, 400);
  assert.ok(typeof res.body.error === 'string' && res.body.error.length > 0);
  assert.equal(lines.filter(function (line) { return line.indexOf('registration_failed') !== -1; }).length, 0);
});
