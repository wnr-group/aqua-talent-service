'use strict';

const crypto = require('crypto');
const { execFileSync } = require('child_process');
const mongoose = require('mongoose');

const cfg = require('./qa-config');

class IsolationError extends Error {
  constructor(message) {
    super('DB ISOLATION CHECK FAILED: ' + message);
    this.name = 'IsolationError';
  }
}

// Layer 1: the URI itself. No SRV, a single host, loopback only, the QA port and the QA database.
const assertUriIsolated = (uri) => {
  let parsed;

  try {
    parsed = new URL(uri);
  } catch (error) {
    throw new IsolationError('MONGODB_URI is not a parseable URL');
  }

  if (parsed.protocol !== 'mongodb:') {
    throw new IsolationError('scheme must be mongodb:// (no SRV), got ' + parsed.protocol);
  }

  if (uri.indexOf(',') !== -1) {
    throw new IsolationError('multi-host URIs are not allowed');
  }

  if (parsed.hostname !== cfg.DB_HOST && parsed.hostname !== 'localhost') {
    throw new IsolationError('host must be loopback, got ' + parsed.hostname);
  }

  if (Number(parsed.port) !== cfg.DB_PORT) {
    throw new IsolationError('port must be ' + cfg.DB_PORT + ', got ' + (parsed.port || 'default'));
  }

  const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, ''));

  if (!dbName.endsWith('_test') || dbName !== cfg.DB_NAME) {
    throw new IsolationError('database name must be ' + cfg.DB_NAME + ', got ' + (dbName || '(none)'));
  }

  return { host: parsed.hostname, port: Number(parsed.port), dbName };
};

// Layer 2: the Docker container that owns the QA port is the disposable QA container.
const assertContainer = () => {
  let raw;

  try {
    raw = execFileSync('docker', ['inspect', cfg.CONTAINER_NAME, '--format', '{{json .}}'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (error) {
    throw new IsolationError('QA container "' + cfg.CONTAINER_NAME + '" cannot be inspected (is Docker running?)');
  }

  const info = JSON.parse(raw);
  const labels = (info.Config && info.Config.Labels) || {};
  const bindings = (info.NetworkSettings && info.NetworkSettings.Ports && info.NetworkSettings.Ports['27017/tcp']) || [];

  if (!info.State || info.State.Running !== true) {
    throw new IsolationError('QA container is not running');
  }

  if (labels[cfg.CONTAINER_LABEL_KEY] !== cfg.CONTAINER_LABEL_VALUE) {
    throw new IsolationError('QA container is missing label ' + cfg.CONTAINER_LABEL_KEY + '=' + cfg.CONTAINER_LABEL_VALUE);
  }

  const ok = bindings.some((b) => b.HostIp === cfg.DB_HOST && Number(b.HostPort) === cfg.DB_PORT);

  if (!ok) {
    throw new IsolationError('QA container port 27017 is not bound to ' + cfg.DB_HOST + ':' + cfg.DB_PORT);
  }

  return { image: info.Config.Image, id: String(info.Id).slice(0, 12) };
};

// Layer 3: ask the server itself, then require the QA marker. An empty database gets the marker
// created; a database that already has data but no marker is refused.
const assertServerAndMarker = async (conn) => {
  if (conn.name !== cfg.DB_NAME) {
    throw new IsolationError('connection reports database ' + conn.name);
  }

  if (conn.host !== cfg.DB_HOST || Number(conn.port) !== cfg.DB_PORT) {
    throw new IsolationError('connection reports ' + conn.host + ':' + conn.port);
  }

  const hello = await conn.db.admin().command({ hello: 1 });

  if (hello.setName) {
    throw new IsolationError('server is part of a replica set (' + hello.setName + '); expected the standalone QA server');
  }

  const markers = conn.db.collection(cfg.MARKER_COLLECTION);
  const existing = await markers.findOne({ _id: cfg.MARKER_ID });

  if (existing) {
    return { runId: existing.runId, created: false };
  }

  const collections = await conn.db.listCollections({}, { nameOnly: true }).toArray();

  if (collections.length > 0) {
    throw new IsolationError('database has ' + collections.length + ' collection(s) but no QA marker; refusing');
  }

  const doc = { _id: cfg.MARKER_ID, runId: crypto.randomUUID(), createdAt: new Date() };
  await markers.insertOne(doc);

  return { runId: doc.runId, created: true };
};

// Runs every layer and returns an open, verified connection. Call this again immediately before
// every destructive step. The caller closes the connection.
const connectIsolated = async (uri) => {
  const target = assertUriIsolated(uri);
  const container = assertContainer();
  const conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 8000 }).asPromise();

  try {
    const marker = await assertServerAndMarker(conn);
    return { conn, target, container, runId: marker.runId, markerCreated: marker.created };
  } catch (error) {
    await conn.close();
    throw error;
  }
};

const buildQaUri = () => 'mongodb://' + cfg.DB_HOST + ':' + cfg.DB_PORT + '/' + cfg.DB_NAME;

module.exports = {
  IsolationError,
  assertUriIsolated,
  assertContainer,
  assertServerAndMarker,
  connectIsolated,
  buildQaUri
};
