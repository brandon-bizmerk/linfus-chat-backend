// node --test --test-global-setup=test/global-setup.js
// Starts one embedded PostgreSQL for the whole run (unless BZ_TEST_PG_URL points to an existing server) and builds
// the migrated template database. Each test file then clones its own database from it (test/pg.js).
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { ENV, prepareTemplate } = require('./pg');

let pg = null;
let dir = null;

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

async function globalSetup() {
  if (!process.env[ENV]) {
    const EmbeddedPostgres = require('embedded-postgres').default;
    dir = path.join(__dirname, '..', 'tmp', 'pg-tests', `run-${process.pid}`);
    fs.rmSync(dir, { recursive: true, force: true });
    const port = await freePort();
    const password = crypto.randomBytes(12).toString('hex');
    pg = new EmbeddedPostgres({ databaseDir: dir, user: 'postgres', password, port, persistent: false,
      initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {}, onError: () => {},
      postgresFlags: ['-c', 'max_connections=400', '-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off'] });
    await pg.initialise();
    await pg.start();
    process.env[ENV] = `postgres://postgres:${password}@127.0.0.1:${port}/postgres`;
  }
  await prepareTemplate();
}

async function globalTeardown() {
  if (pg) { try { await pg.stop(); } catch { /* ignore */ } }
  if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
}

module.exports = { globalSetup, globalTeardown };
