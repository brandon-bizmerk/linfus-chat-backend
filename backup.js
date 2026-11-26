// Respaldos cifrados de Bizmerk: base de datos PostgreSQL (volcado lógico consistente, aunque Bizmerk esté corriendo)
// + archivos subidos + llave secreta, en un solo archivo .bkz cifrado con AES-256-GCM y una clave de respaldo
// (frase de 16+ caracteres).
//   npm run backup                                   -> respaldos/bizmerk-AAAAMMDD-HHMM.bkz (pide la clave)
//   npm run backup -- --salida D:\Respaldos --conservar 14
//   npm run backup -- restaurar archivo.bkz --destino C:\nexo-v2\data-restaurada
// La clave también puede venir de la variable BIZMERK_BACKUP_CLAVE (para una tarea programada de Windows).
// Sin la clave el respaldo no se puede abrir: guárdala en un gestor de contraseñas, nunca junto al respaldo.
//
// Base de datos: la de DATABASE_URL / config.json → databaseUrl, o el PostgreSQL embebido de DATA_DIR/pg.
// - Volcado: pg_dump (formato custom, entrada "bizmerk.pgdump") cuando está disponible — en
//   node_modules/@embedded-postgres/<plataforma>/native/bin o en el PATH —; si no, un volcado lógico propio hecho
//   con el driver `pg` (entrada "bizmerk.pgjson": esquema = lista de migraciones aplicadas, datos = filas como texto),
//   leído dentro de una sola transacción REPEATABLE READ (instantánea consistente).
// - Restaurar recrea los datos en una base VACÍA: la de DATABASE_URL si está configurada (debe estar vacía), o un
//   PostgreSQL embebido nuevo dentro de la carpeta destino. Nada queda en la carpeta destino si algo falla.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { execFileSync, spawnSync } = require('child_process');

const MAGIC = Buffer.from('BZKBK1\n');
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
// bizmerk.db* (old SQLite files), pg (the live cluster: replaced by the logical dump), test markers, temp folders
const SKIP = new Set(['bizmerk.db', 'bizmerk.db-wal', 'bizmerk.db-shm', 'backups', 'tmp', 'pg', '.test-db']);
const DUMP_PG = 'bizmerk.pgdump';
const DUMP_JSON = 'bizmerk.pgjson';
const JSON_FORMAT = 'bizmerk-pg-json';

function checkPassphrase(p) {
  if (String(p || '').length < 16) throw new Error('La clave de respaldo debe tener mínimo 16 caracteres');
  return String(p);
}
const deriveKey = (pass, salt) => crypto.scryptSync(pass, salt, 32, SCRYPT);
const keyCheck = (key) => crypto.createHmac('sha256', key).update('bizmerk-backup-check').digest().subarray(0, 16);
const stamp = (d = new Date()) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;

