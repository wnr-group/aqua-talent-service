'use strict';

// Database evidence CLI for the Playwright suite (AT2-QA-001). It runs the isolation guard first,
// so it can only ever read or write the isolated QA database, and prints exactly one JSON line.
//
// Commands (all read-only except create-admin and purge-prefix):
//   target                                   isolation facts (host, port, db name, container, server version)
//   registration <username> <studentId> <email>
//                                            how many User / Student / subscription records exist for one
//                                            registration attempt, plus the stored student fields
//   user-state <username>                    exists / userType / isActive
//   ids <username>                           the user id and (for students) the student document id
//   create-admin <username>                  creates a QA admin; the password comes from QA_ADMIN_PASSWORD
//   purge-prefix <prefix>                    removes the records whose username / studentId starts with prefix

const bcrypt = require('bcrypt');

const guard = require('./isolation-guard');

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function run(command, args, db, verified) {
  const users = db.collection('users');
  const students = db.collection('students');
  const subscriptions = db.collection('activesubscriptions');

  if (command === 'target') {
    const build = await db.admin().command({ buildInfo: 1 });
    return {
      host: verified.conn.host,
      port: Number(verified.conn.port),
      database: verified.conn.name,
      container: verified.container.id,
      image: verified.container.image,
      serverVersion: build.version,
      runId: verified.runId
    };
  }

  if (command === 'registration') {
    const username = args[0];
    const studentId = args[1];
    const email = String(args[2] || '').toLowerCase();

    const userDoc = await users.findOne({ username: username });
    const studentDocs = await students.find({ $or: [{ studentId: studentId }, { email: email }] }).toArray();
    const studentIds = studentDocs.map(function (s) { return s._id; });
    const subscriptionCount = studentIds.length ? await subscriptions.countDocuments({ studentId: { $in: studentIds } }) : 0;
    const student = studentDocs[0] || null;

    return {
      users: userDoc ? 1 : 0,
      students: studentDocs.length,
      subscriptions: subscriptionCount,
      user: userDoc ? { userType: userDoc.userType, isActive: userDoc.isActive } : null,
      student: student ? {
        fullName: student.fullName,
        email: student.email,
        studentId: student.studentId,
        isDGShipping: student.isDGShipping,
        profileLink: student.profileLink,
        subscriptionTier: student.subscriptionTier,
        hasCurrentSubscription: Boolean(student.currentSubscriptionId)
      } : null
    };
  }

  if (command === 'user-state') {
    const doc = await users.findOne({ username: args[0] });
    return doc ? { exists: true, userType: doc.userType, isActive: doc.isActive } : { exists: false };
  }

  if (command === 'ids') {
    const doc = await users.findOne({ username: args[0] });

    if (!doc) {
      return { exists: false };
    }

    const student = await students.findOne({ userId: doc._id });
    return { exists: true, userId: String(doc._id), studentDocId: student ? String(student._id) : null };
  }

  if (command === 'create-admin') {
    const password = process.env.QA_ADMIN_PASSWORD;

    if (!password || password.length < 12) {
      throw new Error('QA_ADMIN_PASSWORD must be set (12+ characters)');
    }

    const existing = await users.findOne({ username: args[0] });

    if (existing) {
      return { created: false };
    }

    await users.insertOne({
      username: args[0],
      passwordHash: await bcrypt.hash(password, 4),
      userType: 'admin',
      isActive: true,
      createdAt: new Date()
    });

    return { created: true };
  }

  if (command === 'purge-prefix') {
    const prefix = args[0];

    if (!prefix || prefix.length < 4) {
      throw new Error('refusing to purge with a prefix shorter than 4 characters');
    }

    const lower = new RegExp('^' + escapeRegex(prefix.toLowerCase()));
    const upper = new RegExp('^' + escapeRegex(prefix.toUpperCase()));
    const studentDocs = await students.find({ studentId: upper }).project({ _id: 1 }).toArray();
    const studentIds = studentDocs.map(function (s) { return s._id; });
    const userDocs = await users.find({ username: lower }).project({ _id: 1 }).toArray();
    const userIds = userDocs.map(function (u) { return u._id; });

    // Payment data created by the payment browser checks (records, add-on ledger, zones, pay-per-job purchases).
    if (studentIds.length) {
      const subDocs = await subscriptions.find({ studentId: { $in: studentIds } }).project({ _id: 1 }).toArray();
      const subIds = subDocs.map(function (s) { return s._id; });

      await db.collection('paymentrecords').deleteMany({ studentId: { $in: studentIds } });
      await db.collection('pay_per_job_purchases').deleteMany({ studentId: { $in: studentIds } });
      await db.collection('subscription_addons').deleteMany({ subscriptionId: { $in: subIds } });
      await db.collection('subscription_zones').deleteMany({ subscriptionId: { $in: subIds } });
    }

    const removedSubs = studentIds.length ? (await subscriptions.deleteMany({ studentId: { $in: studentIds } })).deletedCount : 0;
    const removedNotes = userIds.length ? (await db.collection('notifications').deleteMany({ recipientId: { $in: userIds } })).deletedCount : 0;
    // Fixture data created by this suite (zones, jobs, plans, companies, applications).
    const fixture = new RegExp('^' + escapeRegex(prefix.toUpperCase()));
    const removedApplications = studentIds.length ? (await db.collection('applications').deleteMany({ studentId: { $in: studentIds } })).deletedCount : 0;
    await db.collection('jobpostings').deleteMany({ title: fixture });
    await db.collection('zone_countries').deleteMany({ countryName: fixture });
    await db.collection('zones').deleteMany({ name: fixture });
    const fixturePlans = await db.collection('availableservices').find({ name: fixture }).project({ _id: 1 }).toArray();
    if (fixturePlans.length) {
      await db.collection('plan_zones').deleteMany({ planId: { $in: fixturePlans.map(function (p) { return p._id; }) } });
    }
    await db.collection('availableservices').deleteMany({ name: fixture });
    await db.collection('addons').deleteMany({ name: fixture });
    await db.collection('companies').deleteMany({ $or: [{ name: fixture }, { userId: { $in: userIds } }] });
    const removedStudents = (await students.deleteMany({ studentId: upper })).deletedCount;
    const removedUsers = (await users.deleteMany({ username: lower })).deletedCount;

    return {
      removedUsers: removedUsers,
      removedStudents: removedStudents,
      removedSubscriptions: removedSubs,
      removedNotifications: removedNotes,
      removedApplications: removedApplications
    };
  }

  // ---- fixtures for the AC-4.6 zone-lock browser test (direct DB writes, documented in the report) ----

  if (command === 'zoned-job-fixture') {
    const mongoose = require('mongoose');
    const label = String(args[0] || 'fixture');
    const stamp = Date.now().toString(36);
    const companyUserId = new mongoose.Types.ObjectId();
    const companyId = new mongoose.Types.ObjectId();
    const zoneId = new mongoose.Types.ObjectId();
    const countryId = new mongoose.Types.ObjectId();
    const jobId = new mongoose.Types.ObjectId();
    const username = 'qae2e_co_' + stamp;
    const marker = 'QAE2E ' + label + ' ' + stamp;
    const description = 'RESTRICTED-DESCRIPTION ' + marker;
    const requirements = 'RESTRICTED-REQUIREMENTS ' + marker;

    await users.insertOne({ _id: companyUserId, username: username, passwordHash: await bcrypt.hash('qa-' + stamp + '-unused', 4), userType: 'company', isActive: true, createdAt: new Date() });
    await db.collection('companies').insertOne({ _id: companyId, userId: companyUserId, name: marker + ' Co', email: username + '@at2-qa-company.invalid', status: 'approved', createdAt: new Date() });
    await db.collection('zones').insertOne({ _id: zoneId, name: marker + ' zone', description: 'QA zone', createdAt: new Date() });
    await db.collection('zone_countries').insertOne({ _id: countryId, zoneId: zoneId, countryName: marker + ' land', createdAt: new Date() });
    await db.collection('jobpostings').insertOne({
      _id: jobId,
      companyId: companyId,
      title: marker + ' job',
      description: description,
      requirements: requirements,
      status: 'approved',
      countryId: countryId,
      createdAt: new Date()
    });

    return { jobId: String(jobId), zoneId: String(zoneId), zoneName: marker + ' zone', title: marker + ' job', description: description, requirements: requirements };
  }

  if (command === 'restrict-plan') {
    // Puts the student on a paid plan that does NOT include every zone.
    const user = await users.findOne({ username: args[0] });
    const student = user ? await students.findOne({ userId: user._id }) : null;

    if (!student) {
      throw new Error('student not found for restrict-plan');
    }

    const plan = await db.collection('availableservices').insertOne({
      name: 'QAE2E restricted plan ' + Date.now().toString(36),
      tier: 'paid',
      description: 'QA plan without all zones',
      maxApplications: 5,
      price: 10,
      priceINR: 10,
      priceUSD: 1,
      currency: 'USD',
      billingCycle: 'one-time',
      // Plans made through the admin portal always carry a features array; a plan without one makes the
      // student subscription page crash (recorded as a separate finding), so the fixture must include it.
      features: [],
      allZonesIncluded: false,
      isActive: true,
      createdAt: new Date()
    });

    await subscriptions.updateOne({ _id: student.currentSubscriptionId }, { $set: { serviceId: plan.insertedId, status: 'active' } });
    return { restricted: true, subscriptionId: String(student.currentSubscriptionId) };
  }

  if (command === 'plan-without-features') {
    // Regression fixture for the SubscriptionPage crash: an active plan with NO features field at all
    // (mode "missing") or with features explicitly null (mode "null").
    const mode = args[0] === 'null' ? 'null' : 'missing';
    const doc = {
      name: 'QAE2E no-features plan ' + mode + ' ' + Date.now().toString(36),
      tier: 'paid',
      description: 'QA plan stored without a features list',
      maxApplications: 7,
      price: 10,
      priceINR: 10,
      priceUSD: 1,
      currency: 'USD',
      billingCycle: 'one-time',
      allZonesIncluded: true,
      isActive: true,
      createdAt: new Date()
    };

    if (mode === 'null') {
      doc.features = null;
    }

    const inserted = await db.collection('availableservices').insertOne(doc);
    const stored = await db.collection('availableservices').findOne({ _id: inserted.insertedId });
    return { name: doc.name, hasFeaturesField: Object.prototype.hasOwnProperty.call(stored, 'features'), features: stored.features === undefined ? 'absent' : stored.features };
  }

  if (command === 'remove-plan') {
    const removed = await db.collection('availableservices').deleteMany({ name: String(args[0] || '') });
    return { removed: removed.deletedCount };
  }

  if (command === 'applications') {
    const user = await users.findOne({ username: args[0] });
    const student = user ? await students.findOne({ userId: user._id }) : null;
    const count = student ? await db.collection('applications').countDocuments({ studentId: student._id }) : 0;
    return { applications: count };
  }

  if (command === 'company-state') {
    const user = await users.findOne({ username: args[0] });
    const company = user ? await db.collection('companies').findOne({ userId: user._id }) : null;
    return {
      exists: Boolean(user),
      isActive: user ? user.isActive : null,
      companyStatus: company ? company.status : null,
      companyId: company ? String(company._id) : null
    };
  }

  // ---- generic read-only evidence queries (passwordHash is never returned) ----

  if (command === 'find' || command === 'count') {
    const mongoose = require('mongoose');
    const collection = String(args[0] || '');
    const allowed = ['users', 'students', 'companies', 'jobpostings', 'applications', 'activesubscriptions', 'availableservices', 'addons', 'paymentrecords', 'subscription_addons', 'subscription_zones', 'pay_per_job_purchases', 'zones', 'zone_countries', 'plan_zones'];

    if (allowed.indexOf(collection) === -1) {
      throw new Error('collection not allowed: ' + collection);
    }

    // Filter values written as {"$oid":"..."} become ObjectIds; everything else is passed through.
    const revive = function (value) {
      if (Array.isArray(value)) {
        return value.map(revive);
      }

      if (value && typeof value === 'object') {
        if (typeof value.$oid === 'string') {
          return new mongoose.Types.ObjectId(value.$oid);
        }

        const out = {};
        Object.keys(value).forEach(function (k) { out[k] = revive(value[k]); });
        return out;
      }

      return value;
    };

    const filter = revive(JSON.parse(args[1] || '{}'));

    if (command === 'count') {
      return { count: await db.collection(collection).countDocuments(filter) };
    }

    const docs = await db.collection(collection).find(filter, { projection: { passwordHash: 0 } }).limit(50).toArray();
    return { count: docs.length, docs: JSON.parse(JSON.stringify(docs)) };
  }

  if (command === 'set-payment-status') {
    // QA fixture for the "upgrade after refund" browser scenario: marks ONE payment record (by gateway order id)
    // refunded / paid / etc. The gateway is simulated, so this stands in for an operator recording the refund.
    const allowedStatus = ['pending', 'processing', 'paid', 'completed', 'failed', 'refunded', 'held'];

    if (!String(args[0] || '').startsWith('order_stub_') || allowedStatus.indexOf(args[1]) === -1) {
      throw new Error('set-payment-status needs a simulated order id (order_stub_*) and a valid status');
    }

    const changed = await db.collection('paymentrecords').updateOne({ razorpayOrderId: args[0] }, { $set: { status: args[1] } });
    return { matched: changed.matchedCount, modified: changed.modifiedCount };
  }

  if (command === 'set-resume') {
    // Fixture for the media deny-path test: gives a student a resume KEY (no file exists; S3 is not configured).
    const user = await users.findOne({ username: args[0] });

    if (!user || !String(args[1] || '').startsWith('student-resumes/')) {
      throw new Error('set-resume needs an existing user and a student-resumes/ key');
    }

    await students.updateOne({ userId: user._id }, { $set: { resumeUrl: args[1] } });
    return { set: true };
  }

  throw new Error('unknown command: ' + command);
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  const args = argv.slice(1);

  const verified = await guard.connectIsolated(guard.buildQaUri());

  try {
    const result = await run(command, args, verified.conn.db, verified);
    process.stdout.write(JSON.stringify({ ok: true, result: result }) + '\n');
  } finally {
    await verified.conn.close();
  }
}

main().catch(function (error) {
  process.stdout.write(JSON.stringify({ ok: false, error: error.message }) + '\n');
  process.exit(1);
});
