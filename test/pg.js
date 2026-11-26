// Test PostgreSQL. One embedded cluster per `node --test` run (started by test/global-setup.js), or an existing
// server via BZ_TEST_PG_URL (postgres://user:pass@host:port — admin connection, database part ignored).
// Every test server gets its own database cloned from the migrated template "bz_template" (fast and isolated).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Client } = require('pg');

const ROOT = path.join(__dirname, '..');
const TEMPLATE = 'bz_template';
const ENV = 'BZ_TEST_PG_URL';

function withDb(url, name) { const u = new URL(url); u.pathname = `/${name}`; return u.toString(); }

async function admin(fn) {
  const c = new Client({ connectionString: withDb(process.env[ENV], 'postgres') });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

// Create (or rebuild) the migrated template database. Called once per run by the global setup.
async function prepareTemplate() {
  await admin(async (c) => {
    await c.query(`UPDATE pg_database SET datistemplate = false WHERE datname = '${TEMPLATE}'`).catch(() => {});
    await c.query(`DROP DATABASE IF EXISTS ${TEMPLATE} WITH (FORCE)`);
    await c.query(`CREATE DATABASE ${TEMPLATE}`);
  });
  // migrate with the app's own runner, in a child process so the app's db singleton stays untouched here
  const { execFileSync } = require('child_process');
  execFileSync(process.execPath, ['-e', `
    const db = require(${JSON.stringify(path.join(ROOT, 'src', 'db'))});
    (async () => { await db.open({ url: ${JSON.stringify(withDb(process.env[ENV], TEMPLATE))} }); await db.migrate({ log: () => {} }); await db.close(); })()
      .catch((e) => { console.error(e); process.exit(1); });`], { stdio: 'inherit' });
  await admin((c) => c.query(`UPDATE pg_database SET datistemplate = true WHERE datname = '${TEMPLATE}'`));
}

// A database for one test server. The name is remembered in <dataDir>/.test-db so restarting a server on the same
// dataDir (persistence tests) reuses the same data, exactly like the old SQLite file did.
async function databaseFor(dataDir) {
  if (!process.env[ENV]) throw new Error(`${ENV} no está definido: corre las pruebas con "npm test" (usa test/global-setup.js)`);
  const marker = path.join(dataDir, '.test-db');
  let name = null;
  try { name = fs.readFileSync(marker, 'utf8').trim(); } catch { /* new */ }
  if (!name) {
    name = `t_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;
    await admin((c) => c.query(`CREATE DATABASE ${name} TEMPLATE ${TEMPLATE}`));
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(marker, name);
  }
  return withDb(process.env[ENV], name);
}

async function dropDatabaseFor(dataDir) {
  let name = null;
  try { name = fs.readFileSync(path.join(dataDir, '.test-db'), 'utf8').trim(); } catch { return; }
  if (!/^t_\d+_[0-9a-f]+$/.test(name)) return;
  await admin((c) => c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)).catch(() => {});
}

module.exports = { ENV, TEMPLATE, prepareTemplate, databaseFor, dropDatabaseFor, withDb };
