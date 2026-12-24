'use strict';

// Safety gate for scripts/reset.js, which deletes every collection and re-seeds.
// It must be impossible to wipe a shared, hosted or production database by accident, so the
// target is checked BEFORE any connection is made, and the database URI is never printed.
//
// Allowed only when ALL of these hold:
//   - NODE_ENV is not "production"
//   - MONGODB_URI is a plain mongodb:// URI (no mongodb+srv, no multi-host replica sets)
//   - the host is loopback (localhost / 127.0.0.1 / ::1)
//   - the caller passes --confirm-db=<the exact database name> from the URI

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

class ResetRefusedError extends Error {
  constructor(message) {
    super(`RESET REFUSED: ${message}`);
    this.name = 'ResetRefusedError';
  }
}

const readConfirmedDb = (argv) => {
  const flag = argv.find((arg) => arg.startsWith('--confirm-db='));
  return flag ? flag.slice('--confirm-db='.length) : '';
};

/**
 * Throws ResetRefusedError unless it is safe to wipe the database named by env.MONGODB_URI.
 * Returns { host, dbName } for logging (never the URI, which can contain credentials).
 */
const assertResetAllowed = (env, argv) => {
  if (env.NODE_ENV === 'production') {
    throw new ResetRefusedError('NODE_ENV is "production".');
  }

  const uri = env.MONGODB_URI;

  if (!uri) {
    throw new ResetRefusedError('MONGODB_URI is not set.');
  }

  let parsed;

  try {
    parsed = new URL(uri);
  } catch {
    throw new ResetRefusedError('MONGODB_URI is not a parseable URL.');
  }

  if (parsed.protocol !== 'mongodb:') {
    throw new ResetRefusedError(`scheme must be mongodb:// (hosted/SRV clusters are never reset), got ${parsed.protocol}`);
  }

  if (uri.includes(',')) {
    throw new ResetRefusedError('multi-host URIs are not allowed.');
  }

  if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new ResetRefusedError(`host must be loopback (a local database), got ${parsed.hostname}.`);
  }

  const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, ''));

  if (!dbName) {
    throw new ResetRefusedError('the URI names no database.');
  }

  if (readConfirmedDb(argv) !== dbName) {
    throw new ResetRefusedError(
      `this wipes every collection in "${dbName}". Re-run with --confirm-db=${dbName} to confirm that exact database.`
    );
  }

  return { host: parsed.hostname, dbName };
};

module.exports = { assertResetAllowed, ResetRefusedError };
