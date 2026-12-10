'use strict';

// getJob fail-open fix (separate from G4, which covers applyToJob): when a student's zone access
// cannot be verified, the job detail endpoint must not return restricted job data (description and
// requirements) and must answer 503. Real Express app and isolated QA database; the lookup failure
// is injected one level below canAccessJob.

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const bcrypt = require('bcrypt');

const harness = require('./support/test-harness');

const PREFIX = 'qagj';
const RETRY_MESSAGE = 'We could not verify access to this job right now. Please try again shortly.';
const SECRET_DESCRIPTION = 'RESTRICTED-DESCRIPTION-DO-NOT-LEAK';
const SECRET_REQUIREMENTS = 'RESTRICTED-REQUIREMENTS-DO-NOT-LEAK';

let ctx;
let M;

function nameOf(label) {
  return 'QAGJ ' + label + ' ' + harness.uniqueToken('');
}

async function purgeAll() {
  const students = await ctx.models.Student.find({ studentId: new RegExp('^' + PREFIX.toUpperCase()) }).select('_id').lean();
  const studentIds = students.map(function (s) { return s._id; });
  const jobs = await M.JobPosting.find({ title: /^QAGJ / }).select('_id').lean();
  const jobIds = jobs.map(function (j) { return j._id; });
  const subs = await ctx.models.ActiveSubscription.find({ studentId: { $in: studentIds } }).select('_id').lean();
  const subIds = subs.map(function (s) { return s._id; });

  await M.Application.deleteMany({ $or: [{ studentId: { $in: studentIds } }, { jobPostingId: { $in: jobIds } }] });
  await M.SubscriptionZone.deleteMany({ subscriptionId: { $in: subIds } });
  await M.JobPosting.deleteMany({ _id: { $in: jobIds } });
  await M.ZoneCountry.deleteMany({ countryName: /^QAGJ / });
  await M.Zone.deleteMany({ name: /^QAGJ / });

  const users = await ctx.models.User.find({ username: new RegExp('^' + PREFIX) }).select('_id').lean();
  await ctx.models.Company.deleteMany({ userId: { $in: users.map(function (u) { return u._id; }) } });
  await harness.purgeByPrefix(ctx.models, PREFIX);
  await ctx.models.AvailableService.deleteMany({ name: /^QAGJ / });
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
    PayPerJobPurchase: require('../src/models/PayPerJobPurchase'),
    Addon: require('../src/models/Addon')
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
  assert.equal((await request(ctx.app).post('/api/auth/register/student').send(payload)).status, 201);
  const login = await request(ctx.app).post('/api/auth/login').send({ username: payload.username, password: payload.password, userType: 'student' });
  assert.equal(login.status, 200);
  const student = await ctx.models.Student.findOne({ studentId: payload.studentId });
  return { token: login.body.token, student: student };
}

async function makeZonedJob() {
  const token = harness.uniqueToken(PREFIX);
  const user = await ctx.models.User.create({ username: token, passwordHash: await bcrypt.hash('x-' + token, 4), userType: 'company' });
  const company = await ctx.models.Company.create({ userId: user._id, name: 'QA Company ' + token, email: token + '@at2-qa-company.invalid', status: 'approved' });
  const zone = await M.Zone.create({ name: nameOf('zone'), description: 'QA zone' });
  const country = await M.ZoneCountry.create({ zoneId: zone._id, countryName: nameOf('land') });
  const job = await M.JobPosting.create({
    companyId: company._id,
    title: nameOf('job'),
    description: SECRET_DESCRIPTION,
    requirements: SECRET_REQUIREMENTS,
    status: 'approved',
    countryId: country._id
  });
  return { zone: zone, job: job };
}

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
  await ctx.models.ActiveSubscription.updateOne({ _id: student.currentSubscriptionId }, { $set: { serviceId: plan._id, status: 'active' } });
  return student.currentSubscriptionId;
}

function getJob(jobId, token) {
  const req = request(ctx.app).get('/api/student/jobs/' + jobId);
  return token ? req.set({ Authorization: 'Bearer ' + token }) : req;
}

function silence() {
  test.mock.method(console, 'error', function () {});
  test.mock.method(console, 'log', function () {});
}

test('control: a zone-locked job hides description and requirements and shows the zone lock', async function () {
  const s = await makeStudent();
  const fx = await makeZonedJob();
  await restrictToPlan(s.student);

  const res = await getJob(fx.job._id, s.token);

  assert.equal(res.status, 200);
  assert.equal(res.body.isZoneLocked, true);
  assert.equal(res.body.description, null);
  assert.equal(res.body.requirements, null);
  assert.ok(JSON.stringify(res.body).indexOf(SECRET_DESCRIPTION) === -1);
});

