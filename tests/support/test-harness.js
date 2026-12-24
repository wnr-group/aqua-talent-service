'use strict';

// Shared harness for in-process API tests. It runs the isolation guard first, applies the explicit
// QA environment, connects the default mongoose connection to the isolated QA database only, and
// then loads the real Express app. Nothing outside the QA database can be reached.

const crypto = require('crypto');

const cfg = require('./qa-config');
const guard = require('./isolation-guard');
const qaEnv = require('./qa-env');

let booted = null;

const escapeRegex = function (value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
};

async function boot() {
  if (booted) {
    return booted;
  }

  const uri = guard.buildQaUri();
  const verified = await guard.connectIsolated(uri);
  await verified.conn.close();

  qaEnv.applyQaEnv(uri);

  const mongoose = require('mongoose');
  await mongoose.connect(process.env.MONGODB_URI);

  const conn = mongoose.connection;

  if (conn.name !== cfg.DB_NAME || conn.host !== cfg.DB_HOST || Number(conn.port) !== cfg.DB_PORT) {
    throw new Error('Test harness connected to an unexpected target: ' + conn.host + ':' + conn.port + '/' + conn.name);
  }

  const models = {
    User: require('../../src/models/User'),
    Student: require('../../src/models/Student'),
    Company: require('../../src/models/Company'),
    ActiveSubscription: require('../../src/models/ActiveSubscription'),
    AvailableService: require('../../src/models/AvailableService')
  };

  // Build the declared indexes (unique constraints are part of what the tests rely on).
  await Promise.all(Object.keys(models).map(function (name) { return models[name].init(); }));

  const app = require('../../src/app');

  booted = { app: app, mongoose: mongoose, models: models };
  return booted;
}

async function shutdown() {
  if (booted) {
    await booted.mongoose.disconnect();
    booted = null;
  }
}

let counter = 0;

// Short, unique, lowercase token. Every record a test creates carries the test's prefix so that
// cleanup can be scoped to exactly those records.
function uniqueToken(prefix) {
  counter += 1;
  return (prefix + crypto.randomBytes(3).toString('hex') + counter.toString(36)).toLowerCase();
}

function studentPayload(prefix, overrides) {
  const token = uniqueToken(prefix);

  return Object.assign({
    fullName: 'QA Student ' + token,
    username: token,
    email: token + '@at2-qa.invalid',
    password: crypto.randomBytes(9).toString('hex'),
    studentId: token.toUpperCase(),
    isDGShipping: 'no',
    profileLink: ''
  }, overrides || {});
}

// Counts the records that belong to one registration attempt (by its identifiers).
async function snapshot(models, ids) {
  const users = await models.User.countDocuments({ username: ids.username });
  const studentFilter = { $or: [{ studentId: ids.studentId }, { email: String(ids.email).toLowerCase() }] };
  const students = await models.Student.find(studentFilter).select('_id userId').lean();
  const subscriptions = students.length
    ? await models.ActiveSubscription.countDocuments({ studentId: { $in: students.map(function (s) { return s._id; }) } })
    : 0;

  return { users: users, students: students.length, subscriptions: subscriptions };
}

// Removes only the records whose identifiers start with the given prefix, including the
// notifications those users received (applications and registrations create them).
async function purgeByPrefix(models, prefix) {
  const lower = new RegExp('^' + escapeRegex(prefix.toLowerCase()));
  const upper = new RegExp('^' + escapeRegex(prefix.toUpperCase()));
  const Notification = require('../../src/models/Notification');

  const students = await models.Student.find({ studentId: upper }).select('_id').lean();
  const studentIds = students.map(function (s) { return s._id; });
  const users = await models.User.find({ username: lower }).select('_id').lean();
  const userIds = users.map(function (u) { return u._id; });

  if (studentIds.length) {
    await models.ActiveSubscription.deleteMany({ studentId: { $in: studentIds } });
  }

  if (userIds.length) {
    await Notification.deleteMany({ recipientId: { $in: userIds } });
  }

  await models.Student.deleteMany({ studentId: upper });
  await models.User.deleteMany({ username: lower });
}

module.exports = {
  boot: boot,
  shutdown: shutdown,
  uniqueToken: uniqueToken,
  studentPayload: studentPayload,
  snapshot: snapshot,
  purgeByPrefix: purgeByPrefix
};
