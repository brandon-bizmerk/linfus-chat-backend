#!/usr/bin/env node
// Copies an existing Bizmerk SQLite database (data/bizmerk.db) into PostgreSQL and verifies the copy.
//
//   npm run migrate:sqlite -- --desde C:\ruta\bizmerk.db [--a postgres://…] [--solo-verificar]
//
// - Destination: --a, else DATABASE_URL / config.json databaseUrl, else the embedded PostgreSQL in DATA_DIR/pg.
// - The destination is migrated first and MUST be empty (no users): the script never overwrites existing data.
// - The SQLite file is opened read-only and never modified.
// - Everything is copied in ONE transaction (all or nothing), in foreign-key order; messages/files/tasks keep their
//   SQLite rowid as `seq` (message order and pagination stay identical). Full-text columns are rebuilt by PostgreSQL.
// - Verification: per table, row count + a SHA-256 over every row (common columns, ordered by primary key, values
//   normalised). Exit code 0 only when every table matches. Uploaded files stay in DATA_DIR/uploads (not in the DB).
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const from = opt('--desde');
const onlyVerify = argv.includes('--solo-verificar');
if (!from) { console.error('Uso: npm run migrate:sqlite -- --desde <bizmerk.db> [--a postgres://…] [--solo-verificar]'); process.exit(2); }

const config = require('../src/config');
const db = require('../src/db');

const q = (id) => `"${String(id).replace(/"/g, '""')}"`;

