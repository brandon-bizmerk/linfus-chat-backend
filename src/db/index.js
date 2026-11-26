// PostgreSQL access layer (pg Pool). Every call is async: await db.get/all/run/exec/tx(...).
// - SQL keeps "?" placeholders (and :name / @name / $name with an object) — they are converted to $1, $2…
// - Values: booleans -> 0/1, objects/arrays -> JSON text (same shapes as before); BIGINT/NUMERIC come back as Number.
// - db.tx(async fn): one connection for the whole callback (found automatically through AsyncLocalStorage, so nested
//   db calls and nested tx() — savepoints — just work). Write transactions are serialised with an advisory lock,
//   like the single-writer model the app was built on, so check-then-write code keeps its guarantees.
// - Without DATABASE_URL (laptop / dev) an embedded PostgreSQL is started in DATA_DIR/pg (src/db/embedded.js).
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('node:async_hooks');
const pg = require('pg');

// BIGINT (int8), NUMERIC -> Number (epoch-ms timestamps and counters fit easily in a double)
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');
const WRITE_LOCK = 4242001; // pg_advisory_xact_lock key used by every transaction
const als = new AsyncLocalStorage();
let pool = null;
let url = null;
let embedded = null;

async function open({ url: dbUrl, dataDir, log = () => {} } = {}) {
  if (pool) return api;
  if (!dbUrl) {
    embedded = require('./embedded');
    dbUrl = await embedded.start(dataDir, { log });
  }
  url = dbUrl;
  pool = new pg.Pool({
    connectionString: dbUrl, max: Number(process.env.PG_POOL_MAX) || 20, idleTimeoutMillis: 30000,
    options: '-c lock_timeout=15s -c statement_timeout=60s -c client_encoding=UTF8',
  });
  pool.on('error', (e) => console.error('[db] idle client error:', e.message));
  await pool.query('SELECT 1');
  return api;
}

function raw() {
  if (!pool) throw new Error('Base de datos no inicializada');
  return pool;
}

// ---------------------------------------------------------------- SQL + params
// "?" and :name/@name/$name -> $n, skipping quoted strings, identifiers, comments and :: casts. Cached per (sql, mode).
const sqlCache = new Map();
function compile(sql, named) {
  const key = (named ? 'N' : 'P') + sql;
  const hit = sqlCache.get(key);
  if (hit) return hit;
  let out = ''; let n = 0; const names = [];
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" || ch === '"') { // quoted literal / identifier
      const end = sql.indexOf(ch, i + 1);
      const j = end < 0 ? sql.length : end;
      out += sql.slice(i, j + 1); i = j; continue;
    }
    if (ch === '-' && sql[i + 1] === '-') { const j = sql.indexOf('\n', i); const k = j < 0 ? sql.length : j; out += sql.slice(i, k); i = k - 1; continue; }
    if (ch === '?' ) { out += `$${++n}`; continue; }
    if (named && (ch === ':' || ch === '@' || ch === '$') && /[A-Za-z_]/.test(sql[i + 1] || '') && sql[i - 1] !== ':') {
      const m = /^[A-Za-z_]\w*/.exec(sql.slice(i + 1));
      let idx = names.indexOf(m[0]);
      if (idx < 0) { names.push(m[0]); idx = names.length - 1; }
      out += `$${idx + 1}`; i += m[0].length; continue;
    }
    out += ch;
  }
  const res = { text: out, names };
  sqlCache.set(key, res);
  if (sqlCache.size > 3000) sqlCache.delete(sqlCache.keys().next().value);
  return res;
}
function norm(v) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Uint8Array || Buffer.isBuffer(v)) return v;
  if (v instanceof PgArray) return v.values;
  if (v !== null && typeof v === 'object') return JSON.stringify(v);
  if (typeof v === 'bigint') return v.toString();
  return v;
}
function prepare(sql, params) {
  const isObj = params !== null && typeof params === 'object' && !Array.isArray(params) && !(params instanceof Uint8Array) && !(params instanceof PgArray);
  if (params === undefined) return { text: compile(sql, false).text, values: [] };
  if (isObj) {
    const c = compile(sql, true);
    return { text: c.text, values: c.names.map((k) => norm(params[k] !== undefined ? params[k] : params[`:${k}`])) };
  }
  const list = Array.isArray(params) ? params : [params];
  return { text: compile(sql, false).text, values: list.map(norm) };
}
// Pass a JS array as a real PostgreSQL array: WHERE id = ANY(?) with db.array(ids)
class PgArray { constructor(values) { this.values = values; } }
const array = (values) => new PgArray(Array.from(values || [], (v) => (v === undefined ? null : v)));

