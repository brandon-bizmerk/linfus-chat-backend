// Verificación en dos pasos (TOTP) — Preferencias › Cuenta, login challenge, recovery codes, and the workspace rule
// "Exigir verificación en dos pasos a administradores" (Administración › Seguridad).
//   GET  /api/account/2fa                    {enabled, pending, recoveryLeft, required}
//   POST /api/account/2fa/setup {password}   -> {secret, uri}   (starts or restarts an unconfirmed setup)
//   POST /api/account/2fa/enable {code}      -> {recoveryCodes} (shown once; other sessions are closed)
//   POST /api/account/2fa/disable {password, code}
//   POST /api/account/2fa/recovery {password, code} -> {recoveryCodes} (new set)
//   GET|POST /api/admin/security {require2faAdmins}   (owner)
// Login: when enabled, /api/login also needs {code} (6 digits or a recovery code): 401 code_required / bad_code.
const crypto = require('crypto');
const totp = require('../../core/totp');
const box = require('../../core/secretbox');

const RECOVERY_COUNT = 10;
const hashCode = (c) => crypto.createHash('sha256').update(String(c).toLowerCase().replace(/[^a-z0-9]/g, '')).digest('hex');
const newRecovery = () => Array.from({ length: RECOVERY_COUNT }, () => {
  const s = crypto.randomBytes(5).toString('hex'); // 40 bits each, single use
  return `${s.slice(0, 5)}-${s.slice(5)}`;
});

function create(ctx) {
  const { db, access, util } = ctx;
  const row = (userId) => db.get('SELECT * FROM user_2fa WHERE user_id = ?', [userId]);
  const enabled = async (userId) => { const r = await row(userId); return !!(r && r.enabled_at); };
  const required = async () => !!((await db.getSetting('security', null)) || {}).require2faAdmins;
  const mustHave = async (user) => access.isAdmin(user) && (await required());

  /** Check a TOTP or recovery code for an enabled user; consumes it. Returns 'totp' | 'recovery' | null.
   *  Runs in a transaction so two requests with the same code cannot both pass. */
  const consume = (userId, code) => db.tx(async () => {
    const r = await db.get('SELECT * FROM user_2fa WHERE user_id = ? FOR UPDATE', [userId]);
    if (!r || !r.enabled_at) return null;
    const c = String(code || '').trim();
    if (/^\d{6}$/.test(c.replace(/\s/g, ''))) {
      const step = totp.verify(box.open(r.secret_enc), c);
      if (step === null || step <= r.last_step) return null; // never accept the same (or an older) code twice
      await db.run('UPDATE user_2fa SET last_step = ? WHERE user_id = ?', [step, userId]);
      return 'totp';
    }
    const list = util.parseJson(r.recovery, []);
    const h = hashCode(c);
    const i = list.indexOf(h);
    if (!c || i < 0) return null;
    list.splice(i, 1);
    await db.run('UPDATE user_2fa SET recovery = ? WHERE user_id = ?', [JSON.stringify(list), userId]);
    return 'recovery';
  });

  return { row, enabled, required, mustHave, consume };
}