async function pgTables() {
  const rows = await db.all(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'schema_migrations'`);
  return rows.map((r) => r.table_name);
}
async function pgColumns(t) {
  return db.all(`SELECT column_name, data_type, is_generated, is_identity, identity_generation FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = ? ORDER BY ordinal_position`, [t]);
}
async function pgPrimaryKey(t) {
  const rows = await db.all(`SELECT a.attname AS col FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
    WHERE i.indrelid = ?::regclass AND i.indisprimary ORDER BY array_position(i.indkey, a.attnum)`, [t]);
  return rows.map((r) => r.col);
}
async function fkOrder(tables) {
  const fks = await db.all(`SELECT tc.table_name AS t, ccu.table_name AS ref FROM information_schema.table_constraints tc
    JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
    WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public'`);
  const deps = new Map(tables.map((t) => [t, new Set()]));
  for (const { t, ref } of fks) if (t !== ref && deps.has(t) && deps.has(ref)) deps.get(t).add(ref);
  const out = []; const seen = new Set();
  const visit = (t, stack = []) => {
    if (seen.has(t)) return;
    if (stack.includes(t)) throw new Error(`ciclo de claves foráneas: ${[...stack, t].join(' -> ')}`);
    for (const d of deps.get(t)) visit(d, [...stack, t]);
    seen.add(t); out.push(t);
  };
  for (const t of [...tables].sort()) visit(t);
  return out;
}

// value normalisation shared by copy and verification
const NUMERIC = new Set(['bigint', 'integer', 'smallint', 'double precision', 'numeric', 'real']);
function toPg(v, type) {
  if (v === null || v === undefined) return null;
  if (type === 'bytea') return Buffer.from(v instanceof Uint8Array ? v : String(v));
  if (NUMERIC.has(type)) {
    if (typeof v === 'number' || typeof v === 'bigint') return Number(v);
    const s = String(v).trim();
    if (s === '') return null;
    const n = Number(s);
    if (!Number.isFinite(n)) throw new Error(`valor no numérico "${s.slice(0, 40)}" en columna ${type}`);
    return n;
  }
  if (v instanceof Uint8Array) return Buffer.from(v).toString('utf8');
  return typeof v === 'string' ? v : String(v);
}
function fingerprint(v, type) {
  const x = toPg(v, type);
  if (x === null) return null;
  if (Buffer.isBuffer(x)) return `b:${x.toString('hex')}`;
  if (typeof x === 'number') return `n:${x}`;
  return `s:${x}`;
}

async function main() {
  const sqlite = new DatabaseSync(path.resolve(from), { readOnly: true });
  const sqTables = new Set(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
  const sqCols = (t) => new Set(sqlite.prepare(`PRAGMA table_info(${q(t)})`).all().map((c) => c.name));

  const url = opt('--a') || config.DATABASE_URL || '';
  await db.open({ url, dataDir: config.DATA_DIR, log: console.log });
  await db.migrate({ log: console.log });
  console.log(`Destino: ${url ? url.replace(/:[^:@/]*@/, ':***@') : `PostgreSQL embebido en ${path.join(config.DATA_DIR, 'pg')}`}`);

  const tables = await fkOrder(await pgTables());
  const meta = new Map();
  for (const t of tables) {
    const cols = await pgColumns(t);
    meta.set(t, { cols, pk: await pgPrimaryKey(t) });
  }

  // ------------------------------------------------------------ copy
  if (!onlyVerify) {
    const existing = await db.get('SELECT count(*) AS n FROM users');
    if (existing.n > 0) {
      console.error(`La base de destino ya tiene ${existing.n} usuario(s). Este script solo copia a una base VACÍA; no sobrescribe nada.`);
      process.exitCode = 1; await db.close(); return;
    }
    let total = 0;
    await db.tx(async () => {
      for (const t of tables) {
        if (!sqTables.has(t)) { console.log(`  ${t}: no existe en SQLite (tabla nueva), se deja vacía`); continue; }
        const have = sqCols(t);
        const { cols } = meta.get(t);
        const copy = cols.filter((c) => c.is_generated !== 'ALWAYS' && (have.has(c.column_name) || c.column_name === 'seq'));
        const hasSeq = copy.some((c) => c.column_name === 'seq');
        const sel = copy.map((c) => (c.column_name === 'seq' ? 'rowid AS seq' : q(c.column_name))).join(', ');
        const rows = sqlite.prepare(`SELECT ${sel} FROM ${q(t)}${hasSeq ? ' ORDER BY rowid' : ''}`).all();
        const names = copy.map((c) => q(c.column_name)).join(', ');
        const overriding = copy.some((c) => c.is_identity === 'YES' && c.identity_generation === 'ALWAYS') ? ' OVERRIDING SYSTEM VALUE' : '';
        const BATCH = 200;
        for (let i = 0; i < rows.length; i += BATCH) {
          const chunk = rows.slice(i, i + BATCH);
          const values = []; const tuples = [];
          for (const r of chunk) {
            tuples.push(`(${copy.map(() => '?').join(', ')})`);
            for (const c of copy) values.push(toPg(r[c.column_name], c.data_type));
          }
          await db.run(`INSERT INTO ${q(t)} (${names})${overriding} VALUES ${tuples.join(', ')}`, values);
        }
        // identity sequences continue after the copied values
        for (const c of copy.filter((x) => x.is_identity === 'YES')) {
          await db.get(`SELECT setval(pg_get_serial_sequence(?, ?), GREATEST((SELECT COALESCE(MAX(${q(c.column_name)}), 0) FROM ${q(t)}), 1))`, [t, c.column_name]);
        }
        if (rows.length) console.log(`  ${t}: ${rows.length} fila(s)`);
        total += rows.length;
      }
    });
    console.log(`Copiadas ${total} filas en ${tables.length} tablas (una sola transacción).`);
  }

  // ------------------------------------------------------------ verify
  let bad = 0; let checked = 0;
  for (const t of tables) {
    if (!sqTables.has(t)) continue;
    const have = sqCols(t);
    const { cols, pk } = meta.get(t);
    const common = cols.filter((c) => c.is_generated !== 'ALWAYS' && have.has(c.column_name));
    const order = (pk.length ? pk : common.map((c) => c.column_name)).filter((k) => have.has(k));
    const list = common.map((c) => q(c.column_name)).join(', ');
    const by = order.map(q).join(', ');
    const sqRows = sqlite.prepare(`SELECT ${list} FROM ${q(t)}`).all();
    const pgRows = await db.all(`SELECT ${list} FROM ${q(t)}`);
    const line = (r) => JSON.stringify(common.map((c) => fingerprint(r[c.column_name], c.data_type)));
    // order both sides the same way in JS (collation-independent)
    const key = (r) => JSON.stringify(order.map((k) => fingerprint(r[k], common.find((c) => c.column_name === k)?.data_type)));
    const digest = (rows) => {
      const h = crypto.createHash('sha256');
      for (const l of rows.map((r) => [key(r), line(r)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) h.update(l[1] + '\n');
      return h.digest('hex');
    };
    const a = digest(sqRows); const b = digest(pgRows);
    checked++;
    if (sqRows.length !== pgRows.length || a !== b) {
      bad++;
      console.error(`  ✗ ${t}: SQLite ${sqRows.length} filas, PostgreSQL ${pgRows.length} filas, huellas ${a === b ? 'iguales' : 'DISTINTAS'}`);
    }
  }
  console.log(bad ? `Verificación: ${bad} de ${checked} tablas NO coinciden.` : `Verificación OK: ${checked} tablas idénticas (filas y contenido).`);
  if (bad) process.exitCode = 1;
  sqlite.close();
  await db.close();
}

main().catch(async (e) => { console.error('Error:', e.message); process.exitCode = 1; try { await db.close(); } catch { /* ignore */ } });
