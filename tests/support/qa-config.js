'use strict';

// Fixed identity of the disposable QA environment for AT2-QA-001. Nothing here is a secret.
// The guard in isolation-guard.js refuses to touch any database that does not match these values.
module.exports = Object.freeze({
  DB_HOST: '127.0.0.1',
  DB_PORT: 27018,
  DB_NAME: 'at2_qa_test',
  CONTAINER_NAME: 'at2-qa-mongo',
  CONTAINER_LABEL_KEY: 'purpose',
  CONTAINER_LABEL_VALUE: 'at2-qa-001',
  MARKER_COLLECTION: '__qa_isolation_marker',
  MARKER_ID: 'at2-qa-001',
  API_HOST: '127.0.0.1',
  API_PORT: 3001,
  PORTALS: Object.freeze({
    public: 5173,
    company: 5174,
    admin: 5175
  })
});
