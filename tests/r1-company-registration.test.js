'use strict';

// R1 (assessment: docs/assessments/R1-company-registration-orphan.md): company registration must not leave an
// orphan User when the Company record cannot be saved, and a duplicate that races past the up-front checks must
// be answered with the same 409 messages. Real Express app, real isolated QA database. Failures are forced with
// test mocks, so this proves the server-side rule, not behaviour under a real database fault.

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const harness = require('./support/test-harness');

const PREFIX = 'qar1';
const GENERIC_FAILURE = 'Registration failed. Please try again.';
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

function companyPayload(overrides) {
  const token = harness.uniqueToken(PREFIX);

  return Object.assign({
    companyName: 'QA Company ' + token,
    username: token,
    email: token + '@' + DOMAIN,
    companyDomain: DOMAIN,
    password: 'qa-' + token + '-pw',
    confirmPassword: 'qa-' + token + '-pw'
  }, overrides || {});
}

function register(payload) {
  return request(ctx.app).post('/api/auth/register/company').send(payload);
}

function silenceLogs() {
  const calls = [];
  test.mock.method(console, 'error', function () { calls.push(Array.prototype.slice.call(arguments)); });
  test.mock.method(console, 'log', function () {});
  return calls;
}

async function counts(payload) {
  const user = await ctx.models.User.findOne({ username: payload.username }).lean();

  return {
    users: user ? 1 : 0,
    companies: await ctx.models.Company.countDocuments({ email: payload.email.toLowerCase() })
  };
}

function duplicateKeyError(field) {
  const keyPattern = {};
  keyPattern[field] = 1;
  return Object.assign(new Error('E11000 duplicate key error (forced)'), { code: 11000, keyPattern: keyPattern });
}

test('baseline: a valid registration creates one user and one pending company', async function () {
  const payload = companyPayload();
  const res = await register(payload);

  assert.equal(res.status, 201);
  assert.deepEqual(await counts(payload), { users: 1, companies: 1 });

  const company = await ctx.models.Company.findOne({ email: payload.email.toLowerCase() }).lean();
  assert.equal(company.status, 'pending');
});

test('forced failure while saving the Company: generic 500, NO orphan user, and the same data registers once the failure is gone', async function () {
  const logs = silenceLogs();
  const payload = companyPayload();

  test.mock.method(ctx.models.Company, 'create', async function () { throw new Error('forced company failure'); });
  const failed = await register(payload);

  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body, { error: GENERIC_FAILURE });
  assert.deepEqual(await counts(payload), { users: 0, companies: 0 }, 'the user must not stay behind as an orphan');

  const serialised = JSON.stringify(logs);
  assert.ok(serialised.indexOf(payload.password) === -1, 'password must not be logged');

  test.mock.restoreAll();
  silenceLogs();
  const retried = await register(payload);

  assert.equal(retried.status, 201, 'the username must not stay taken by an orphan');
  assert.deepEqual(await counts(payload), { users: 1, companies: 1 });
});

test('a duplicate email that races past the up-front check: 409 "Email already registered" and no orphan user', async function () {
  silenceLogs();
  const payload = companyPayload();

  test.mock.method(ctx.models.Company, 'create', async function () { throw duplicateKeyError('email'); });
  const res = await register(payload);

  assert.equal(res.status, 409);
  assert.deepEqual(res.body, { error: 'Email already registered' });
  assert.deepEqual(await counts(payload), { users: 0, companies: 0 });
});

test('a duplicate username that races past the up-front check: 409 "Username already taken" and nothing created', async function () {
  silenceLogs();
  const payload = companyPayload();

  test.mock.method(ctx.models.User, 'create', async function () { throw duplicateKeyError('username'); });
  const res = await register(payload);

  assert.equal(res.status, 409);
  assert.deepEqual(res.body, { error: 'Username already taken' });
  assert.deepEqual(await counts(payload), { users: 0, companies: 0 });
});

test('a failed cleanup is observable and never hides the original failure', async function () {
  const logs = silenceLogs();
  const payload = companyPayload();

  test.mock.method(ctx.models.Company, 'create', async function () { throw new Error('forced company failure'); });
  test.mock.method(ctx.models.User, 'deleteOne', async function () { throw new Error('forced cleanup failure'); });

  const res = await register(payload);

  assert.equal(res.status, 500);
  assert.deepEqual(res.body, { error: GENERIC_FAILURE });

  const lines = logs.map(function (args) { return args.map(String).join(' '); });
  assert.ok(lines.some(function (l) { return l.indexOf('registration_cleanup_failed') !== -1 && l.indexOf('company') !== -1; }), 'cleanup failure is logged');

  const all = lines.join('\n');
  assert.ok(all.indexOf(payload.password) === -1);
  assert.ok(all.indexOf(payload.email) === -1);

  test.mock.restoreAll();
  await ctx.models.User.deleteMany({ username: payload.username });
});

test('real race: two registrations with different usernames but the same email leave exactly one user and one company', async function () {
  silenceLogs();
  const shared = harness.uniqueToken(PREFIX) + '@' + DOMAIN;
  const a = companyPayload({ email: shared });
  const b = companyPayload({ email: shared });

  const results = await Promise.all([register(a), register(b)]);
  const statuses = results.map(function (r) { return r.status; }).sort();

  assert.deepEqual(statuses, [201, 409], 'exactly one wins, the other is told the email is taken');

  const users = await ctx.models.User.countDocuments({ username: { $in: [a.username, b.username] } });
  const companies = await ctx.models.Company.countDocuments({ email: shared.toLowerCase() });

  assert.equal(companies, 1);
  assert.equal(users, 1, 'the loser must not leave an orphan user');
});

test('existing behaviour kept: the up-front checks still answer 409 for a taken username and a taken email', async function () {
  const first = companyPayload();
  assert.equal((await register(first)).status, 201);

  const sameUsername = await register(companyPayload({ username: first.username }));
  assert.equal(sameUsername.status, 409);
  assert.deepEqual(sameUsername.body, { error: 'Username already taken' });

  const sameEmail = await register(companyPayload({ email: first.email }));
  assert.equal(sameEmail.status, 409);
  assert.deepEqual(sameEmail.body, { error: 'Email already registered' });
});

test('database-level unique indexes are preserved (they are the real race guard)', async function () {
  function uniqueOn(indexes, field) {
    return indexes.some(function (ix) { return ix.unique === true && ix.key && ix.key[field] === 1 && Object.keys(ix.key).length === 1; });
  }

  assert.ok(uniqueOn(await ctx.models.User.collection.indexes(), 'username'), 'users.username unique index');
  assert.ok(uniqueOn(await ctx.models.Company.collection.indexes(), 'email'), 'companies.email unique index');
  assert.ok(uniqueOn(await ctx.models.Company.collection.indexes(), 'userId'), 'companies.userId unique index');
});
