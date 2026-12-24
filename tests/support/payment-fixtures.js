'use strict';

// Fixtures for the add-on / pay-per-job payment tests. Everything is created in the isolated QA
// database and removed by purgeAll(). Direct database writes are limited to states the API cannot
// reach (an admin-made catalogue, a restricted plan, an approved job); they are listed in the
// QA setup notes.

const request = require('supertest');
const bcrypt = require('bcrypt');

const harness = require('./test-harness');

const NAME_PREFIX = 'QAG5 ';

const TYPES = {
  zone_addon: { createPath: '/api/payments/zone-addon/create-order', verifyPath: '/api/payments/zone-addon/verify' },
  jobs_addon: { createPath: '/api/payments/jobs-addon/create-order', verifyPath: '/api/payments/jobs-addon/verify' },
  pay_per_job: { createPath: '/api/payments/pay-per-job/create-order', verifyPath: '/api/payments/pay-per-job/verify' }
};

function loadExtraModels() {
  return {
    Addon: require('../../src/models/Addon'),
    Zone: require('../../src/models/Zone'),
    JobPosting: require('../../src/models/JobPosting'),
    PaymentRecord: require('../../src/models/PaymentRecord'),
    PayPerJobPurchase: require('../../src/models/PayPerJobPurchase'),
    SubscriptionAddon: require('../../src/models/SubscriptionAddon'),
    SubscriptionZone: require('../../src/models/SubscriptionZone'),
    OrderLock: require('../../src/models/OrderLock')
  };
}

function nameOf(label) {
  return NAME_PREFIX + label + ' ' + harness.uniqueToken('');
}

async function registerStudent(ctx, prefix) {
  const payload = harness.studentPayload(prefix);
  const reg = await request(ctx.app).post('/api/auth/register/student').send(payload);

  if (reg.status !== 201) {
    throw new Error('student fixture registration failed: ' + reg.status);
  }

  const login = await request(ctx.app).post('/api/auth/login').send({ username: payload.username, password: payload.password, userType: 'student' });

  if (login.status !== 200) {
    throw new Error('student fixture login failed: ' + login.status);
  }

  const student = await ctx.models.Student.findOne({ studentId: payload.studentId });
  return { token: login.body.token, student: student, payload: payload };
}

// Moves the student onto a paid plan that does NOT include every zone, so zone add-ons can be bought.
async function restrictToPaidPlan(ctx, student) {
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
  return plan;
}

async function makeApprovedJob(ctx) {
  const token = harness.uniqueToken('qag5');
  const user = await ctx.models.User.create({ username: token, passwordHash: await bcrypt.hash('x-' + token, 4), userType: 'company' });
  const company = await ctx.models.Company.create({ userId: user._id, name: 'QA Company ' + token, email: token + '@at2-qa-company.invalid', status: 'approved' });
  const X = loadExtraModels();

  return X.JobPosting.create({
    companyId: company._id,
    title: nameOf('job'),
    description: 'QA job for payment tests',
    status: 'approved'
  });
}

