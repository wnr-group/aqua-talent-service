'use strict';

// G3 / AC-3.3: account deactivation must be enforced on every protected request, using the SAME
// JWT the user already holds, and must be reversible by reactivation. Real Express app, real
// isolated QA database, real tokens from the real login endpoint.

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');

const harness = require('./support/test-harness');

const PREFIX = 'qag3';
const SUSPENDED_MESSAGE = 'Your account has been suspended. Please contact support@aquatalentz.com.';

let ctx;

async function purgeAll() {
  const users = await ctx.models.User.find({ username: new RegExp('^' + PREFIX) }).select('_id').lean();
  const ids = users.map(function (u) { return u._id; });

  if (ids.length) {
    await ctx.models.Company.deleteMany({ userId: { $in: ids } });
  }

  await harness.purgeByPrefix(ctx.models, PREFIX);
  await ctx.models.User.deleteMany({ username: new RegExp('^' + PREFIX) });
}

test.before(async function () {
  ctx = await harness.boot();
});

test.after(async function () {
  await purgeAll();
  await harness.shutdown();
});

test.afterEach(async function () {
  test.mock.restoreAll();
  await purgeAll();
});

async function login(username, password, userType) {
  const res = await request(ctx.app).post('/api/auth/login').send({ username: username, password: password, userType: userType });
  return res;
}

async function makeAdmin() {
  const token = harness.uniqueToken(PREFIX);
  const password = 'Pw-' + token + '-admin';
  const user = await ctx.models.User.create({
    username: token,
    passwordHash: await bcrypt.hash(password, 4),
    userType: 'admin'
  });
  const res = await login(token, password, 'admin');
  assert.equal(res.status, 200, 'admin login fixture');
  return { user: user, token: res.body.token };
}

async function makeStudent() {
  const payload = harness.studentPayload(PREFIX);
  const reg = await request(ctx.app).post('/api/auth/register/student').send(payload);
  assert.equal(reg.status, 201, 'student registration fixture');
  const res = await login(payload.username, payload.password, 'student');
  assert.equal(res.status, 200, 'student login fixture');
  const student = await ctx.models.Student.findOne({ studentId: payload.studentId });
  return { payload: payload, token: res.body.token, userId: student.userId, studentDocId: student._id, student: student };
}

async function makeCompany() {
  const token = harness.uniqueToken(PREFIX);
  const password = 'Pw-' + token + '-co';
  const user = await ctx.models.User.create({
    username: token,
    passwordHash: await bcrypt.hash(password, 4),
    userType: 'company'
  });
  const company = await ctx.models.Company.create({
    userId: user._id,
    name: 'QA Company ' + token,
    email: token + '@at2-qa-company.invalid',
    status: 'approved'
  });
  const res = await login(token, password, 'company');
  assert.equal(res.status, 200, 'company login fixture');
  return { username: token, password: password, token: res.body.token, userId: user._id, companyDocId: company._id };
}

function auth(token) {
  return { Authorization: 'Bearer ' + token };
}

function assertSuspended(res) {
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'ACCOUNT_SUSPENDED');
  assert.equal(res.body.message, SUSPENDED_MESSAGE);
  assert.equal(res.body.error, SUSPENDED_MESSAGE);
  assert.equal(res.body.success, false);
}

test('active student, company and admin keep normal access (no regression)', async function () {
  const admin = await makeAdmin();
  const student = await makeStudent();
  const company = await makeCompany();

  assert.equal((await request(ctx.app).get('/api/auth/me').set(auth(student.token))).status, 200);
  assert.equal((await request(ctx.app).get('/api/student/profile').set(auth(student.token))).status, 200);
  assert.equal((await request(ctx.app).get('/api/company/profile').set(auth(company.token))).status, 200);
  assert.equal((await request(ctx.app).get('/api/admin/students').set(auth(admin.token))).status, 200);
});

test('student: deactivated through the admin API, the SAME JWT is rejected on the next request (profile and getMe); reactivation restores it', async function () {
  const admin = await makeAdmin();
  const student = await makeStudent();

  assert.equal((await request(ctx.app).get('/api/student/profile').set(auth(student.token))).status, 200);

  const off = await request(ctx.app).patch('/api/admin/students/' + student.studentDocId + '/status').set(auth(admin.token)).send({ isActive: false });
  assert.equal(off.status, 200);

  assertSuspended(await request(ctx.app).get('/api/student/profile').set(auth(student.token)));
  assertSuspended(await request(ctx.app).get('/api/auth/me').set(auth(student.token)));

  const blockedLogin = await login(student.payload.username, student.payload.password, 'student');
  assert.equal(blockedLogin.status, 403, 'new login is also refused');
  assert.equal(blockedLogin.body.message, SUSPENDED_MESSAGE, 'middleware message must equal the login message');

  const on = await request(ctx.app).patch('/api/admin/students/' + student.studentDocId + '/status').set(auth(admin.token)).send({ isActive: true });
  assert.equal(on.status, 200);

  assert.equal((await request(ctx.app).get('/api/student/profile').set(auth(student.token))).status, 200, 'same JWT works again after reactivation');
  assert.equal((await request(ctx.app).get('/api/auth/me').set(auth(student.token))).status, 200);
});

