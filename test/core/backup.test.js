// Encrypted backups (backup.js): consistent PostgreSQL logical dump + every file in DATA_DIR, AES-256-GCM with a key
// derived from a passphrase (scrypt); restore refuses a wrong passphrase or a tampered file, never half-writes, and
// recreates the data in an EMPTY database (it refuses one that already has data).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Client } = require('pg');
const { tempDir, rmDir } = require('./helpers');
const { ENV, databaseFor, dropDatabaseFor, withDb } = require('../pg');
const backup = require('../../backup');

const PASS = 'frase de respaldo muy larga 2026';

async function admin(fn) {
  const c = new Client({ connectionString: withDb(process.env[ENV], 'postgres') });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}
async function emptyDatabase() {
  const name = `t_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;
  await admin((c) => c.query(`CREATE DATABASE ${name}`));
  return { name, url: withDb(process.env[ENV], name) };
}
const dropDatabase = (name) => admin((c) => c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)).catch(() => {});
async function query(url, sql, params) {
  const c = new Client({ connectionString: url });
  await c.connect();
  try { return (await c.query(sql, params)).rows; } finally { await c.end(); }
}

test('backup -> restore round trip; wrong passphrase, tampering and non-empty databases are refused', async () => {
  const data = tempDir('bk-data'); const out = tempDir('bk-out'); const dest = tempDir('bk-dest');
  const targets = [];
  try {
    // a real migrated database (the app's schema) with data, plus uploads and the secret key
    const url = await databaseFor(data);
    const now = Date.now();
    await query(url, "INSERT INTO settings (key, value) VALUES ('workspace', $1)", [JSON.stringify({ name: 'Bizmerk' })]);
    await query(url, "INSERT INTO users (id, email, name, role, created_at) VALUES ('usr_a', 'a@b.co', 'Ana ñandú 🚀', 'owner', $1)", [now]);
    await query(url, "INSERT INTO channels (id, name, type, created_at) VALUES ('cnv_a', 'general', 'public', $1)", [now]);
    await query(url, "INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES ('cnv_a', 'usr_a', $1)", [now]);
    await query(url, `INSERT INTO messages (id, channel_id, user_id, text, created_at)
      SELECT 'msg_' || i, 'cnv_a', 'usr_a', 'mensaje número ' || i || $1, $2::bigint + i FROM generate_series(0, 2499) AS i`, [` con 'comillas' y "dobles" \\ barra`, now]);
    fs.mkdirSync(path.join(data, 'uploads', 'ab'), { recursive: true });
    fs.writeFileSync(path.join(data, 'uploads', 'ab', 'file.bin'), Buffer.alloc(300000, 7));
    fs.writeFileSync(path.join(data, '.secret-key'), 'k'.repeat(64));
    const file = await backup.create({ dataDir: data, outDir: out, passphrase: PASS, databaseUrl: url });
    assert.match(path.basename(file), /^bizmerk-\d{8}-\d{4}\.bkz$/);
    assert.deepEqual(fs.readdirSync(out).filter((f) => f.startsWith('.snapshot')), [], 'no plaintext dump left behind');
    const raw = fs.readFileSync(file);
    assert.ok(!raw.includes(Buffer.from('Bizmerk')) && !raw.includes(Buffer.from('k'.repeat(64))) && !raw.includes(Buffer.from('mensaje')), 'nothing readable inside');

    const t1 = await emptyDatabase(); targets.push(t1.name);
    await assert.rejects(() => backup.restore({ file, dataDir: path.join(dest, 'x'), passphrase: 'otra clave cualquiera', databaseUrl: t1.url }), /clave|passphrase/i);
    assert.ok(!fs.existsSync(path.join(dest, 'x', '.secret-key')), 'nothing written with a wrong passphrase');
    assert.deepEqual(await query(t1.url, "SELECT 1 FROM pg_tables WHERE schemaname = 'public'"), [], 'database untouched with a wrong passphrase');
    const bad = Buffer.from(raw); bad[bad.length - 40] ^= 1;
    fs.writeFileSync(path.join(out, 'bad.bkz'), bad);
    await assert.rejects(() => backup.restore({ file: path.join(out, 'bad.bkz'), dataDir: path.join(dest, 'y'), passphrase: PASS, databaseUrl: t1.url }), /dañado|modificado/i);
    assert.ok(!fs.existsSync(path.join(dest, 'y', '.secret-key')));
    assert.deepEqual(await query(t1.url, "SELECT 1 FROM pg_tables WHERE schemaname = 'public'"), [], 'database untouched with a tampered file');

    // a database that already has data is refused, and nothing reaches the destination folder
    await assert.rejects(() => backup.restore({ file, dataDir: path.join(dest, 'z'), passphrase: PASS, databaseUrl: url }), /ya tiene datos/);
    assert.ok(!fs.existsSync(path.join(dest, 'z', '.secret-key')));

    await backup.restore({ file, dataDir: path.join(dest, 'ok'), passphrase: PASS, databaseUrl: t1.url });
    assert.deepEqual(fs.readFileSync(path.join(dest, 'ok', 'uploads', 'ab', 'file.bin')), Buffer.alloc(300000, 7));
    assert.equal(fs.readFileSync(path.join(dest, 'ok', '.secret-key'), 'utf8'), 'k'.repeat(64));
    assert.ok(!fs.existsSync(path.join(dest, 'ok', 'bizmerk.pgjson')) && !fs.existsSync(path.join(dest, 'ok', 'bizmerk.pgdump')), 'the dump is not left in the data folder');
    assert.ok(!fs.existsSync(path.join(dest, 'ok', '.test-db')), 'test markers are not copied');
    const ws = await query(t1.url, "SELECT value FROM settings WHERE key = 'workspace'");
    assert.deepEqual(JSON.parse(ws[0].value), { name: 'Bizmerk' });
    // same rows, same text (quotes, accents, emoji), same schema version, identity + search columns working
    const [src] = await query(url, 'SELECT count(*)::int AS n, string_agg(md5(id || text || created_at::text), \'\' ORDER BY id) AS h FROM messages');
    const [dst] = await query(t1.url, 'SELECT count(*)::int AS n, string_agg(md5(id || text || created_at::text), \'\' ORDER BY id) AS h FROM messages');
    assert.equal(dst.n, 2500); assert.equal(dst.h, src.h);
    assert.equal((await query(t1.url, "SELECT name FROM users WHERE id = 'usr_a'"))[0].name, 'Ana ñandú 🚀');
    assert.deepEqual((await query(t1.url, 'SELECT version FROM schema_migrations ORDER BY version')).map((r) => r.version),
      (await query(url, 'SELECT version FROM schema_migrations ORDER BY version')).map((r) => r.version));
    assert.equal(Number((await query(t1.url, "SELECT count(*) AS n FROM messages WHERE fts @@ to_tsquery('simple', bz_fold('numero:* & 2499'))"))[0].n), 1, 'search index rebuilt');
    const [seq] = await query(t1.url, "INSERT INTO messages (id, channel_id, text, created_at) VALUES ('msg_new', 'cnv_a', 'x', 1) RETURNING seq");
    const [maxSeq] = await query(url, 'SELECT max(seq) AS m FROM messages');
    assert.ok(Number(seq.seq) > Number(maxSeq.m), 'identity sequence continues after the restored rows');

    const t2 = await emptyDatabase(); targets.push(t2.name);
    await assert.rejects(() => backup.restore({ file, dataDir: path.join(dest, 'ok'), passphrase: PASS, databaseUrl: t2.url }), /ya tiene datos/);
    assert.throws(() => backup.checkPassphrase('corta'), /16/);
  } finally {
    await dropDatabaseFor(data);
    const left = await admin((c) => c.query("SELECT datname FROM pg_database WHERE datname LIKE $1", [`t_${process.pid}_%`]));
    for (const r of left.rows) await dropDatabase(r.datname);
    for (const n of targets) await dropDatabase(n);
    rmDir(data); rmDir(out); rmDir(dest);
  }
});
