'use strict';

// G1 / AC-1.3 (with AC-1.1 login + profile equality): student registration consistency.
// Runs the real Express app in-process against the isolated QA database.

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const harness = require('./support/test-harness');

const PREFIX = 'qag1';
const GENERIC_FAILURE = 'Registration failed. Please try again.';

let ctx;

test.before(async function () {
  ctx = await harness.boot();
});

test.after(async function () {
  await harness.purgeByPrefix(ctx.models, PREFIX);
  await harness.shutdown();
});

test.afterEach(async function () {
  test.mock.restoreAll();
  await harness.purgeByPrefix(ctx.models, PREFIX);
});

function register(payload) {
  return request(ctx.app).post('/api/auth/register/student').send(payload);
}

function silenceLogs() {
  const calls = [];
  test.mock.method(console, 'error', function () { calls.push(Array.prototype.slice.call(arguments)); });
  test.mock.method(console, 'log', function () {});
  return calls;
}

test('success: creates User, Student and free subscription; the student can log in; saved data equals submitted data', async function () {
  const payload = harness.studentPayload(PREFIX, { profileLink: 'https://example.com/me' });
  const res = await register(payload);

  assert.equal(res.status, 201);
  assert.deepEqual(res.body, { success: true });

  const before = await harness.snapshot(ctx.models, payload);
  assert.deepEqual(before, { users: 1, students: 1, subscriptions: 1 });

  const student = await ctx.models.Student.findOne({ studentId: payload.studentId }).lean();
  assert.equal(student.fullName, payload.fullName);
  assert.equal(student.email, payload.email.toLowerCase());
  assert.equal(student.isDGShipping, 'no');
  assert.equal(student.profileLink, 'https://example.com/me');
  assert.equal(student.subscriptionTier, 'free');
  assert.ok(student.currentSubscriptionId, 'currentSubscriptionId must be linked');

  const login = await request(ctx.app).post('/api/auth/login').send({
    username: payload.username,
    password: payload.password,
    userType: 'student'
  });

  assert.equal(login.status, 200);
  assert.ok(login.body.token);
  assert.equal(login.body.user.student.email, payload.email.toLowerCase());
  assert.equal(login.body.user.student.fullName, payload.fullName);
});

test('duplicate username: 409 naming the field, nothing created for the new identifiers', async function () {
  const first = harness.studentPayload(PREFIX);
  assert.equal((await register(first)).status, 201);

  const second = harness.studentPayload(PREFIX, { username: first.username });
  const res = await register(second);

  assert.equal(res.status, 409);
  assert.equal(res.body.field, 'username');
  assert.match(res.body.error, /username/i);

  assert.equal(await ctx.models.Student.countDocuments({ studentId: second.studentId }), 0);
  assert.equal(await ctx.models.Student.countDocuments({ email: second.email }), 0);
  assert.equal(await ctx.models.User.countDocuments({ username: first.username }), 1);
});

test('duplicate email: 409 naming the field, no orphan User for the new username', async function () {
  const first = harness.studentPayload(PREFIX);
  assert.equal((await register(first)).status, 201);

  const second = harness.studentPayload(PREFIX, { email: first.email });
  const res = await register(second);

  assert.equal(res.status, 409);
  assert.equal(res.body.field, 'email');
  assert.match(res.body.error, /email/i);
  assert.equal(await ctx.models.User.countDocuments({ username: second.username }), 0);
  assert.equal(await ctx.models.Student.countDocuments({ studentId: second.studentId }), 0);
});

test('duplicate studentId: 409 naming the field and NO orphan User; retry with a corrected studentId succeeds', async function () {
  const first = harness.studentPayload(PREFIX);
  assert.equal((await register(first)).status, 201);

  const second = harness.studentPayload(PREFIX, { studentId: first.studentId });
  const res = await register(second);

  assert.equal(res.status, 409);
  assert.equal(res.body.field, 'studentId');
  assert.match(res.body.error, /student id/i);

  // The failure the audit found: the username must not stay consumed by an orphan User.
  assert.equal(await ctx.models.User.countDocuments({ username: second.username }), 0, 'orphan User left behind');
  assert.equal(await ctx.models.Student.countDocuments({ email: second.email }), 0);

  const retry = Object.assign({}, second, { studentId: harness.studentPayload(PREFIX).studentId });
  const retried = await register(retry);

  assert.equal(retried.status, 201, 'retry with the corrected studentId must succeed with the same username');
  assert.deepEqual(await harness.snapshot(ctx.models, retry), { users: 1, students: 1, subscriptions: 1 });
});

function expectFullCleanupAfterForcedFailure(label, installFailure) {
  test('forced failure ' + label + ': generic 500, every created record removed, retry succeeds', async function () {
    const logs = silenceLogs();
    const payload = harness.studentPayload(PREFIX);

    installFailure();
    const res = await register(payload);

    assert.equal(res.status, 500);
    assert.deepEqual(res.body, { error: GENERIC_FAILURE });
    assert.deepEqual(await harness.snapshot(ctx.models, payload), { users: 0, students: 0, subscriptions: 0 });

    const serialised = JSON.stringify(logs);
    assert.ok(serialised.indexOf(payload.password) === -1, 'password must not be logged');
    assert.ok(serialised.indexOf(payload.email) === -1, 'email must not be logged');

    test.mock.restoreAll();
    silenceLogs();
    const retried = await register(payload);

    assert.equal(retried.status, 201, 'the same data must register once the transient failure is gone');
    assert.deepEqual(await harness.snapshot(ctx.models, payload), { users: 1, students: 1, subscriptions: 1 });
  });
}