function register(ctx, kit, tf) {
  const { app, db, auth, access, rt, audit, util } = ctx;
  const { h, bad, forbid, limited } = kit;
  const A = auth.requireAuth;
  const codeLimiter = util.limiter({ max: 6, windowMs: 5 * 60e3 });
  const reqMeta = (req) => ({ ip: String(req.ip || '').slice(0, 64), ua: String(req.headers['user-agent'] || '').slice(0, 200) });

  const needPassword = async (user, pw) => {
    if (!(await auth.verifyPassword(user.id, String(pw || '')))) throw new util.AppError('La contraseña no es correcta', { status: 401, code: 'bad_password' });
  };
  const needCode = async (user, code) => {
    limited(codeLimiter, `2fa:${user.id}`);
    if (!(await tf.consume(user.id, code))) throw new util.AppError('El código no es válido', { status: 401, code: 'bad_code' });
  };
  const twoFactorStatus = async (user) => {
    const r = await tf.row(user.id);
    return { enabled: !!(r && r.enabled_at), pending: !!(r && !r.enabled_at), recoveryLeft: r && r.enabled_at ? util.parseJson(r.recovery, []).length : 0, required: await tf.mustHave(user) };
  };
  const noBots = (user) => { if (user.is_bot) throw forbid(); };

  app.get('/api/account/2fa', A, h((req) => twoFactorStatus(req.user)));

  app.post('/api/account/2fa/setup', A, h(async (req) => {
    noBots(req.user);
    limited(codeLimiter, `2fa-setup:${req.user.id}`);
    await needPassword(req.user, req.body && req.body.password);
    if (await tf.enabled(req.user.id)) throw bad('La verificación en dos pasos ya está activa', 'already_enabled');
    const secret = totp.newSecret();
    await db.run(`INSERT INTO user_2fa (user_id, secret_enc, enabled_at, recovery, last_step, created_at) VALUES (?, ?, NULL, '[]', 0, ?)
      ON CONFLICT(user_id) DO UPDATE SET secret_enc = excluded.secret_enc, enabled_at = NULL, recovery = '[]', last_step = 0, created_at = excluded.created_at`,
    [req.user.id, box.seal(secret), Date.now()]);
    return { secret, uri: totp.otpauthUri({ secret, account: req.user.email }) };
  }));

  app.post('/api/account/2fa/enable', A, h(async (req) => {
    noBots(req.user);
    limited(codeLimiter, `2fa:${req.user.id}`);
    const r = await tf.row(req.user.id);
    if (!r || r.enabled_at) throw bad('Primero empieza la configuración', 'no_setup');
    const step = totp.verify(box.open(r.secret_enc), req.body && req.body.code);
    if (step === null) throw new util.AppError('El código no es válido. Revisa que la hora de tu teléfono sea automática.', { status: 401, code: 'bad_code' });
    const codes = newRecovery();
    await db.run('UPDATE user_2fa SET enabled_at = ?, last_step = ?, recovery = ? WHERE user_id = ?', [Date.now(), step, JSON.stringify(codes.map(hashCode)), req.user.id]);
    // other devices signed in with the password alone must sign in again
    const current = auth.currentSessionHash(req);
    const gone = await db.run('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ? RETURNING token_hash', [req.user.id, current || '']);
    for (const s of gone.rows || []) rt.disconnectSession(s.token_hash);
    await audit(req.user.id, 'auth.2fa_enabled', reqMeta(req));
    return { recoveryCodes: codes };
  }));

  app.post('/api/account/2fa/disable', A, h(async (req) => {
    const b = req.body || {};
    if (!(await tf.enabled(req.user.id))) return { ok: true };
    if (await tf.mustHave(req.user)) throw forbid('Tu espacio de trabajo exige la verificación en dos pasos a los administradores');
    await needPassword(req.user, b.password);
    await needCode(req.user, b.code);
    await db.run('DELETE FROM user_2fa WHERE user_id = ?', [req.user.id]);
    await audit(req.user.id, 'auth.2fa_disabled', reqMeta(req));
    return { ok: true };
  }));

  app.post('/api/account/2fa/recovery', A, h(async (req) => {
    const b = req.body || {};
    if (!(await tf.enabled(req.user.id))) throw bad('La verificación en dos pasos no está activa', 'not_enabled');
    await needPassword(req.user, b.password);
    await needCode(req.user, b.code);
    const codes = newRecovery();
    await db.run('UPDATE user_2fa SET recovery = ? WHERE user_id = ?', [JSON.stringify(codes.map(hashCode)), req.user.id]);
    await audit(req.user.id, 'auth.2fa_recovery_regenerated', reqMeta(req));
    return { recoveryCodes: codes };
  }));

  const owner = (req) => { if (!access.isOwner(req.user)) throw forbid('Solo el propietario del espacio puede cambiar esto'); };
  app.get('/api/admin/security', A, h(async (req) => {
    if (!access.isAdmin(req.user)) throw forbid();
    const admins = await db.all("SELECT u.id, u.name, u.role, (t.enabled_at IS NOT NULL) AS on2fa FROM users u LEFT JOIN user_2fa t ON t.user_id = u.id WHERE u.role IN ('owner','admin') AND u.deactivated = 0 AND u.is_bot = 0 ORDER BY u.role DESC, u.name");
    return { require2faAdmins: await tf.required(), admins: admins.map((a) => ({ id: a.id, name: a.name, role: a.role, twoFactor: !!a.on2fa })) };
  }));
  app.post('/api/admin/security', A, h(async (req) => {
    owner(req);
    const on = !!(req.body && req.body.require2faAdmins);
    if (on && !(await tf.enabled(req.user.id))) throw bad('Activa primero tu propia verificación en dos pasos (Preferencias › Cuenta)', 'owner_needs_2fa');
    await db.tx(async () => db.setSetting('security', { ...((await db.getSetting('security', null)) || {}), require2faAdmins: on }));
    await audit(req.user.id, 'workspace.security_changed', { require2faAdmins: on });
    rt.toWorkspaceMembers('security:changed', {});
    return { require2faAdmins: on };
  }));
}

module.exports = { create, register, hashCode };
