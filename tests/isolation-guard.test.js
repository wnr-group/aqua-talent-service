'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const guard = require('./support/isolation-guard');
const cfg = require('./support/qa-config');

const GOOD = 'mongodb://127.0.0.1:27018/at2_qa_test';

test('assertUriIsolated accepts exactly the QA URI (127.0.0.1 and localhost spellings)', () => {
  assert.deepEqual(guard.assertUriIsolated(GOOD), { host: '127.0.0.1', port: 27018, dbName: 'at2_qa_test' });
  assert.equal(guard.assertUriIsolated('mongodb://localhost:27018/at2_qa_test').host, 'localhost');
});

test('assertUriIsolated rejects every non-QA target', () => {
  const bad = {
    'srv scheme': 'mongodb+srv://127.0.0.1/at2_qa_test',
    'remote host': 'mongodb://db.example.com:27018/at2_qa_test',
    'default port': 'mongodb://127.0.0.1:27017/at2_qa_test',
    'other port': 'mongodb://127.0.0.1:27019/at2_qa_test',
    'no port': 'mongodb://127.0.0.1/at2_qa_test',
    'other db with _test suffix': 'mongodb://127.0.0.1:27018/other_test',
    'db without _test suffix': 'mongodb://127.0.0.1:27018/aquatalent',
    'no db name': 'mongodb://127.0.0.1:27018/',
    'multi host': 'mongodb://127.0.0.1:27018,10.0.0.5:27018/at2_qa_test',
    'not a url': 'not a url'
  };

  Object.keys(bad).forEach((label) => {
    assert.throws(() => guard.assertUriIsolated(bad[label]), guard.IsolationError, label);
  });
});

test('assertContainer verifies the labelled, loopback-bound, running QA container', () => {
  const info = guard.assertContainer();
  assert.match(info.image, /^mongo:8\.0/);
});

test('connectIsolated connects, confirms the server identity and finds or creates the QA marker', async () => {
  const result = await guard.connectIsolated(guard.buildQaUri());

  try {
    assert.equal(result.conn.name, cfg.DB_NAME);
    assert.equal(result.conn.host, cfg.DB_HOST);
    assert.equal(Number(result.conn.port), cfg.DB_PORT);
    assert.match(result.runId, /^[0-9a-f-]{36}$/);

    const marker = await result.conn.db.collection(cfg.MARKER_COLLECTION).findOne({ _id: cfg.MARKER_ID });
    assert.equal(marker.runId, result.runId);
  } finally {
    await result.conn.close();
  }
});

test('connectIsolated is stable across calls (same run id) and never accepts a wrong URI', async () => {
  const first = await guard.connectIsolated(guard.buildQaUri());
  await first.conn.close();
  const second = await guard.connectIsolated(guard.buildQaUri());
  await second.conn.close();
  assert.equal(first.runId, second.runId);
  assert.equal(second.markerCreated, false);

  await assert.rejects(() => guard.connectIsolated('mongodb://127.0.0.1:27017/at2_qa_test'), guard.IsolationError);
});

test('a connection to a different database name on the QA server is refused (no writes made)', async () => {
  const mongoose = require('mongoose');
  const other = await mongoose.createConnection('mongodb://127.0.0.1:27018/some_other_test').asPromise();

  try {
    await assert.rejects(() => guard.assertServerAndMarker(other), guard.IsolationError);
  } finally {
    await other.close();
  }
});

const fakeConn = (overrides) => {
  const base = {
    name: cfg.DB_NAME,
    host: cfg.DB_HOST,
    port: cfg.DB_PORT,
    hello: {},
    marker: null,
    collections: [],
    inserted: []
  };
  const state = Object.assign(base, overrides);

  return {
    state,
    name: state.name,
    host: state.host,
    port: state.port,
    db: {
      admin: () => ({ command: async () => state.hello }),
      collection: () => ({
        findOne: async () => state.marker,
        insertOne: async (doc) => { state.inserted.push(doc); }
      }),
      listCollections: () => ({ toArray: async () => state.collections })
    }
  };
};

test('marker layer: data without a marker is refused', async () => {
  const conn = fakeConn({ collections: [{ name: 'students' }] });
  await assert.rejects(() => guard.assertServerAndMarker(conn), /no QA marker/);
  assert.equal(conn.state.inserted.length, 0);
});

test('marker layer: an empty database gets a marker, an existing marker is reused', async () => {
  const fresh = fakeConn({});
  const created = await guard.assertServerAndMarker(fresh);
  assert.equal(created.created, true);
  assert.equal(fresh.state.inserted.length, 1);

  const reused = await guard.assertServerAndMarker(fakeConn({ marker: { _id: cfg.MARKER_ID, runId: 'abc' } }));
  assert.deepEqual(reused, { runId: 'abc', created: false });
});

test('server layer: a replica-set member and a wrong reported host or port are refused', async () => {
  await assert.rejects(() => guard.assertServerAndMarker(fakeConn({ hello: { setName: 'rs0' } })), /replica set/);
  await assert.rejects(() => guard.assertServerAndMarker(fakeConn({ host: 'db.example.com' })), guard.IsolationError);
  await assert.rejects(() => guard.assertServerAndMarker(fakeConn({ port: 27017 })), guard.IsolationError);
});