test('control: with zone access the student sees the full job', async function () {
  const s = await makeStudent();
  const fx = await makeZonedJob();
  const subscriptionId = await restrictToPlan(s.student);
  await M.SubscriptionZone.create({ subscriptionId: subscriptionId, zoneId: fx.zone._id, source: 'addon' });

  const res = await getJob(fx.job._id, s.token);

  assert.equal(res.status, 200);
  assert.equal(res.body.isZoneLocked, false);
  assert.equal(res.body.description, SECRET_DESCRIPTION);
  assert.equal(res.body.requirements, SECRET_REQUIREMENTS);
});

test('lookup failure: 503 ZONE_CHECK_UNAVAILABLE and NO restricted job data in the response', async function () {
  silence();
  const s = await makeStudent();
  const fx = await makeZonedJob();
  await restrictToPlan(s.student);

  test.mock.method(M.PayPerJobPurchase, 'findOne', function () { throw new Error('forced zone lookup failure'); });

  const res = await getJob(fx.job._id, s.token);

  assert.equal(res.status, 503);
  assert.deepEqual(res.body, { error: RETRY_MESSAGE, code: 'ZONE_CHECK_UNAVAILABLE' });

  const serialised = JSON.stringify(res.body);
  assert.ok(serialised.indexOf(SECRET_DESCRIPTION) === -1, 'description must not leak');
  assert.ok(serialised.indexOf(SECRET_REQUIREMENTS) === -1, 'requirements must not leak');
  assert.ok(serialised.indexOf('forced') === -1, 'internal error text must not reach the client');
});

test('lookup failure also fails closed for a student whose plan includes all zones (access cannot be verified)', async function () {
  silence();
  const s = await makeStudent();
  const fx = await makeZonedJob();

  test.mock.method(M.PayPerJobPurchase, 'findOne', function () { throw new Error('forced zone lookup failure'); });

  const res = await getJob(fx.job._id, s.token);

  assert.equal(res.status, 503);
  assert.equal(res.body.code, 'ZONE_CHECK_UNAVAILABLE');
  assert.equal(res.body.description, undefined);
});

test('the failure is logged server-side', async function () {
  const lines = [];
  test.mock.method(console, 'error', function () { lines.push(Array.prototype.slice.call(arguments).map(String).join(' ')); });
  test.mock.method(console, 'log', function () {});
  const s = await makeStudent();
  const fx = await makeZonedJob();

  test.mock.method(M.PayPerJobPurchase, 'findOne', function () { throw new Error('forced zone lookup failure'); });
  await getJob(fx.job._id, s.token);

  assert.ok(lines.some(function (l) { return l.indexOf('Zone access check failed') !== -1; }));
});

test('recovery: once the lookup works again the same request returns the job normally', async function () {
  silence();
  const s = await makeStudent();
  const fx = await makeZonedJob();
  const failing = test.mock.method(M.PayPerJobPurchase, 'findOne', function () { throw new Error('forced zone lookup failure'); });

  assert.equal((await getJob(fx.job._id, s.token)).status, 503);

  failing.mock.restore();
  const res = await getJob(fx.job._id, s.token);

  assert.equal(res.status, 200);
  assert.equal(res.body.description, SECRET_DESCRIPTION);
});

test('unchanged: only the unlock OPTIONS failing keeps the safe behaviour (still locked, description hidden, no 503)', async function () {
  silence();
  const s = await makeStudent();
  const fx = await makeZonedJob();
  await restrictToPlan(s.student);

  const original = M.Addon.find.bind(M.Addon);
  test.mock.method(M.Addon, 'find', function (filter) {
    if (filter && filter.type === 'zone') {
      throw new Error('forced unlock-options failure');
    }

    return original.apply(null, arguments);
  });

  const res = await getJob(fx.job._id, s.token);

  assert.equal(res.status, 200);
  assert.equal(res.body.isZoneLocked, true);
  assert.equal(res.body.description, null);
  assert.equal(res.body.zoneLockReason, null);
});

test('unchanged: an anonymous visitor (no student, no zone check) still gets the public job view', async function () {
  const fx = await makeZonedJob();
  test.mock.method(M.PayPerJobPurchase, 'findOne', function () { throw new Error('must not be called for anonymous visitors'); });

  const res = await getJob(fx.job._id, null);

  assert.equal(res.status, 200);
  assert.equal(res.body.title, fx.job.title);
});

test('unchanged: a student who already applied does not depend on the zone lookup', async function () {
  silence();
  const s = await makeStudent();
  const fx = await makeZonedJob();
  await M.Application.create({ studentId: s.student._id, jobPostingId: fx.job._id, status: 'pending' });
  test.mock.method(M.PayPerJobPurchase, 'findOne', function () { throw new Error('must not be called for applied students'); });

  const res = await getJob(fx.job._id, s.token);

  assert.equal(res.status, 200);
  assert.equal(res.body.accessSource, 'applied');
  assert.equal(res.body.hasApplied, true);
});
