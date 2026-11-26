// Accounts: workspace setup, login/logout, invitations (team members and client guests), password recovery (admin
// link, token pages, local owner key), password change and the "sessions" list (sign out other devices).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_SESSIONS = 50;

// "Chrome en Windows" style labels from a User-Agent string.
function parseUa(ua = '') {
  const s = String(ua);
  const browser = /Edg\//.test(s) ? 'Edge' : /OPR\/|Opera/.test(s) ? 'Opera' : /SamsungBrowser/.test(s) ? 'Samsung Internet'
    : /Firefox\//.test(s) ? 'Firefox' : /Chrome\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari'
      : /node|undici|curl/i.test(s) ? 'App' : '';
  const os = /Windows/.test(s) ? 'Windows' : /iPhone|iPad|iPod/.test(s) ? 'iOS' : /Android/.test(s) ? 'Android'
    : /Mac OS X|Macintosh/.test(s) ? 'macOS' : /CrOS/.test(s) ? 'ChromeOS' : /Linux/.test(s) ? 'Linux' : '';
  const type = /iPad|Tablet/.test(s) ? 'tablet' : /Mobi|iPhone|Android/.test(s) ? 'mobile' : 'desktop';
  return { browser, os, type };
}

async function register(ctx, kit) {
  const { app, db, config, auth, access, rt, bus, conversations, audit, util } = ctx;
  const { AppError, sha256, randomToken, newId } = util;
  const { h, bad, forbid, limited, policies } = kit;
  const ipLimiter = util.limiter({ max: 10, windowMs: 60e3 });
  const emailLimiter = util.limiter({ max: 20, windowMs: 10 * 60e3 });
  const codeLimiter = util.limiter({ max: 6, windowMs: 5 * 60e3 }); // 2FA codes per person
  const linkLimiter = util.limiter({ max: 40, windowMs: 60e3 }); // invite / reset token pages (tokens are unguessable)
  const reqMeta = (req) => ({ ip: String(req.ip || '').slice(0, 64), ua: String(req.headers['user-agent'] || '').slice(0, 200) });

  const cleanName = (s) => String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
  function readAccountFields(body) {
    const name = cleanName(body.name);
    const email = util.normEmail(body.email);
    const password = String(body.password || '');
    if (!name || !email || !password) throw bad('Completa todos los campos (contraseña mínimo 12 caracteres)', 'missing_fields');
    if (!util.isEmail(email)) throw bad('Escribe un correo válido', 'bad_email');
    auth.validatePassword(password, { email });
    return { name, email, password };
  }

  // Keep at most MAX_SESSIONS sessions per person (the least recently used are signed out).
  async function startSession(req, res, user) {
    const token = await auth.startSession(req, res, user);
    const extra = await db.all('SELECT token_hash FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC, created_at DESC LIMIT ALL OFFSET ?', [user.id, MAX_SESSIONS]);
    for (const s of extra) { await db.run('DELETE FROM sessions WHERE token_hash = ?', [s.token_hash]); rt.disconnectSession(s.token_hash); }
    return token;
  }

  // ---------- setup (first run) ----------
  app.post('/api/setup', h(async (req, res) => {
    const b = req.body || {};
    const workspace = String(b.workspace || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 60);
    if (!workspace) throw bad('Completa todos los campos (contraseña mínimo 12 caracteres)', 'missing_fields');
    const { name, email, password } = readAccountFields(b);
    const id = newId('usr');
    await db.tx(async () => {
      if (await db.get('SELECT 1 AS x FROM users WHERE is_bot = 0 LIMIT 1')) throw bad('El espacio de trabajo ya está configurado', 'already_setup');
      await db.setSetting('workspace', { ...((await db.getSetting('workspace', null)) || {}), name: workspace, createdAt: Date.now() });
      await db.run("INSERT INTO users (id, email, name, role, pw_hash, created_at) VALUES (?, ?, ?, 'owner', ?, ?)", [id, email, name, auth.hashPw(password), Date.now()]);
      await conversations.createChannel({ name: 'general', type: 'public', topic: 'Anuncios y temas de toda la empresa', createdBy: id, isDefault: true, silent: true });
      await conversations.createChannel({ name: 'random', type: 'public', topic: 'Conversación libre', createdBy: id, isDefault: true, silent: true });
    });
    kit.invalidateTz();
    const user = await access.getUser(id);
    await startSession(req, res, user);
    await audit(id, 'workspace.setup', { workspace, ...reqMeta(req) });
    await bus.emit('user.created', { user });
    return { ok: true };
  }));

  // ---------- login / logout ----------
  app.post('/api/login', h(async (req, res) => {
    const b = req.body || {};
    limited(ipLimiter, `login:${req.ip}`);
    const email = util.normEmail(b.email);
    limited(emailLimiter, `login:${email}`);
    const u = email ? await access.getUserByEmail(email) : null;
    const ok = auth.checkPw(String(b.password || ''), u ? await auth.getPwHash(u.id) : null);
    if (!u || !ok || !access.isActive(u) || u.is_bot) {
      await audit(u && !u.is_bot ? u.id : null, 'auth.login_failed', { email: email.slice(0, 120), reason: !u ? 'unknown' : !ok ? 'password' : 'inactive', ...reqMeta(req) });
      if (u && ok && u.role === 'guest' && u.guest_expires_at && u.guest_expires_at <= Date.now()) {
        throw new AppError('Tu acceso de invitado venció. Pide a quien te invitó que lo renueve.', { status: 401, code: 'guest_expired' });
      }
      if (u && ok && u.deactivated) throw new AppError('Tu cuenta está desactivada. Habla con un administrador de tu espacio de trabajo.', { status: 401, code: 'deactivated' });
      throw new AppError('Correo o contraseña incorrectos', { status: 401, code: 'bad_credentials' });
    }
    // second step: a TOTP / recovery code when the person turned on 2FA (the password alone is not enough)
    if (await kit.twoFactor.enabled(u.id)) {
      if (!String(b.code || '').trim()) throw new AppError('Escribe el código de tu app de autenticación', { status: 401, code: 'code_required' });
      limited(codeLimiter, `login2fa:${u.id}`);
      const how = await kit.twoFactor.consume(u.id, b.code);
      if (!how) {
        await audit(u.id, 'auth.login_failed', { email: email.slice(0, 120), reason: '2fa', ...reqMeta(req) });
        throw new AppError('El código no es válido', { status: 401, code: 'bad_code' });
      }
      codeLimiter.reset(`login2fa:${u.id}`); // only failed codes count toward the lock
      if (how === 'recovery') await audit(u.id, 'auth.2fa_recovery_used', reqMeta(req));
    }
    await startSession(req, res, u);
    await audit(u.id, 'auth.login', reqMeta(req));
    return { ok: true };
  }));

  app.post('/api/logout', h(async (req, res) => {
    const hash = auth.currentSessionHash(req);
    const u = await auth.userFromReq(req);
    await auth.endSession(req, res);
    if (hash) rt.disconnectSession(hash);
    if (u) await audit(u.id, 'auth.logout', reqMeta(req));
    return { ok: true };
  }));

  // ---------- sessions (Preferencias > Cuenta: dispositivos con sesión abierta) ----------
  const sessionId = (hash) => sha256(`sid:${hash}`).slice(0, 24);
  app.get('/api/account/sessions', auth.requireAuth, h(async (req) => {
    const current = auth.currentSessionHash(req);
    const live = new Set(rt.socketsOf(req.user.id).map((s) => s.data.sessionHash));
    const rows = await db.all('SELECT token_hash, created_at, last_seen_at, user_agent, ip FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC', [req.user.id]);
    const sessions = rows.map((s) => ({
      id: sessionId(s.token_hash),
      current: s.token_hash === current,
      active: live.has(s.token_hash) || s.token_hash === current || s.last_seen_at > Date.now() - 5 * 60e3,
      createdAt: s.created_at,
      lastSeenAt: s.last_seen_at,
      ip: s.ip || '',
      ...parseUa(s.user_agent),
    }));
    sessions.sort((a, b) => (b.current - a.current) || (b.lastSeenAt - a.lastSeenAt));
    return { sessions };
  }));

  app.post('/api/account/sessions/:id/revoke', auth.requireAuth, h(async (req) => {
    const current = auth.currentSessionHash(req);
    const row = (await db.all('SELECT token_hash FROM sessions WHERE user_id = ?', [req.user.id])).find((s) => sessionId(s.token_hash) === String(req.params.id));
    if (!row) throw new AppError('Esa sesión ya no existe', { status: 404, code: 'not_found' });
    if (row.token_hash === current) throw bad('Para cerrar esta sesión usa «Cerrar sesión»', 'current_session');
    await db.run('DELETE FROM sessions WHERE token_hash = ?', [row.token_hash]);
    rt.disconnectSession(row.token_hash);
    await audit(req.user.id, 'auth.session_revoked', { ...reqMeta(req) });
    return { ok: true };
  }));

  app.post('/api/account/sessions/revoke-others', auth.requireAuth, h(async (req) => {
    const keep = auth.currentSessionHash(req);
    const gone = await db.run('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ? RETURNING token_hash', [req.user.id, keep || '']);
    const count = (gone.rows || []).length;
    for (const s of rt.socketsOf(req.user.id)) if (s.data.sessionHash !== keep) s.disconnect(true);
    await audit(req.user.id, 'auth.sessions_revoked_others', { count, ...reqMeta(req) });
    return { ok: true, count };
  }));

  // ---------- invitations ----------
  const canInvite = (u) => !access.isGuest(u) && policies.allows(policies.get().invites.who, u);
  // Guests feature setting «los miembros pueden agregar invitados» (Administrar invitados): client links too.
  const membersMayAddGuests = async (u) => access.isAdmin(u) || ((await db.getSetting('guests.settings', {})) || {}).membersCanAddGuests !== false;
  // A link only carries the rights its creator still has: links of deactivated people, of people who became guests,
  // of demoted admins (admin links) or of people the invite policy no longer allows are dead.
  const creatorMayStillInvite = async (i) => {
    const by = i.created_by ? await access.getUser(i.created_by) : null;
    if (!by || by.is_bot || !access.isActive(by) || !canInvite(by)) return false;
    if (i.role === 'guest' && !(await membersMayAddGuests(by))) return false;
    return i.role !== 'admin' || access.isAdmin(by);
  };
  const inviteActive = async (i) => !!i && !i.used && !i.revoked && (i.expires_at === null || i.expires_at > Date.now()) && (await creatorMayStillInvite(i));
  const findInvite = async (token) => {
    const i = await db.get('SELECT * FROM invites WHERE token_hash = ?', [sha256(String(token || ''))]);
    return (await inviteActive(i)) ? i : null;
  };
  async function channelNames(ids, viewer) {
    const out = [];
    for (const cid of ids) {
      const c = await access.getChannel(cid);
      if (c && c.type !== 'dm' && c.type !== 'group' && (await access.canSeeChannel(viewer, c))) out.push(c.name);
    }
    return out;
  }

  // POST /api/invites {role, channelIds, company, uses:'single'|'unlimited', expiresDays: 0|7|30} -> {url}
  app.post('/api/invites', auth.requireAuth, h(async (req) => {
    const u = req.user;
    if (access.isGuest(u)) throw forbid('Los invitados no pueden invitar a otras personas');
    if (!canInvite(u)) throw forbid('En este espacio de trabajo solo los administradores pueden invitar personas');
    const b = req.body || {};
    const role = b.role || 'member';
    const expiresDays = b.expiresDays === undefined ? 7 : Number(b.expiresDays);
    if (role !== 'member' && role !== 'guest' && !(role === 'admin' && access.isAdmin(u))) throw bad('Tipo de invitación inválido', 'bad_role');
    const requested = [...new Set((Array.isArray(b.channelIds) ? b.channelIds : []).map(String))].slice(0, 200);
    if (role === 'guest' && !(await membersMayAddGuests(u))) throw forbid('Solo los administradores pueden invitar clientes a los canales');
    if (role === 'guest' && !requested.length) throw bad('Elige al menos un canal para el cliente', 'no_channels');
    if (![0, 7, 30].includes(expiresDays)) throw bad('Vencimiento inválido', 'bad_expiry');
    const allowed = [];
    for (const cid of requested) {
      const c = await access.getChannel(cid);
      if (c && (c.type === 'public' || c.type === 'private') && !c.archived && (await access.canSeeChannel(u, c))
        && !(role === 'guest' && c.is_default)) allowed.push(cid); // clients never join #general / default channels
    }
    if (role === 'guest' && !allowed.length) throw bad('Elige al menos un canal para el cliente', 'no_channels');
    const token = randomToken(24);
    const shared = b.uses === 'unlimited';
    const url = `${config.baseUrl(req)}/?invite=${token}`;
    const id = newId('inv');
    await db.tx(async () => {
      await db.run(`INSERT INTO invites (id, token_hash, role, channel_ids, company, created_by, created_at, expires_at, max_uses, uses, url)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      [id, sha256(token), role, JSON.stringify(allowed), String(b.company || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 80), u.id, Date.now(),
        expiresDays ? Date.now() + expiresDays * 864e5 : null, shared ? null : 1, shared ? url : null]);
      // client links carry guest data like «Invitar clientes» (multi-channel; the org comes from the company name)
      if (role === 'guest') await db.run("INSERT INTO guest_invites (invite_id, guest_type, org_id, guest_expires_at) VALUES (?, 'multi', NULL, NULL)", [id]);
    });
    await audit(u.id, 'invite.create', { inviteId: id, role, channels: allowed.length, shared, expiresDays });
    return { url, id };
  }));

  // GET /api/invites — active shareable links (admins: all; members: their own)
  app.get('/api/invites', auth.requireAuth, h(async (req) => {
    const u = req.user;
    if (access.isGuest(u)) throw forbid();
    const rows = await db.all(`SELECT * FROM invites WHERE url IS NOT NULL AND used = 0 AND revoked = 0 AND (expires_at IS NULL OR expires_at > ?)
      AND (?::int = 1 OR created_by = ?) ORDER BY created_at DESC`, [Date.now(), access.isAdmin(u) ? 1 : 0, u.id]);
    const invites = [];
    for (const i of rows) {
      invites.push({
        id: i.id, url: i.url, role: i.role, company: i.company, uses: i.uses || 0, expires: i.expires_at, createdAt: i.created_at,
        by: (await access.getUser(i.created_by))?.name, byId: i.created_by, channels: await channelNames(util.parseJson(i.channel_ids, []) || [], u),
      });
    }
    return { canInvite: canInvite(u), invites };
  }));

  app.post('/api/invites/:id/revoke', auth.requireAuth, h(async (req) => {
    const u = req.user;
    const inv = await db.get('SELECT * FROM invites WHERE id = ?', [String(req.params.id)]);
    if (!inv || access.isGuest(u) || !(access.isAdmin(u) || inv.created_by === u.id)) throw new AppError('Invitación no encontrada', { status: 404, code: 'not_found' });
    await db.run('UPDATE invites SET revoked = 1 WHERE id = ?', [inv.id]);
    await audit(u.id, 'invite.revoke', { inviteId: inv.id });
    return { ok: true };
  }));

  app.get('/api/invites/:token', h(async (req) => {
    limited(linkLimiter, `invite:${req.ip}`);
    const inv = await findInvite(req.params.token);
    if (!inv) throw new AppError('Invitación inválida o vencida', { status: 404, code: 'invalid_invite' });
    return { workspace: await db.getSetting('workspace', null), role: inv.role, company: inv.company, by: (await access.getUser(inv.created_by))?.name };
  }));

  app.post('/api/invites/:token/accept', h(async (req, res) => {
    limited(linkLimiter, `invite:${req.ip}`);
    if (!(await findInvite(req.params.token))) throw new AppError('Invitación inválida o vencida', { status: 404, code: 'invalid_invite' });
    const { name, email, password } = readAccountFields(req.body || {});
    if (await access.getUserByEmail(email)) throw bad('Ese correo ya tiene cuenta, inicia sesión', 'email_taken');
    const id = newId('usr');
    const pwHash = auth.hashPw(password);
    const inv = await db.tx(async () => {
      // re-check inside the (serialised) transaction: single-use links and the e-mail cannot be taken twice
      const found = await findInvite(req.params.token);
      if (!found) throw new AppError('Invitación inválida o vencida', { status: 404, code: 'invalid_invite' });
      if (await access.getUserByEmail(email)) throw bad('Ese correo ya tiene cuenta, inicia sesión', 'email_taken');
      await db.run('INSERT INTO users (id, email, name, role, company, pw_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, email, name, found.role, found.company || '', pwHash, Date.now()]);
      const uses = (found.uses || 0) + 1;
      await db.run('UPDATE invites SET uses = ?, used = ? WHERE id = ?', [uses, found.max_uses !== null && uses >= found.max_uses ? 1 : 0, found.id]);
      return found;
    });
    const user = await access.getUser(id);
    // channels the creator can still see now (a private channel they left is no longer theirs to open)
    const by = await access.getUser(inv.created_by);
    const invited = [];
    for (const cid of util.parseJson(inv.channel_ids, []) || []) {
      const c = await access.getChannel(cid);
      if (c && (await access.canSeeChannel(by, c)) && (c.type !== 'private' || (await access.isMember(by, c)))) invited.push(cid);
    }
    const defaults = inv.role === 'guest' ? [] : (await db.all("SELECT id FROM channels WHERE is_default = 1 AND archived = 0 AND type = 'public'")).map((r) => r.id);
    for (const cid of [...new Set([...invited, ...defaults])]) {
      const c = await access.getChannel(cid);
      if (c && (c.type === 'public' || c.type === 'private') && !c.archived) {
        try { await conversations.addMembers(c, [id], { actorId: id }); } catch (e) { if (!e.expose) throw e; }
      }
    }
    await startSession(req, res, user);
    await rt.userChanged(id);
    await audit(id, 'invite.accept', { inviteId: inv.id, role: inv.role, by: inv.created_by, ...reqMeta(req) });
    await bus.emit('user.created', { user, invite: { id: inv.id, role: inv.role, company: inv.company, by: inv.created_by } });
    return { ok: true };
  }));

  // ---------- password recovery ----------
  async function createResetLink(user, req) {
    const token = randomToken(24);
    await db.tx(async () => {
      await db.run('DELETE FROM resets WHERE user_id = ? AND used = 0', [user.id]); // only the newest link per user stays valid
      await db.run('INSERT INTO resets (token_hash, user_id, expires_at, used, created_at) VALUES (?, ?, ?, 0, ?)', [sha256(token), user.id, Date.now() + 24 * 36e5, Date.now()]);
    });
    return `${config.baseUrl(req)}/?reset=${token}`;
  }
  kit.createResetLink = createResetLink;
  const findReset = (token) => db.get('SELECT * FROM resets WHERE token_hash = ? AND used = 0 AND expires_at > ?', [sha256(String(token || '')), Date.now()]);
  const RESET_GONE = 'El enlace para restablecer la contraseña es inválido o venció. Pide uno nuevo.';

  app.post('/api/admin/reset-link', auth.requireAuth, h(async (req) => {
    const target = await access.getUser(String(req.body?.userId || ''));
    if (!access.isAdmin(req.user) || !target || target.is_bot) throw forbid();
    if (target.role === 'owner' && req.user.role !== 'owner') throw forbid('Solo el propietario puede restablecer su propia contraseña');
    if (target.role === 'admin' && req.user.role !== 'owner' && target.id !== req.user.id) throw forbid('Solo el propietario puede restablecer la contraseña de un administrador');
    await audit(req.user.id, 'password.reset_link', { userId: target.id });
    return { url: await createResetLink(target, req) };
  }));

  app.get('/api/reset/:token', h(async (req) => {
    limited(linkLimiter, `reset-view:${req.ip}`);
    const r = await findReset(req.params.token);
    const u = r && (await access.getUser(r.user_id));
    if (!u) throw new AppError(RESET_GONE, { status: 404, code: 'invalid_reset' });
    return { name: u.name, email: u.email, workspace: await db.getSetting('workspace', null) };
  }));

  app.post('/api/reset/:token', h(async (req, res) => {
    limited(ipLimiter, `reset:${req.ip}`);
    const r = await findReset(req.params.token);
    const u = r && (await access.getUser(r.user_id));
    if (!u) throw new AppError(RESET_GONE, { status: 404, code: 'invalid_reset' });
    const pw = auth.validatePassword(req.body?.password, { email: u.email });
    await db.tx(async () => {
      // single use: only the request that marks the link used may change the password
      const mark = await db.run('UPDATE resets SET used = 1 WHERE token_hash = ? AND used = 0', [r.token_hash]);
      if (!mark.changes) throw new AppError(RESET_GONE, { status: 404, code: 'invalid_reset' });
      await auth.setPassword(u.id, pw);
      await auth.revokeSessions(u.id); // log out every device that used the old password
    });
    rt.disconnectUser(u.id);
    await audit(u.id, 'password.reset', reqMeta(req));
    if (!access.isActive(u)) return { ok: true };
    // with 2FA a new password alone never signs in: the person logs in with password + code
    if (await kit.twoFactor.enabled(u.id)) return { ok: true, needLogin: true };
    await startSession(req, res, u);
    return { ok: true };
  }));

  app.post('/api/password', auth.requireAuth, h(async (req) => {
    const { current, next } = req.body || {};
    limited(ipLimiter, `password:${req.user.id}`);
    if (!(await auth.verifyPassword(req.user.id, String(current || '')))) throw bad('La contraseña actual no es correcta', 'bad_password');
    let pw;
    try { pw = auth.validatePassword(next, { email: req.user.email }); } catch (e) { throw bad(e.message.replace('La contraseña', 'La nueva contraseña'), 'weak_password'); }
    const keep = auth.currentSessionHash(req);
    await db.tx(async () => {
      await auth.setPassword(req.user.id, pw);
      await auth.revokeSessions(req.user.id, keep); // keep this session, close the others
    });
    for (const s of rt.socketsOf(req.user.id)) if (s.data.sessionHash !== keep) s.disconnect(true);
    await audit(req.user.id, 'password.change', reqMeta(req));
    return { ok: true };
  }));

  // Local-only owner recovery (npm run reset-password -- email): random key written to DATA_DIR/.local-admin-key at start.
  const LOCAL_KEY = crypto.randomBytes(32).toString('hex');
  try { fs.writeFileSync(path.join(config.DATA_DIR, '.local-admin-key'), LOCAL_KEY, { mode: 0o600 }); } catch (e) { console.error('No se pudo escribir .local-admin-key:', e.message); }
  const isLoopback = (ip) => /^(127\.|::1$|::ffff:127\.)/.test(String(ip || ''));
  app.post('/api/local/reset-link', h(async (req, res) => {
    const k = String(req.headers['x-local-admin-key'] || '');
    if (!isLoopback(req.ip) || !util.safeEqual(k, LOCAL_KEY)) { res.status(404).end(); return undefined; }
    const u = await access.getUserByEmail(req.body?.email);
    if (!u || u.is_bot) throw new AppError('No existe un usuario con ese correo', { status: 404, code: 'not_found' });
    await audit(null, 'password.local_reset_link', { userId: u.id });
    return { url: await createResetLink(u, req) };
  }));
}

module.exports = { register, parseUa };
