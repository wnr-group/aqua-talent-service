'use strict';

// G4 / AC-4.6: applying to a job must be refused when the student's zone access cannot be
// verified (fail closed), and normal zone restrictions must keep working. Real Express app and
// real isolated QA database; the lookup failure is injected one level below canAccessJob.

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const bcrypt = require('bcrypt');

const harness = require('./support/test-harness');

const PREFIX = 'qag4';
const RETRY_MESSAGE = 'We could not verify access to this job right now. Please try again shortly.';

let ctx;
let M;

function nameOf(label) {
  return 'QAG4 ' + label + ' ' + harness.uniqueToken('');
}

async function purgeAll() {
  const students = await ctx.models.Student.find({ studentId: new RegExp('^' + PREFIX.toUpperCase()) }).select('_id').lean();
  const studentIds = students.map(function (s) { return s._id; });
  const jobs = await M.JobPosting.find({ title: /^QAG4 / }).select('_id').lean();
  const jobIds = jobs.map(function (j) { return j._id; });
  const plans = await ctx.models.AvailableService.find({ name: /^QAG4 / }).select('_id').lean();
  const planIds = plans.map(function (p) { return p._id; });
  const subs = await ctx.models.ActiveSubscription.find({ studentId: { $in: studentIds } }).select('_id').lean();
  const subIds = subs.map(function (s) { return s._id; });

  await M.Application.deleteMany({ $or: [{ studentId: { $in: studentIds } }, { jobPostingId: { $in: jobIds } }] });
  await M.SubscriptionZone.deleteMany({ subscriptionId: { $in: subIds } });
  await M.JobPosting.deleteMany({ _id: { $in: jobIds } });
  await M.ZoneCountry.deleteMany({ countryName: /^QAG4 / });
  await M.Zone.deleteMany({ name: /^QAG4 / });

  const companyUsers = await ctx.models.User.find({ username: new RegExp('^' + PREFIX) }).select('_id').lean();
  await ctx.models.Company.deleteMany({ userId: { $in: companyUsers.map(function (u) { return u._id; }) } });

  await harness.purgeByPrefix(ctx.models, PREFIX);
  await ctx.models.AvailableService.deleteMany({ _id: { $in: planIds } });
  await ctx.models.User.deleteMany({ username: new RegExp('^' + PREFIX) });
}

test.before(async function () {
  ctx = await harness.boot();
  M = {
    Zone: require('../src/models/Zone'),
    ZoneCountry: require('../src/models/ZoneCountry'),
    JobPosting: require('../src/models/JobPosting'),
    Application: require('../src/models/Application'),
    SubscriptionZone: require('../src/models/SubscriptionZone'),
    PayPerJobPurchase: require('../src/models/PayPerJobPurchase')
  };
});

test.after(async function () {
  await purgeAll();
  await harness.shutdown();
});

test.afterEach(async function () {
  test.mock.restoreAll();
  await purgeAll();
});

async function makeStudent() {
  const payload = harness.studentPayload(PREFIX);
  const reg = await request(ctx.app).post('/api/auth/register/student').send(payload);
  assert.equal(reg.status, 201);
  const login = await request(ctx.app).post('/api/auth/login').send({ username: payload.username, password: payload.password, userType: 'student' });
  assert.equal(login.status, 200);
  const student = await ctx.models.Student.findOne({ studentId: payload.studentId });
  return { token: login.body.token, student: student };
}

// A zoned, approved job owned by a QA company (direct DB writes: there is no API to create zones
// or to put a job into a zone without admin tooling; this is logged in the test setup notes).
async function makeZonedJob() {
  const token = harness.uniqueToken(PREFIX);
  const user = await ctx.models.User.create({ username: token, passwordHash: await bcrypt.hash('x-' + token, 4), userType: 'company' });
  const company = await ctx.models.Company.create({ userId: user._id, name: 'QA Company ' + token, email: token + '@at2-qa-company.invalid', status: 'approved' });
  const zone = await M.Zone.create({ name: nameOf('zone'), description: 'QA zone' });
  const country = await M.ZoneCountry.create({ zoneId: zone._id, countryName: nameOf('land') });
  const job = await M.JobPosting.create({
    companyId: company._id,
    title: nameOf('job'),
    description: 'QA job for zone tests',
    status: 'approved',
    countryId: country._id
  });
  return { zone: zone, country: country, job: job };
}

