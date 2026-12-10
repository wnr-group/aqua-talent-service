'use strict';

const crypto = require('crypto');

const cfg = require('./qa-config');

// Variables that must never leak into a QA backend from the parent shell or any .env file.
// They are removed first, then the explicit QA values below are applied.
const SCRUB_PREFIXES = ['AWS_', 'BUCKETEER_', 'MAILGUN_', 'RAZORPAY_'];
const SCRUB_EXACT = ['MONGODB_URI', 'TEST_EMAIL', 'JWT_SECRET'];

const scrub = (env) => {
  Object.keys(env).forEach((key) => {
    if (SCRUB_EXACT.indexOf(key) !== -1 || SCRUB_PREFIXES.some((p) => key.indexOf(p) === 0)) {
      delete env[key];
    }
  });
};

// Builds the full explicit environment for the QA backend. server.js is never used (it loads the
// service .env), so nothing outside this object configures the QA server.
//
// Payments: Razorpay variables are intentionally ABSENT. Until the project owner confirms test
// credentials, any payment endpoint answers with its configuration error and nothing can reach
// the gateway. S3 and email are likewise blank/disabled.
const buildQaEnv = (mongoUri) => {
  const origins = Object.keys(cfg.PORTALS).map((p) => 'http://localhost:' + cfg.PORTALS[p]);

  return {
    NODE_ENV: 'development',
    PORT: String(cfg.API_PORT),
    MONGODB_URI: mongoUri,
    JWT_SECRET: 'qa-' + crypto.randomBytes(24).toString('hex'),
    ALLOWED_ORIGINS: origins.join(','),
    ADMIN_EMAIL: 'admin@at2-qa.invalid',
    FRONTEND_URL: 'http://localhost:' + cfg.PORTALS.public,
    EMAIL_ENABLED: 'false'
  };
};

const applyQaEnv = (mongoUri) => {
  scrub(process.env);
  const env = buildQaEnv(mongoUri);
  Object.keys(env).forEach((key) => { process.env[key] = env[key]; });
  return env;
};

module.exports = { buildQaEnv, applyQaEnv, scrub };