const plain = (row) => (row ? { ...row } : row);
function current() {
  const s = als.getStore();
  return s && !s.done ? s.client : raw();
}
async function query(sql, params) {
  const q = prepare(sql, params);
  try {
    return await current().query(q.text, q.values);
  } catch (e) {
    if (e && !e.sqlText) { e.sqlText = q.text.slice(0, 400); e.message = `${e.message} — SQL: ${q.text.replace(/\s+/g, ' ').slice(0, 200)}`; }
    throw e;
  }
}

const get = async (sql, params) => plain((await query(sql, params)).rows[0]);
const all = async (sql, params) => (await query(sql, params)).rows.map(plain);
const run = async (sql, params) => {
  const r = await query(sql, params);
  return { changes: r.rowCount || 0, rows: r.rows };
};
// Multi-statement SQL without parameters (migrations, maintenance).
const exec = async (sql) => { await current().query(sql); };

// ---------------------------------------------------------------- transactions
let spSeq = 0;
async function tx(fn) {
  const store = als.getStore();
  if (store && !store.done) { // nested: savepoint on the same connection
    const sp = `sp_${++spSeq}`;
    await store.client.query(`SAVEPOINT ${sp}`);
    try {
      const out = await fn();
      await store.client.query(`RELEASE SAVEPOINT ${sp}`);
      return out;
    } catch (e) {
      try { await store.client.query(`ROLLBACK TO SAVEPOINT ${sp}`); await store.client.query(`RELEASE SAVEPOINT ${sp}`); } catch { /* connection already failed */ }
      throw e;
    }
  }
  const client = await raw().connect();
  const ctx = { client, done: false, after: [] };
  let committed = false;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [WRITE_LOCK]);
    const out = await als.run(ctx, fn);
    await client.query('COMMIT');
    committed = true;
    return out;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  } finally {
    ctx.done = true; // late async work started inside fn falls back to the pool instead of a released client
    client.release();
    for (const cb of ctx.after.splice(0)) setImmediate(() => als.exit(() => cb(committed)));
  }
}

// Named lock (PostgreSQL session advisory lock, works across server processes): only one `fn` per key runs at a
// time. Unlike tx() it does not take the global write lock, so fn may emit events or call slow code. fn's own
// queries use the pool as usual. Example: one message per (user, clientId) even when the client retries at once.
async function withLock(key, fn) {
  const client = await raw().connect();
  try {
    await client.query('SELECT pg_advisory_lock(4243, hashtext($1))', [String(key)]);
    try { return await als.exit(fn); } finally {
      await client.query('SELECT pg_advisory_unlock(4243, hashtext($1))', [String(key)]).catch(() => {});
    }
  } finally {
    client.release();
  }
}

// Background work started inside a transaction (bus listeners that call a model, send webhooks…) must not use the
// caller's connection nor read data that is not committed yet:  `if (!(await db.whenCommitted())) return;`
// Resolves true right away outside a transaction; inside one, after COMMIT (true) or ROLLBACK (false).
function whenCommitted() {
  const s = als.getStore();
  if (!s || s.done) return Promise.resolve(true);
  return new Promise((resolve) => { s.after.push(resolve); });
}

// ---------------------------------------------------------------- migrations
function migrationFiles() {
  if (!fs.existsSync(MIGRATIONS_DIR)) return [];
  return fs.readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d+.*\.sql$/i.test(f))
    .sort((a, b) => (parseInt(a, 10) - parseInt(b, 10)) || a.localeCompare(b));
}

async function migrate({ log = console.log } = {}) {
  await exec('CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)');
  const applied = [];
  await tx(async () => {
    // only one process migrates at a time (the tx holds the write lock)
    const done = new Set((await all('SELECT version FROM schema_migrations')).map((r) => r.version));
    for (const f of migrationFiles()) {
      if (done.has(f)) continue;
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8');
      try {
        await exec(sql);
        await run('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)', [f, Date.now()]);
      } catch (e) {
        e.message = `Migración ${f} falló: ${e.message}`;
        throw e;
      }
      applied.push(f);
    }
  });
  if (applied.length && log) log(`Migraciones aplicadas: ${applied.join(', ')}`);
  return applied;
}

// ---------------------------------------------------------------- settings (key -> JSON value)
async function getSetting(key, fallback = null) {
  const r = await get('SELECT value FROM settings WHERE key = ?', [key]);
  if (!r) return fallback;
  try { return JSON.parse(r.value); } catch { return fallback; }
}
async function setSetting(key, value) {
  await run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', [key, JSON.stringify(value)]);
}

async function close() {
  const p = pool;
  pool = null;
  if (p) { try { await p.end(); } catch { /* ignore */ } }
  if (embedded) { const e = embedded; embedded = null; await e.stop(); }
}

const api = {
  open, raw, get, all, run, exec, tx, whenCommitted, withLock, migrate, close, getSetting, setSetting, array, prepare,
  get url() { return url; },
  get isOpen() { return !!pool; },
  get inTransaction() { const s = als.getStore(); return !!(s && !s.done); },
};
module.exports = api;
