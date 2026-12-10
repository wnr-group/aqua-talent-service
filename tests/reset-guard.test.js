'use strict';

// Pure unit test of scripts/resetGuard.js with synthetic URIs. It never connects to a database and
// never runs scripts/reset.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const { assertResetAllowed, ResetRefusedError } = require('../scripts/resetGuard');

const LOCAL = 'mongodb://127.0.0.1:27018/some_local_db';
const confirm = (name) => [`--confirm-db=${name}`];

const refused = (env, argv, pattern) =>
  assert.throws(() => assertResetAllowed(env, argv), (error) => {
    assert.ok(error instanceof ResetRefusedError);
    assert.match(error.message, pattern);
    return true;
  });

test('allows a confirmed loopback database and returns only host and name', () => {
  const result = assertResetAllowed({ MONGODB_URI: LOCAL }, confirm('some_local_db'));
  assert.deepEqual(result, { host: '127.0.0.1', dbName: 'some_local_db' });
});

test('allows localhost and development', () => {
  assert.doesNotThrow(() =>
    assertResetAllowed({ NODE_ENV: 'development', MONGODB_URI: 'mongodb://localhost:27017/dev' }, confirm('dev')));
});

test('refuses without the confirmation flag', () => {
  refused({ MONGODB_URI: LOCAL }, [], /--confirm-db=some_local_db/);
});

test('refuses a confirmation naming a different database', () => {
  refused({ MONGODB_URI: LOCAL }, confirm('other_db'), /--confirm-db=some_local_db/);
});

test('refuses NODE_ENV=production even when confirmed', () => {
  refused({ NODE_ENV: 'production', MONGODB_URI: LOCAL }, confirm('some_local_db'), /production/);
});

test('refuses hosted SRV clusters even when confirmed', () => {
  refused({ MONGODB_URI: 'mongodb+srv://user:secret@cluster0.example.mongodb.net/aqua' }, confirm('aqua'), /scheme/);
});

test('refuses a remote host even when confirmed', () => {
  refused({ MONGODB_URI: 'mongodb://db.example.com:27017/aqua' }, confirm('aqua'), /loopback/);
});

test('refuses multi-host replica-set URIs', () => {
  refused({ MONGODB_URI: 'mongodb://127.0.0.1:27017,10.0.0.5:27017/aqua' }, confirm('aqua'), /multi-host|loopback|parseable/);
});

test('refuses a missing, unparseable or database-less URI', () => {
  refused({}, confirm('x'), /not set/);
  refused({ MONGODB_URI: 'not a url' }, confirm('x'), /parseable/);
  refused({ MONGODB_URI: 'mongodb://127.0.0.1:27017' }, confirm('x'), /no database/);
});

test('the refusal message never contains the connection URI or its credentials', () => {
  assert.throws(
    () => assertResetAllowed({ MONGODB_URI: 'mongodb://admin:hunter2@db.example.com:27017/aqua' }, confirm('aqua')),
    (error) => {
      assert.doesNotMatch(error.message, /hunter2|admin:/);
      return true;
    }
  );
});