// Builds everything one purchase type needs and returns helpers bound to it.
async function makeScenario(ctx, prefix, type) {
  const X = loadExtraModels();
  const spec = TYPES[type];
  const shared = {};

  if (type === 'jobs_addon') {
    shared.addon = await X.Addon.create({ name: nameOf('jobs addon'), type: 'jobs', priceINR: 300, priceUSD: 4, jobCreditCount: 5 });
  } else if (type === 'zone_addon') {
    shared.zone = await X.Zone.create({ name: nameOf('zone'), description: 'QA zone' });
    shared.addon = await X.Addon.create({ name: nameOf('zone addon'), type: 'zone', priceINR: 500, priceUSD: 6, zoneCount: 1 });
  } else {
    shared.job = await makeApprovedJob(ctx);
  }

  async function newBuyer() {
    const buyer = await registerStudent(ctx, prefix);

    if (type === 'zone_addon') {
      await restrictToPaidPlan(ctx, buyer.student);
    }

    return buyer;
  }

  function bodyFor() {
    if (type === 'jobs_addon') {
      return { addonId: String(shared.addon._id), currency: 'INR' };
    }

    if (type === 'zone_addon') {
      return { addonId: String(shared.addon._id), zoneIds: [String(shared.zone._id)], currency: 'INR' };
    }

    return { jobId: String(shared.job._id), currency: 'INR' };
  }

  function placeOrder(buyer, bodyOverrides) {
    return request(ctx.app)
      .post(spec.createPath)
      .set({ Authorization: 'Bearer ' + buyer.token })
      .send(Object.assign(bodyFor(), bodyOverrides || {}));
  }

  function verify(buyer, orderId, paymentId, signature, extraBody) {
    return request(ctx.app)
      .post(spec.verifyPath)
      .set({ Authorization: 'Bearer ' + buyer.token })
      .send(Object.assign({ razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature }, extraBody || {}));
  }

  // How much entitlement this buyer holds for the purchased item (must change by exactly 1 per
  // fulfilled payment, and by 0 for anything unsuccessful).
  async function entitlement(buyer) {
    const fresh = await ctx.models.Student.findById(buyer.student._id).lean();

    if (type === 'pay_per_job') {
      return {
        completedPurchases: await X.PayPerJobPurchase.countDocuments({ studentId: buyer.student._id, jobPostingId: shared.job._id, status: 'completed' })
      };
    }

    const rows = await X.SubscriptionAddon.find({ subscriptionId: fresh.currentSubscriptionId, addonId: shared.addon._id }).lean();
    const quantity = rows.reduce(function (sum, row) { return sum + row.quantity; }, 0);
    const ledger = rows.reduce(function (sum, row) { return sum + (row.paymentRecordIds || []).length; }, 0);
    const result = { quantity: quantity, ledgerEntries: ledger };

    if (type === 'zone_addon') {
      result.zoneRows = await X.SubscriptionZone.countDocuments({ subscriptionId: fresh.currentSubscriptionId, zoneId: shared.zone._id });
    }

    return result;
  }

  return {
    type: type,
    spec: spec,
    shared: shared,
    newBuyer: newBuyer,
    bodyFor: bodyFor,
    placeOrder: placeOrder,
    verify: verify,
    entitlement: entitlement,
    keyFor: function (buyer) {
      return require('../../src/services/orderLockService').buildPurchaseKey({
        studentId: buyer.student._id,
        purchaseType: type,
        addonId: shared.addon && shared.addon._id,
        zoneIds: shared.zone ? [shared.zone._id] : [],
        jobPostingId: shared.job && shared.job._id
      });
    },
    records: function (buyer) {
      return X.PaymentRecord.find({ studentId: buyer.student._id, purchaseType: type }).sort({ createdAt: 1 }).lean();
    }
  };
}

async function purgeAll(ctx, prefix) {
  const X = loadExtraModels();
  const students = await ctx.models.Student.find({ studentId: new RegExp('^' + prefix.toUpperCase()) }).select('_id currentSubscriptionId').lean();
  const studentIds = students.map(function (s) { return s._id; });
  const subs = await ctx.models.ActiveSubscription.find({ studentId: { $in: studentIds } }).select('_id').lean();
  const subIds = subs.map(function (s) { return s._id; });

  await X.PaymentRecord.deleteMany({ studentId: { $in: studentIds } });
  await X.PayPerJobPurchase.deleteMany({ studentId: { $in: studentIds } });
  await X.SubscriptionAddon.deleteMany({ subscriptionId: { $in: subIds } });
  await X.SubscriptionZone.deleteMany({ subscriptionId: { $in: subIds } });
  await X.OrderLock.collection.deleteMany({ studentId: { $in: studentIds } });

  const jobs = await X.JobPosting.find({ title: new RegExp('^' + NAME_PREFIX) }).select('companyId').lean();
  await X.JobPosting.deleteMany({ title: new RegExp('^' + NAME_PREFIX) });
  await ctx.models.Company.deleteMany({ _id: { $in: jobs.map(function (j) { return j.companyId; }) } });
  await X.Addon.deleteMany({ name: new RegExp('^' + NAME_PREFIX) });
  await X.Zone.deleteMany({ name: new RegExp('^' + NAME_PREFIX) });

  await harness.purgeByPrefix(ctx.models, prefix);
  await ctx.models.AvailableService.deleteMany({ name: new RegExp('^' + NAME_PREFIX) });
  await ctx.models.User.deleteMany({ username: new RegExp('^' + prefix) });
}

module.exports = {
  NAME_PREFIX: NAME_PREFIX,
  TYPES: TYPES,
  loadExtraModels: loadExtraModels,
  makeScenario: makeScenario,
  registerStudent: registerStudent,
  purgeAll: purgeAll
};
