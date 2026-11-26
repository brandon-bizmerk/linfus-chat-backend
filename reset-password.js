// Recupera el acceso si olvidaste tu contraseña (solo funciona en el computador donde corre Bizmerk).
// Uso: npm run reset-password -- tu@correo.com
//      npm run reset-password -- tu@correo.com --quitar-2fa   (perdiste el celular y los códigos de recuperación)
// Sin Bizmerk corriendo, escribe directo en la base de datos: DATABASE_URL / config.json → databaseUrl, o el
// PostgreSQL embebido en DATA_DIR/pg.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const args = process.argv.slice(2);
const remove2fa = args.includes('--quitar-2fa');
const email = String(args.find((a) => !a.startsWith('--')) || '').trim().toLowerCase();
if (!email) {
  console.log('Uso: npm run reset-password -- tu@correo.com [--quitar-2fa]');
  process.exit(1);
}
const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const PORT = Number(process.env.PORT) || 3000;

function readConfig() {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')) || {}; } catch { return {}; }
}
function publicBase() {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, '');
  return (readConfig().publicUrl || '').replace(/\/+$/, '') || `http://localhost:${PORT}`;
}
const show = (url) => console.log(`\nAbre este enlace para crear una nueva contraseña (vence en 24 horas, un solo uso):\n\n  ${url}\n`);

// Bizmerk is running: ask it for the link (authenticated with the key file only readable on this computer).
async function viaServer() {
  let key;
  try { key = fs.readFileSync(path.join(DATA, '.local-admin-key'), 'utf8').trim(); } catch { return false; }
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/local/reset-link`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Local-Admin-Key': key }, body: JSON.stringify({ email }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.url) { show(j.url); return true; }
    if (r.status === 404 && j.error) { console.error(j.error); process.exit(1); }
  } catch { /* not running: write the reset directly */ }
  return false;
}

// Open the database Bizmerk uses: a PostgreSQL server (DATABASE_URL / config.json) or the embedded one in DATA_DIR/pg.
async function openDb({ allowLegacyOnly = false } = {}) {
  const url = process.env.DATABASE_URL || readConfig().databaseUrl || '';
  const hasEmbedded = fs.existsSync(path.join(DATA, 'pg', 'PG_VERSION'));
  const hasLegacy = fs.existsSync(path.join(DATA, 'db.json'));
  if (!url && !hasEmbedded && !(allowLegacyOnly && hasLegacy)) {
    if (fs.existsSync(path.join(DATA, 'bizmerk.db'))) {
      console.error('Tus datos están en el formato anterior (bizmerk.db). Pásalos a PostgreSQL primero: npm run migrate:sqlite -- --desde data/bizmerk.db');
    } else console.error('No hay datos de Bizmerk en', DATA);
    process.exit(1);
  }
  const db = require('./src/db');
  await db.open({ url: url || undefined, dataDir: DATA, log: () => {} });
  await db.migrate({ log: null });
  return db;
}

const findUser = (db) => db.get('SELECT id FROM users WHERE lower(email) = lower(?) AND is_bot = 0', [email]);

// Bizmerk is not running: write the reset straight into the database (importing old data first if needed).
async function offline() {
  const db = await openDb({ allowLegacyOnly: true });
  try {
    await require('./src/db/import-legacy').importLegacy(DATA, { log: null });
    const u = await findUser(db);
    if (!u) { console.error('No existe un usuario con ese correo'); process.exitCode = 1; return; }
    const token = crypto.randomBytes(24).toString('hex');
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    await db.tx(async () => {
      await db.run('DELETE FROM resets WHERE user_id = ? AND used = 0', [u.id]);
      await db.run('INSERT INTO resets (token_hash, user_id, expires_at, used, created_at) VALUES (?, ?, ?, 0, ?)', [hash, u.id, Date.now() + 24 * 36e5, Date.now()]);
    });
    console.log('\nBizmerk no está corriendo: inícialo con "Iniciar Bizmerk.bat" (o "npm start") y luego:');
    show(`${publicBase()}/?reset=${token}`);
  } finally {
    await db.close();
  }
}

// Turn off two-step verification straight in the database (physical access to this computer is the proof).
async function removeTwoFactor() {
  const db = await openDb();
  try {
    const u = await findUser(db);
    if (!u) { console.error('No existe un usuario con ese correo'); process.exitCode = 1; return; }
    const r = await db.run('DELETE FROM user_2fa WHERE user_id = ?', [u.id]);
    console.log(r.changes ? '\nVerificación en dos pasos desactivada. Inicia sesión solo con la contraseña y vuelve a activarla en Preferencias › Cuenta.\n' : '\nEsa persona no tenía la verificación en dos pasos activada.\n');
  } finally {
    await db.close();
  }
}

(async () => {
  if (remove2fa) return removeTwoFactor();
  if (!(await viaServer())) await offline();
  return undefined;
})().catch((e) => {
  console.error('No se pudo completar:', e && e.message ? e.message : e);
  process.exit(1);
});