test('company: deactivated through the admin API, the SAME JWT is rejected on the next request; reactivation restores it', async function () {
  const admin = await makeAdmin();
  const company = await makeCompany();

  assert.equal((await request(ctx.app).get('/api/company/profile').set(auth(company.token))).status, 200);

  const off = await request(ctx.app).patch('/api/admin/companies/' + company.companyDocId + '/status').set(auth(admin.token)).send({ isActive: false });
  assert.equal(off.status, 200);

  assertSuspended(await request(ctx.app).get('/api/company/profile').set(auth(company.token)));
  assertSuspended(await request(ctx.app).get('/api/auth/me').set(auth(company.token)));

  const on = await request(ctx.app).patch('/api/admin/companies/' + company.companyDocId + '/status').set(auth(admin.token)).send({ isActive: true });
  assert.equal(on.status, 200);
  assert.equal((await request(ctx.app).get('/api/company/profile').set(auth(company.token))).status, 200);
});

test('a token whose user no longer exists is rejected with 401 (protected route and getMe)', async function () {
  const student = await makeStudent();

  await ctx.models.ActiveSubscription.deleteMany({ studentId: student.studentDocId });
  await ctx.models.Student.deleteOne({ _id: student.studentDocId });
  await ctx.models.User.deleteOne({ _id: student.userId });

  assert.equal((await request(ctx.app).get('/api/auth/me').set(auth(student.token))).status, 401);
  assert.equal((await request(ctx.app).get('/api/student/profile').set(auth(student.token))).status, 401);
});

test('a token whose userType differs from the stored user is rejected with 401, not 403', async function () {
  const student = await makeStudent();
  const forged = jwt.sign({ userId: String(student.userId), userType: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });

  const res = await request(ctx.app).get('/api/admin/students').set(auth(forged));
  assert.equal(res.status, 401);

  const forgedCompany = jwt.sign({ userId: String(student.userId), userType: 'company' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  assert.equal((await request(ctx.app).get('/api/company/profile').set(auth(forgedCompany))).status, 401);
});

test('a token carrying a malformed user id is rejected with 401', async function () {
  const bad = jwt.sign({ userId: 'not-an-object-id', userType: 'student' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  assert.equal((await request(ctx.app).get('/api/auth/me').set(auth(bad))).status, 401);
});

test('a legacy user stored WITHOUT an isActive field is treated as active (default applies)', async function () {
  const id = new ctx.mongoose.Types.ObjectId();
  const username = harness.uniqueToken(PREFIX);

  await ctx.models.User.collection.insertOne({ _id: id, username: username, passwordHash: 'x', userType: 'student', createdAt: new Date() });

  const legacyToken = jwt.sign({ userId: String(id), userType: 'student' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const res = await request(ctx.app).get('/api/auth/me').set(auth(legacyToken));

  assert.equal(res.status, 200, 'a user without isActive must not be locked out');
  assert.equal(res.body.username, username);
});

test('optionalAuth: a suspended token is treated as anonymous (protected media refused) while public pages stay open', async function () {
  const admin = await makeAdmin();
  const student = await makeStudent();
  const key = 'student-resumes/' + PREFIX + '-' + String(student.studentDocId) + '.pdf';

  await ctx.models.Student.updateOne({ _id: student.studentDocId }, { $set: { resumeUrl: key } });

  const activeOwner = await request(ctx.app).get('/api/media/url').query({ key: key }).set(auth(student.token));
  assert.ok(activeOwner.status !== 401 && activeOwner.status !== 403,
    'the active owner passes authorization (any later failure is S3 not being configured), got ' + activeOwner.status);

  await request(ctx.app).patch('/api/admin/students/' + student.studentDocId + '/status').set(auth(admin.token)).send({ isActive: false });

  const suspendedOwner = await request(ctx.app).get('/api/media/url').query({ key: key }).set(auth(student.token));
  assert.equal(suspendedOwner.status, 401, 'a suspended token must behave as anonymous on protected media');

  const anonymous = await request(ctx.app).get('/api/media/url').query({ key: key });
  assert.equal(anonymous.status, 401);

  const publicJobs = await request(ctx.app).get('/api/student/jobs').set(auth(student.token));
  assert.equal(publicJobs.status, 200, 'public pages must stay accessible to a suspended token (as anonymous)');
});

test('optionalAuth: a token for a deleted user is anonymous, not an error', async function () {
  const student = await makeStudent();

  await ctx.models.ActiveSubscription.deleteMany({ studentId: student.studentDocId });
  await ctx.models.Student.deleteOne({ _id: student.studentDocId });
  await ctx.models.User.deleteOne({ _id: student.userId });

  assert.equal((await request(ctx.app).get('/api/student/jobs').set(auth(student.token))).status, 200);
});

test('a database failure while checking the account fails closed (no access, no crash)', async function () {
  const student = await makeStudent();

  test.mock.method(console, 'error', function () {});
  test.mock.method(ctx.models.User, 'findById', function () { throw new Error('forced lookup failure'); });

  const res = await request(ctx.app).get('/api/student/profile').set(auth(student.token));
  assert.ok(res.status === 500 || res.status === 503, 'must not grant access, got ' + res.status);
  assert.equal(res.body.error !== undefined, true);
});
