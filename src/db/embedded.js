// Embedded PostgreSQL for the laptop / development (no separate install): real PostgreSQL binaries from the
// "embedded-postgres" package, cluster in DATA_DIR/pg, password in DATA_DIR/.pg-password (created once, 0600).
// Production servers set DATABASE_URL instead and never load this module.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');

let instance = null;

const portFree = (port) => new Promise((resolve) => {
  const s = net.createServer().once('error', () => resolve(false)).once('listening', () => s.close(() => resolve(true))).listen(port, '127.0.0.1');
});

async function start(dataDir, { port = Number(process.env.PG_PORT) || 54329, log = () => {} } = {}) {
  if (!dataDir) throw new Error('Falta DATA_DIR para la base de datos embebida (o define DATABASE_URL)');
  const EmbeddedPostgres = require('embedded-postgres').default;
  fs.mkdirSync(dataDir, { recursive: true });
  const dir = path.join(dataDir, 'pg');
  const pwFile = path.join(dataDir, '.pg-password');
  let password;
  try { password = fs.readFileSync(pwFile, 'utf8').trim(); } catch { /* first run */ }
  if (!password) { password = crypto.randomBytes(24).toString('hex'); fs.writeFileSync(pwFile, password, { mode: 0o600 }); }
  const fresh = !fs.existsSync(path.join(dir, 'PG_VERSION'));
  const url = `postgres://bizmerk:${encodeURIComponent(password)}@127.0.0.1:${port}/bizmerk`;

  // A cluster left running by a previous crash: reuse it when it answers with our credentials.
  if (!fresh && !(await portFree(port))) {
    const { Client } = require('pg');
    const c = new Client({ connectionString: url });
    try { await c.connect(); await c.end(); log(`PostgreSQL embebido ya estaba corriendo en el puerto ${port}`); return url; } catch {
      throw new Error(`El puerto ${port} está ocupado por otro programa. Cierra la otra instancia o define PG_PORT.`);
    }
  }
  // UTF-8 always (Windows would otherwise default to WIN1252 and reject emoji); C locale = ASCII-only case folding,
  // the same behaviour SQLite had for LIKE / lower().
  instance = new EmbeddedPostgres({ databaseDir: dir, user: 'bizmerk', password, port, persistent: true,
    initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {}, onError: () => {} });
  if (fresh) {
    log('Preparando la base de datos PostgreSQL por primera vez (puede tardar un minuto)…');
    await instance.initialise();
  }
  await instance.start();
  if (fresh) await instance.createDatabase('bizmerk');
  log(`PostgreSQL embebido listo en el puerto ${port}`);
  return url;
}

async function stop() {
  const i = instance;
  instance = null;
  if (i) { try { await i.stop(); } catch { /* already stopped */ } }
}

module.exports = { start, stop };