function listFiles(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (dir === base && SKIP.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(full, base, out);
    else if (e.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

// record: u16 path length, path (utf8), u64 size, bytes; a zero path length ends the archive
function recordHead(rel, size) {
  const p = Buffer.from(rel, 'utf8');
  const h = Buffer.alloc(2 + p.length + 8);
  h.writeUInt16BE(p.length, 0); p.copy(h, 2); h.writeBigUInt64BE(BigInt(size), 2 + p.length);
  return h;
}

// ---------------------------------------------------------------- database location
function configuredUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')).databaseUrl || ''; } catch { return ''; }
}
const hasEmbeddedCluster = (dataDir) => fs.existsSync(path.join(dataDir, 'pg', 'PG_VERSION'));
const freePort = () => new Promise((resolve, reject) => {
  const s = require('net').createServer().once('error', reject).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

// The database to back up: explicit url > DATABASE_URL / config.json > embedded cluster in dataDir (started if needed,
// reused when Bizmerk is running). Resolves to { url, stop } or null when there is no database at all.
async function sourceDb(dataDir, databaseUrl) {
  const url = databaseUrl !== undefined ? databaseUrl : configuredUrl();
  if (url) return { url, stop: async () => {} };
  if (!hasEmbeddedCluster(dataDir)) return null;
  const embedded = require('./src/db/embedded');
  const u = await embedded.start(dataDir, { log: () => {} });
  return { url: u, stop: () => embedded.stop() };
}

// ---------------------------------------------------------------- pg_dump / pg_restore (when available)
function pgTool(name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const plat = { win32: 'windows', darwin: 'darwin', linux: 'linux' }[process.platform] || process.platform;
  const local = path.join(__dirname, 'node_modules', '@embedded-postgres', `${plat}-${process.arch}`, 'native', 'bin', exe);
  if (fs.existsSync(local)) return local;
  const r = spawnSync(exe, ['--version'], { stdio: 'ignore', windowsHide: true });
  return r.status === 0 ? exe : null;
}
// libpq environment for a URL (the password never appears on a command line)
function pgEnv(url) {
  const u = new URL(url);
  return {
    ...process.env,
    PGHOST: u.hostname || '127.0.0.1', PGPORT: u.port || '5432', PGUSER: decodeURIComponent(u.username || ''),
    PGPASSWORD: decodeURIComponent(u.password || ''), PGDATABASE: decodeURIComponent(u.pathname.replace(/^\//, '')),
    ...(u.searchParams.get('sslmode') ? { PGSSLMODE: u.searchParams.get('sslmode') } : {}),
  };
}

// ---------------------------------------------------------------- logical JSON dump (driver `pg`)
const qi = (name) => `"${String(name).replace(/"/g, '""')}"`;

async function tablesInOrder(client) {
  const tables = (await client.query(`SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition ORDER BY c.relname`)).rows.map((r) => r.name);
  const deps = new Map(tables.map((t) => [t, new Set()]));
  for (const r of (await client.query(`SELECT cl.relname AS child, pl.relname AS parent FROM pg_constraint k
      JOIN pg_class cl ON cl.oid = k.conrelid JOIN pg_class pl ON pl.oid = k.confrelid JOIN pg_namespace n ON n.oid = k.connamespace
      WHERE k.contype = 'f' AND n.nspname = 'public'`)).rows) {
    if (r.child !== r.parent && deps.has(r.child) && deps.has(r.parent)) deps.get(r.child).add(r.parent);
  }
  // parents before children (cycles, if any, keep alphabetical order)
  const out = []; const seen = new Set(); const visiting = new Set();
  const visit = (t) => {
    if (seen.has(t) || visiting.has(t)) return;
    visiting.add(t);
    for (const p of deps.get(t)) visit(p);
    visiting.delete(t); seen.add(t); out.push(t);
  };
  tables.forEach(visit);
  return out;
}
async function columnsOf(client, table) {
  return (await client.query(`SELECT a.attname AS name, a.attidentity AS identity FROM pg_attribute a
    WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '' ORDER BY a.attnum`, [`public.${qi(table)}`])).rows;
}

async function dumpJson(url, file) {
  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  const fd = fs.openSync(file, 'w');
  const line = (o) => fs.writeSync(fd, `${JSON.stringify(o)}\n`);
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const migrations = (await client.query('SELECT version, applied_at::text AS applied_at FROM schema_migrations ORDER BY version')).rows;
    line({ format: JSON_FORMAT, version: 1, createdAt: Date.now(), migrations: migrations.map((m) => [m.version, m.applied_at]) });
    const counts = {};
    for (const t of await tablesInOrder(client)) {
      if (t === 'schema_migrations') continue;
      const cols = await columnsOf(client, t);
      line({ table: t, columns: cols.map((c) => c.name), identity: cols.filter((c) => c.identity).map((c) => c.name) });
      await client.query(`DECLARE bz_dump NO SCROLL CURSOR FOR SELECT ${cols.map((c) => `${qi(c.name)}::text`).join(', ')} FROM ${qi(t)}`);
      let n = 0;
      for (;;) {
        const r = await client.query({ text: 'FETCH 2000 FROM bz_dump', rowMode: 'array' });
        if (!r.rows.length) break;
        let chunk = '';
        for (const row of r.rows) chunk += `${JSON.stringify(row)}\n`;
        fs.writeSync(fd, chunk);
        n += r.rows.length;
      }
      await client.query('CLOSE bz_dump');
      counts[t] = n;
      line({ end: t, rows: n });
    }
    line({ done: true, counts });
    await client.query('COMMIT');
  } finally {
    fs.closeSync(fd);
    await client.end().catch(() => {});
  }
}

// Same order as src/db (numeric prefix, then name).
const migrationOrder = (a, b) => (parseInt(a, 10) - parseInt(b, 10)) || a.localeCompare(b);

async function assertEmpty(client) {
  const r = await client.query(`SELECT (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public')
    + (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public') AS n`);
  if (Number(r.rows[0].n) > 0) throw new Error('La base de datos de destino ya tiene datos. Restaura en una base de datos vacía.');
}

async function loadJson(url, file) {
  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  let rl = null;
  try {
    await assertEmpty(client);
    await client.query('BEGIN');
    // created right before reading: lines emitted before the iteration starts would be lost
    let header = null; let table = null; let batch = []; let done = null;
    const counts = {};
    const flush = async () => {
      if (!batch.length) return;
      const cols = table.columns;
      const params = []; const values = [];
      for (const row of batch) {
        if (!Array.isArray(row) || row.length !== cols.length) throw new Error('El respaldo está dañado o fue modificado');
        values.push(`(${row.map((v) => { params.push(v); return `$${params.length}`; }).join(', ')})`);
      }
      await client.query(`INSERT INTO ${qi(table.table)} (${cols.map(qi).join(', ')}) ${table.overriding ? 'OVERRIDING SYSTEM VALUE ' : ''}VALUES ${values.join(', ')}`, params);
      batch = [];
    };
    rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
    for await (const raw of rl) {
      if (!raw) continue;
      const rec = JSON.parse(raw);
      if (!header) {
        if (!rec || rec.format !== JSON_FORMAT) throw new Error('El respaldo está dañado o fue modificado');
        header = rec;
        // the schema exactly as it was: the same migrations, in the app's order (later ones run on the next start)
        const dir = path.join(__dirname, 'src', 'db', 'migrations');
        const versions = header.migrations.map((m) => m[0]).sort(migrationOrder);
        for (const v of versions) {
          const f = path.join(dir, path.basename(v));
          if (!fs.existsSync(f)) throw new Error(`Este respaldo es de una versión más nueva de Bizmerk (falta la migración ${v}). Actualiza Bizmerk y vuelve a intentarlo.`);
          await client.query(fs.readFileSync(f, 'utf8'));
        }
        await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)');
        for (const [v, at] of header.migrations) await client.query('INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2)', [v, at]);
        // foreign keys are checked at the end when allowed (superuser); otherwise the dump order (parents first) applies
        await client.query('SAVEPOINT bz_role');
        try { await client.query('SET LOCAL session_replication_role = replica'); await client.query('RELEASE SAVEPOINT bz_role'); } catch { await client.query('ROLLBACK TO SAVEPOINT bz_role'); }
        continue;
      }
      if (rec && rec.table && !Array.isArray(rec)) {
        const have = (await columnsOf(client, rec.table)).map((c) => c.name);
        const missing = rec.columns.filter((c) => !have.includes(c));
        if (!have.length || missing.length) throw new Error(`El respaldo no coincide con el esquema (${rec.table}: ${missing.join(', ') || 'tabla'})`);
        table = { ...rec, overriding: (rec.identity || []).length > 0 }; counts[rec.table] = 0;
        continue;
      }
      if (Array.isArray(rec)) {
        if (!table) throw new Error('El respaldo está dañado o fue modificado');
        batch.push(rec); counts[table.table]++;
        if (batch.length * table.columns.length >= 30000 || batch.length >= 1000) await flush();
        continue;
      }
      if (rec && rec.end) {
        await flush();
        if (!table || rec.end !== table.table || rec.rows !== counts[table.table]) throw new Error('El respaldo está dañado o fue modificado');
        for (const c of table.identity || []) {
          await client.query(`SELECT setval(pg_get_serial_sequence($1, $2), COALESCE((SELECT MAX(${qi(c)}) FROM ${qi(table.table)}), 0) + 1, false)`, [`public.${qi(table.table)}`, c]);
        }
        table = null;
        continue;
      }
      if (rec && rec.done) { done = rec; continue; }
      throw new Error('El respaldo está dañado o fue modificado');
    }
    if (!header || !done || table) throw new Error('El respaldo está incompleto');
    // integrity: every table has exactly the rows that were dumped
    for (const [t, n] of Object.entries(done.counts || {})) {
      const r = await client.query(`SELECT count(*)::bigint AS n FROM ${qi(t)}`);
      if (Number(r.rows[0].n) !== n || counts[t] !== n) throw new Error(`El respaldo está incompleto (${t})`);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    if (rl) rl.close();
    await client.end().catch(() => {});
  }
}

// ---------------------------------------------------------------- create
/**
 * Write an encrypted backup of dataDir (files + its database) into outDir; returns the file path.
 * databaseUrl: the database to dump (default: DATABASE_URL / config.json, else the embedded cluster in dataDir).
 * format: 'auto' (pg_dump when available, else JSON) | 'json' | 'pgdump'.
 */
async function create({ dataDir, outDir, passphrase, keep = 0, databaseUrl, format = process.env.BIZMERK_BACKUP_FORMAT || 'auto' }) {
  checkPassphrase(passphrase);
  fs.mkdirSync(outDir, { recursive: true });
  const base = path.join(outDir, `.snapshot-${process.pid}-${Date.now()}`);
  let snap = null; let snapName = null;
  const src = await sourceDb(dataDir, databaseUrl);
  if (src) {
    try {
      const pgDump = format === 'json' ? null : pgTool('pg_dump');
      if (format === 'pgdump' && !pgDump) throw new Error('No se encontró pg_dump (instala las herramientas cliente de PostgreSQL)');
      if (pgDump) {
        snap = `${base}.pgdump`; snapName = DUMP_PG;
        try {
          execFileSync(pgDump, ['--format=custom', '--no-owner', '--no-privileges', `--file=${snap}`], { env: pgEnv(src.url), stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
        } catch (e) {
          fs.rmSync(snap, { force: true });
          if (format === 'pgdump') throw new Error(`pg_dump falló: ${String(e.stderr || e.message).trim().slice(0, 300)}`);
          snap = null; // e.g. pg_dump older than the server: use the logical dump
        }
      }
      if (!snap) { snap = `${base}.pgjson`; snapName = DUMP_JSON; await dumpJson(src.url, snap); }
    } catch (e) {
      if (snap) fs.rmSync(snap, { force: true });
      throw e;
    } finally {
      await src.stop();
    }
  }
  const salt = crypto.randomBytes(16); const iv = crypto.randomBytes(12);
  const key = deriveKey(passphrase, salt);
  const header = Buffer.concat([MAGIC, salt, iv, keyCheck(key)]);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(header);
  const file = path.join(outDir, `bizmerk-${stamp()}.bkz`);
  const part = `${file}.part`;
  const fd = fs.openSync(part, 'w');
  const put = (buf) => { const c = cipher.update(buf); if (c.length) fs.writeSync(fd, c); };
  try {
    fs.writeSync(fd, header);
    const entries = listFiles(dataDir).map((rel) => [rel, path.join(dataDir, rel)]);
    if (snap) entries.unshift([snapName, snap]);
    const chunk = Buffer.alloc(1 << 20);
    for (const [rel, full] of entries) {
      const s = fs.openSync(full, 'r');
      try {
        const size = fs.fstatSync(s).size;
        put(recordHead(rel, size));
        let left = size;
        while (left > 0) {
          const n = fs.readSync(s, chunk, 0, Math.min(chunk.length, left), null);
          if (!n) throw new Error(`El archivo ${rel} cambió mientras se respaldaba; vuelve a intentarlo`);
          put(chunk.subarray(0, n)); left -= n;
        }
      } finally { fs.closeSync(s); }
    }
    put(Buffer.alloc(2));
    const fin = cipher.final(); if (fin.length) fs.writeSync(fd, fin);
    fs.writeSync(fd, cipher.getAuthTag());
  } catch (e) {
    fs.closeSync(fd); fs.rmSync(part, { force: true }); if (snap) fs.rmSync(snap, { force: true });
    throw e;
  }
  fs.closeSync(fd);
  if (snap) fs.rmSync(snap, { force: true });
  fs.renameSync(part, file);
  if (keep > 0) {
    const old = fs.readdirSync(outDir).filter((f) => /^bizmerk-\d{8}-\d{4}\.bkz$/.test(f)).sort().reverse().slice(keep);
    for (const f of old) fs.rmSync(path.join(outDir, f), { force: true });
  }
  return file;
}

// ---------------------------------------------------------------- restore
// Load the extracted dump (in tmp) into an EMPTY database: databaseUrl when given, else a new embedded cluster in tmp/pg.
async function restoreDatabase(tmp, databaseUrl) {
  const pgjson = path.join(tmp, DUMP_JSON); const pgdump = path.join(tmp, DUMP_PG);
  const kind = fs.existsSync(pgjson) ? 'json' : fs.existsSync(pgdump) ? 'pgdump' : null;
  if (!kind) return;
  let url = databaseUrl; let embedded = null;
  if (!url) {
    embedded = require('./src/db/embedded');
    url = await embedded.start(tmp, { port: await freePort(), log: () => {} });
  }
  try {
    if (kind === 'json') await loadJson(url, pgjson);
    else {
      const pgRestore = pgTool('pg_restore');
      if (!pgRestore) throw new Error('Este respaldo necesita pg_restore (instala las herramientas cliente de PostgreSQL)');
      const { Client } = require('pg');
      const c = new Client({ connectionString: url });
      await c.connect();
      try { await assertEmpty(c); } finally { await c.end().catch(() => {}); }
      try {
        execFileSync(pgRestore, ['--no-owner', '--no-privileges', '--exit-on-error', '--single-transaction', `--dbname=${pgEnv(url).PGDATABASE}`, pgdump], { env: pgEnv(url), stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
      } catch (e) {
        throw new Error(`No se pudo restaurar la base de datos: ${String(e.stderr || e.message).trim().slice(0, 300)}`);
      }
    }
  } finally {
    if (embedded) await embedded.stop();
  }
  fs.rmSync(pgjson, { force: true }); fs.rmSync(pgdump, { force: true });
}

/**
 * Restore a backup into dataDir (which must not hold data yet). Nothing is written to dataDir unless the whole file
 * checks out and the database was recreated. databaseUrl: EMPTY PostgreSQL database to load the data into (default:
 * DATABASE_URL / config.json, else a new embedded PostgreSQL in dataDir/pg).
 */
async function restore({ file, dataDir, passphrase, databaseUrl }) {
  // any content counts as data (uploads, secret key, an embedded cluster, old bizmerk.db / db.json): never overwrite it
  if (fs.existsSync(dataDir) && fs.readdirSync(dataDir).length > 0) {
    throw new Error(`${dataDir} ya tiene datos. Restaura en una carpeta vacía y luego cámbiala por la actual.`);
  }
  const fd = fs.openSync(file, 'r');
  const total = fs.fstatSync(fd).size;
  const head = Buffer.alloc(MAGIC.length + 16 + 12 + 16);
  fs.readSync(fd, head, 0, head.length, 0);
  if (total < head.length + 16 || !head.subarray(0, MAGIC.length).equals(MAGIC)) { fs.closeSync(fd); throw new Error('Ese archivo no es un respaldo de Bizmerk'); }
  const salt = head.subarray(MAGIC.length, MAGIC.length + 16);
  const iv = head.subarray(MAGIC.length + 16, MAGIC.length + 28);
  const key = deriveKey(checkPassphrase(passphrase), salt);
  if (!crypto.timingSafeEqual(keyCheck(key), head.subarray(MAGIC.length + 28))) { fs.closeSync(fd); throw new Error('La clave de respaldo no es correcta'); }
  const tag = Buffer.alloc(16);
  fs.readSync(fd, tag, 0, 16, total - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(head); decipher.setAuthTag(tag);

  const tmp = `${path.resolve(dataDir)}.restaurando-${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  let buf = Buffer.alloc(0); let out = null; let left = 0n; let done = false;
  const feed = (data) => {
    buf = buf.length ? Buffer.concat([buf, data]) : data;
    for (;;) {
      if (out !== null) {
        const n = Number(left < BigInt(buf.length) ? left : BigInt(buf.length));
        if (n) { fs.writeSync(out, buf.subarray(0, n)); buf = buf.subarray(n); left -= BigInt(n); }
        if (left > 0n) return;
        fs.closeSync(out); out = null;
      }
      if (done) { if (buf.length) throw new Error('El respaldo está dañado o fue modificado'); return; }
      if (buf.length < 2) return;
      const plen = buf.readUInt16BE(0);
      if (!plen) { done = true; buf = buf.subarray(2); continue; }
      if (buf.length < 2 + plen + 8) return;
      const rel = buf.subarray(2, 2 + plen).toString('utf8');
      left = buf.readBigUInt64BE(2 + plen);
      buf = buf.subarray(2 + plen + 8);
      const target = path.resolve(tmp, rel);
      if (!target.startsWith(tmp + path.sep) || rel.includes('\\')) throw new Error('El respaldo está dañado o fue modificado');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      out = fs.openSync(target, 'w');
    }
  };
  try {
    const chunk = Buffer.alloc(1 << 20);
    let pos = head.length; const end = total - 16;
    while (pos < end) {
      const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, end - pos), pos);
      pos += n;
      feed(decipher.update(chunk.subarray(0, n)));
    }
    try { feed(decipher.final()); } catch { throw new Error('El respaldo está dañado o fue modificado'); }
    if (!done || out !== null) throw new Error('El respaldo está incompleto');
  } catch (e) {
    if (out !== null) fs.closeSync(out);
    fs.closeSync(fd);
    fs.rmSync(tmp, { recursive: true, force: true });
    throw /dañado|incompleto/.test(e.message) ? e : new Error('El respaldo está dañado o fue modificado');
  }
  fs.closeSync(fd);
  // the file is authentic: recreate the database (into an empty one) before anything reaches dataDir
  try {
    await restoreDatabase(tmp, databaseUrl !== undefined ? databaseUrl : configuredUrl());
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    throw e;
  }
  if (fs.existsSync(dataDir)) fs.rmSync(dataDir, { recursive: true }); // empty (checked above)
  for (let i = 0; ; i++) { // Windows may hold the stopped cluster's files for a moment
    try { fs.renameSync(tmp, dataDir); break; } catch (e) { if (i >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e; await new Promise((r) => setTimeout(r, 250)); }
  }
  return dataDir;
}

module.exports = { create, restore, checkPassphrase };

// ---------- command line ----------
function askHidden(question) {
  return new Promise((resolve) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    if (!stdin.isTTY) { let s = ''; stdin.on('data', (d) => { s += d; }); stdin.on('end', () => resolve(s.trim())); return; }
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
    let s = '';
    const on = (ch) => {
      if (ch === '\r' || ch === '\n') { stdin.setRawMode(false); stdin.pause(); stdin.off('data', on); process.stdout.write('\n'); resolve(s); } else if (ch === '\u0003') process.exit(1);
      else if (ch === '\u007f' || ch === '\b') s = s.slice(0, -1);
      else s += ch;
    };
    stdin.on('data', on);
  });
}

if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
    const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
    const pass = process.env.BIZMERK_BACKUP_CLAVE || await askHidden('Clave de respaldo (mínimo 16 caracteres): ');
    if (args[0] === 'restaurar') {
      const dest = path.resolve(opt('--destino') || DATA);
      await restore({ file: path.resolve(args[1] || ''), dataDir: dest, passphrase: pass });
      console.log(`\nRespaldo restaurado en ${dest}\n`);
      return;
    }
    if (!process.env.BIZMERK_BACKUP_CLAVE && process.stdin.isTTY && (await askHidden('Repite la clave: ')) !== pass) throw new Error('Las claves no coinciden');
    const file = await create({ dataDir: DATA, outDir: path.resolve(opt('--salida') || path.join(__dirname, 'respaldos')), passphrase: pass, keep: Number(opt('--conservar')) || 0 });
    console.log(`\nRespaldo cifrado listo: ${file}\nCópialo a un disco externo o a la nube. Sin la clave no se puede abrir.\n`);
  })().catch((e) => { console.error(e.message); process.exit(1); });
}