expectFullCleanupAfterForcedFailure('during Student creation', function () {
  test.mock.method(ctx.models.Student, 'create', async function () { throw new Error('forced student failure'); });
});

expectFullCleanupAfterForcedFailure('during free-subscription creation', function () {
  test.mock.method(ctx.models.ActiveSubscription, 'create', async function () { throw new Error('forced subscription failure'); });
});

expectFullCleanupAfterForcedFailure('during the final Student update', function () {
  test.mock.method(ctx.models.Student, 'findByIdAndUpdate', async function () { throw new Error('forced update failure'); });
});

test('cleanup failure is observable: original error and cleanup failure are both logged, without sensitive values', async function () {
  const logs = silenceLogs();
  const payload = harness.studentPayload(PREFIX);

  test.mock.method(ctx.models.Student, 'create', async function () { throw new Error('forced student failure'); });
  test.mock.method(ctx.models.User, 'deleteOne', async function () { throw new Error('forced cleanup failure'); });

  const res = await register(payload);
  assert.equal(res.status, 500);
  assert.deepEqual(res.body, { error: GENERIC_FAILURE });

  const lines = logs.map(function (args) { return args.map(String).join(' '); });
  assert.ok(lines.some(function (l) { return l.indexOf('registration_failed') !== -1; }), 'original failure must be logged');
  assert.ok(lines.some(function (l) { return l.indexOf('registration_cleanup_failed') !== -1; }), 'cleanup failure must be logged');

  const all = lines.join('\n');
  assert.ok(all.indexOf(payload.password) === -1);
  assert.ok(all.indexOf(payload.email) === -1);
});

test('database-level unique indexes are preserved (they are the real race guard)', async function () {
  function uniqueOn(indexes, field) {
    return indexes.some(function (ix) { return ix.unique === true && ix.key && ix.key[field] === 1 && Object.keys(ix.key).length === 1; });
  }

  const users = await ctx.models.User.collection.indexes();
  const students = await ctx.models.Student.collection.indexes();

  assert.ok(uniqueOn(users, 'username'), 'users.username unique index');
  assert.ok(uniqueOn(students, 'studentId'), 'students.studentId unique index');
  assert.ok(uniqueOn(students, 'email'), 'students.email unique index');
  assert.ok(uniqueOn(students, 'userId'), 'students.userId unique index');
});

async function raceTwoRegistrations(a, b) {
  const results = await Promise.all([register(a), register(b)]);
  return results.map(function (r) { return r.status; }).sort();
}

test('concurrent registrations with the same studentId: exactly one succeeds, the other gets 409, no orphan', async function () {
  silenceLogs();

  for (let round = 0; round < 6; round += 1) {
    const a = harness.studentPayload(PREFIX);
    const b = harness.studentPayload(PREFIX, { studentId: a.studentId });
    const statuses = await raceTwoRegistrations(a, b);

    assert.deepEqual(statuses, [201, 409], 'round ' + round + ' statuses ' + statuses.join(','));
    assert.equal(await ctx.models.Student.countDocuments({ studentId: a.studentId }), 1);

    const usersForPair = await ctx.models.User.countDocuments({ username: { $in: [a.username, b.username] } });
    assert.equal(usersForPair, 1, 'round ' + round + ': a losing request must not leave an orphan User');
  }
});

test('concurrent registrations with the same username: exactly one succeeds, the other gets 409, no orphan', async function () {
  silenceLogs();

  for (let round = 0; round < 6; round += 1) {
    const a = harness.studentPayload(PREFIX);
    const b = harness.studentPayload(PREFIX, { username: a.username });
    const statuses = await raceTwoRegistrations(a, b);

    assert.deepEqual(statuses, [201, 409], 'round ' + round + ' statuses ' + statuses.join(','));
    assert.equal(await ctx.models.User.countDocuments({ username: a.username }), 1);

    const studentsForPair = await ctx.models.Student.countDocuments({ studentId: { $in: [a.studentId, b.studentId] } });
    assert.equal(studentsForPair, 1, 'round ' + round + ': exactly one student record');
  }
});

test('concurrent registrations with the same email: exactly one succeeds, the other gets 409, no orphan', async function () {
  silenceLogs();

  for (let round = 0; round < 6; round += 1) {
    const a = harness.studentPayload(PREFIX);
    const b = harness.studentPayload(PREFIX, { email: a.email });
    const statuses = await raceTwoRegistrations(a, b);

    assert.deepEqual(statuses, [201, 409], 'round ' + round + ' statuses ' + statuses.join(','));
    assert.equal(await ctx.models.Student.countDocuments({ email: a.email }), 1);

    const usersForPair = await ctx.models.User.countDocuments({ username: { $in: [a.username, b.username] } });
    assert.equal(usersForPair, 1, 'round ' + round + ': a losing request must not leave an orphan User');
  }
});