// Moves the student to a paid plan that does NOT include all zones (direct DB write).
async function restrictToPlan(student) {
  const plan = await ctx.models.AvailableService.create({
    name: nameOf('plan'),
    tier: 'paid',
    description: 'QA plan without all zones',
    maxApplications: 5,
    price: 10,
    priceINR: 10,
    priceUSD: 1,
    allZonesIncluded: false,
    isActive: true
  });
  const sub = await ctx.models.ActiveSubscription.findById(student.currentSubscriptionId);
  await ctx.models.ActiveSubscription.updateOne({ _id: sub._id }, { $set: { serviceId: plan._id, status: 'active' } });
  return { plan: plan, subscriptionId: sub._id };
}

function apply(token, jobId) {
  return request(ctx.app).post('/api/student/jobs/' + jobId + '/apply').set({ Authorization: 'Bearer ' + token });
}

async function applicationState(studentDocId, subscriptionId) {
  const count = await M.Application.countDocuments({ studentId: studentDocId });
  const sub = await ctx.models.ActiveSubscription.findById(subscriptionId).lean();
  return { applications: count, applicationsUsed: sub.applicationsUsed };
}

test('normal zone restriction: a plan without the job zone is refused with zone-lock details; nothing created, quota unchanged', async function () {
  const s = await makeStudent();
  const fixture = await makeZonedJob();
  const restricted = await restrictToPlan(s.student);

  const before = await applicationState(s.student._id, restricted.subscriptionId);
  const res = await apply(s.token, fixture.job._id);

  assert.equal(res.status, 403);
  assert.equal(res.body.isZoneLocked, true);
  assert.equal(String(res.body.zoneLockReason.zone.id), String(fixture.zone._id));
  assert.deepEqual(await applicationState(s.student._id, restricted.subscriptionId), before);
});

test('zone access granted: the same student can apply once the zone is included (control)', async function () {
  const s = await makeStudent();
  const fixture = await makeZonedJob();
  const restricted = await restrictToPlan(s.student);

  await M.SubscriptionZone.create({ subscriptionId: restricted.subscriptionId, zoneId: fixture.zone._id, source: 'addon' });

  const res = await apply(s.token, fixture.job._id);
  assert.equal(res.status, 201);
  assert.equal((await applicationState(s.student._id, restricted.subscriptionId)).applications, 1);
});

test('lookup failure: 503 ZONE_CHECK_UNAVAILABLE with a generic message, no Application created, quota unchanged, nothing internal leaked', async function () {
  const s = await makeStudent();
  const fixture = await makeZonedJob();
  const restricted = await restrictToPlan(s.student);
  const logs = [];

  test.mock.method(console, 'error', function () { logs.push(Array.prototype.slice.call(arguments).map(String).join(' ')); });
  test.mock.method(console, 'log', function () {});
  test.mock.method(M.PayPerJobPurchase, 'findOne', function () { throw new Error('forced zone lookup failure'); });

  const before = await applicationState(s.student._id, restricted.subscriptionId);
  const res = await apply(s.token, fixture.job._id);

  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { error: RETRY_MESSAGE, code: 'ZONE_CHECK_UNAVAILABLE' });
  assert.ok(JSON.stringify(res.body).indexOf('forced') === -1, 'internal error text must not reach the client');
  assert.deepEqual(await applicationState(s.student._id, restricted.subscriptionId), before);
  assert.ok(logs.some(function (l) { return l.indexOf('forced zone lookup failure') !== -1 || l.indexOf('Zone access check failed') !== -1; }), 'failure must be logged server-side');
});

test('lookup failure also fails closed for a student whose plan includes all zones (access cannot be verified)', async function () {
  const s = await makeStudent();
  const fixture = await makeZonedJob();

  test.mock.method(console, 'error', function () {});
  test.mock.method(console, 'log', function () {});
  test.mock.method(M.PayPerJobPurchase, 'findOne', function () { throw new Error('forced zone lookup failure'); });

  const res = await apply(s.token, fixture.job._id);

  assert.equal(res.status, 503);
  assert.equal(res.body.code, 'ZONE_CHECK_UNAVAILABLE');
  assert.equal(await M.Application.countDocuments({ studentId: s.student._id }), 0);
});

test('retry after the lookup recovers succeeds (the failed attempt left no trace)', async function () {
  const s = await makeStudent();
  const fixture = await makeZonedJob();

  test.mock.method(console, 'error', function () {});
  test.mock.method(console, 'log', function () {});
  const failing = test.mock.method(M.PayPerJobPurchase, 'findOne', function () { throw new Error('forced zone lookup failure'); });

  assert.equal((await apply(s.token, fixture.job._id)).status, 503);

  failing.mock.restore();

  const retry = await apply(s.token, fixture.job._id);
  assert.equal(retry.status, 201);
  assert.equal(await M.Application.countDocuments({ studentId: s.student._id }), 1);
});
