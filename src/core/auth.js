// Authentication: scrypt password hashes ("salt:hex", compatible with the legacy MVP), cookie sessions stored as
// sha256(token) (the cookie keeps its legacy name 'nexo_session' so people stay logged in after the upgrade).
const crypto = require('crypto');
const db = require('../db');
const config = require('../config');
const access = require('./access');
const { sha256, randomToken, limiter, AppError } = require('./util');

const COOKIE = 'nexo_session';
const DAY = 864e5;

function hashPw(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return `${salt}:${crypto.scryptSync(String(pw), salt, 64).toString('hex')}`;
}
function checkPw(pw, stored) {
  if (!stored || typeof stored !== 'string' || !stored.includes(':')) {
    crypto.scryptSync(String(pw || ''), 'timing-pad', 64); // keep timing similar for unknown users
    return false;
  }
  const [salt, key] = stored.split(':');
  const want = Buffer.from(key, 'hex');
  const got = crypto.scryptSync(String(pw || ''), salt, 64);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}
const getPwHash = async (userId) => (await db.get('SELECT pw_hash FROM users WHERE id = ?', [userId]))?.pw_hash || null;
const setPassword = (userId, pw) => db.run('UPDATE users SET pw_hash = ? WHERE id = ?', [hashPw(pw), userId]);
async function verifyPassword(userId, pw) { return checkPw(pw, await getPwHash(userId)); }

function cookieToken(header = '') {
  for (const part of String(header || '').split(';')) {
    const s = part.trim();
    if (s.startsWith(`${COOKIE}=`)) {
      // a malformed %-escape must not throw: socketAuth runs outside any try/catch (an uncaught URIError kills the process)
      try { return decodeURIComponent(s.slice(COOKIE.length + 1)); } catch { return ''; }
    }
  }
  return '';
}

const maxAgeMs = () => config.SESSION_DAYS * DAY;

// Resolve an active user from a raw session token. Sessions idle for SESSION_DAYS expire.
async function sessionUser(token) {
  if (!token || typeof token !== 'string' || token.length > 200) return null;
  const hash = sha256(token);
  const s = await db.get('SELECT user_id, last_seen_at FROM sessions WHERE token_hash = ?', [hash]);
  if (!s) return null;
  const now = Date.now();
  if (s.last_seen_at < now - maxAgeMs()) { await db.run('DELETE FROM sessions WHERE token_hash = ?', [hash]); return null; }
  const u = await access.getUser(s.user_id);
  if (!u || !access.isActive(u) || u.is_bot) return null;
  if (now - s.last_seen_at > 5 * 60e3) await db.run('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?', [now, hash]);
  return u;
}

function cookieHeader(req, token, maxAgeSec) {
  const secure = (req && req.secure) || config.NODE_ENV === 'production';
  return `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`;
}

// Create a session and set the cookie on the response.
async function startSession(req, res, user) {
  const token = randomToken(32);
  const now = Date.now();
  await db.run('INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?)',
    [sha256(token), user.id, now, now, String(req.headers['user-agent'] || '').slice(0, 300), String(req.ip || '').slice(0, 64)]);
  res.setHeader('Set-Cookie', cookieHeader(req, token, Math.floor(maxAgeMs() / 1000)));
  return token;
}

// Sliding renewal: re-issue the same token with a fresh Max-Age (called from /api/state). (synchronous, no database)
function refreshCookie(req, res) {
  const token = cookieToken(req.headers.cookie);
  if (token) res.setHeader('Set-Cookie', cookieHeader(req, token, Math.floor(maxAgeMs() / 1000)));
}

async function endSession(req, res) {
  const token = cookieToken(req.headers.cookie);
  if (token) await db.run('DELETE FROM sessions WHERE token_hash = ?', [sha256(token)]);
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
}

// Log out every device of a user except (optionally) the session with keepHash.
async function revokeSessions(userId, keepHash = null) {
  if (keepHash) await db.run('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', [userId, keepHash]);
  else await db.run('DELETE FROM sessions WHERE user_id = ?', [userId]);
}
const currentSessionHash = (req) => { const t = cookieToken(req.headers.cookie); return t ? sha256(t) : null; };

const userFromReq = (req) => sessionUser(cookieToken(req.headers.cookie));

// API tokens (Authorization: Bearer xox…) for file downloads only (Slack's url_private). Integrations plugs the
// resolver in; it returns the token's user or null (may be async). Session cookies always win; nothing else accepts bearer tokens.
let bearerResolver = null;
function registerBearerResolver(fn) { bearerResolver = fn; }
async function fileUserFromReq(req) {
  const u = await userFromReq(req);
  if (u || !bearerResolver) return u;
  const m = /^Bearer\s+(xox[bp]-\S+)$/i.exec(String(req.headers.authorization || ''));
  if (!m || (req.method !== 'GET' && req.method !== 'HEAD')) return null;
  try { return (await bearerResolver(m[1])) || null; } catch { return null; }
}

// Express middlewares (async: Express 5 forwards a rejected promise to the error handler).
async function requireAuth(req, res, next) {
  const u = await userFromReq(req);
  if (!u) return res.status(401).json({ error: 'Tu sesión terminó. Vuelve a iniciar sesión.', code: 'unauthorized' });
  req.user = u;
  next();
}
async function optionalAuth(req, res, next) { req.user = (await userFromReq(req)) || null; next(); }
// Extra condition for admin routes (e.g. "admins must use 2FA"): fn(user) -> Spanish reason to refuse, or null
// (may be async; it is awaited).
let adminGuard = null;
function registerAdminGuard(fn) { adminGuard = fn; }
// Same rule for socket handlers: the reason to refuse an admin action, or null.
async function adminBlockReason(user) { return adminGuard ? adminGuard(user) : null; }
async function requireAdmin(req, res, next) {
  const u = await userFromReq(req);
  if (!u) return res.status(401).json({ error: 'Tu sesión terminó. Vuelve a iniciar sesión.', code: 'unauthorized' });
  req.user = u;
  if (!access.isAdmin(u)) return res.status(403).json({ error: 'Solo los administradores pueden hacer esto', code: 'forbidden' });
  const why = adminGuard ? await adminGuard(u) : null;
  if (why) return res.status(403).json({ error: why, code: '2fa_required' });
  next();
}
async function requireNonGuest(req, res, next) {
  const u = await userFromReq(req);
  if (!u) return res.status(401).json({ error: 'Tu sesión terminó. Vuelve a iniciar sesión.', code: 'unauthorized' });
  req.user = u;
  if (access.isGuest(u)) return res.status(403).json({ error: 'Los invitados no pueden hacer esto', code: 'forbidden' });
  next();
}

// Socket.IO handshake middleware.
async function socketAuth(socket, next) {
  let u = null;
  try { u = await sessionUser(cookieToken(socket.handshake.headers.cookie)); } catch (e) { console.error('[auth] socket', e.message); return next(new Error('unauthorized')); }
  if (!u) return next(new Error('unauthorized'));
  socket.data.userId = u.id;
  socket.data.sessionHash = sha256(cookieToken(socket.handshake.headers.cookie));
  next();
}

const loginLimiter = limiter({ max: 10, windowMs: 60e3 });
function rateLimit(key, { max = 10, windowMs = 60e3 } = {}) {
  const l = rateLimit.cache.get(`${max}:${windowMs}`) || limiter({ max, windowMs });
  rateLimit.cache.set(`${max}:${windowMs}`, l);
  if (l(key)) throw new AppError('Demasiados intentos, espera un minuto', { status: 429, code: 'rate_limited' });
}
rateLimit.cache = new Map();

// Password policy (OWASP ASVS 2.1): 12-200 characters, not a common / brand / keyboard password, not the e-mail.
// Only new passwords are checked: older, shorter ones keep working until the person changes them.
const COMMON = new Set(['password', 'contrasena', 'clave', 'micontrasena', 'miclave', 'qwerty', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm',
  'abc', 'abcdef', 'abcdefghijkl', 'admin', 'administrador', 'bizmerk', 'welcome', 'bienvenido', 'iloveyou', 'teamo', 'letmein',
  'colombia', 'mexico', 'usuario', 'user', 'secret', 'secreto', 'monkey', 'dragon', 'football', 'futbol', 'princess', 'master', 'login']);
const deaccent = (x) => x.normalize('NFD').replace(/[̀-ͯ]/g, '');
function validatePassword(pw, { email = '' } = {}) {
  const s = String(pw || '');
  if (s.length < 12) throw new AppError('La contraseña debe tener mínimo 12 caracteres');
  if (s.length > 200) throw new AppError('La contraseña es demasiado larga');
  const low = deaccent(s.toLowerCase());
  const base = low.replace(/[^a-z]+$/g, '').replace(/^[^a-z]+/g, '').replace(/[^a-z]/g, '');
  if (/^\d+$/.test(low) || new Set(low).size <= 3 || COMMON.has(base) || /^(.)\1+$/.test(base)) {
    throw new AppError('Esa contraseña es muy fácil de adivinar. Usa una frase de varias palabras.', { status: 400, code: 'weak_password' });
  }
  const local = deaccent(String(email).toLowerCase().split('@')[0] || '');
  if (local.length >= 4 && (low.includes(local) || base === local.replace(/[^a-z]/g, ''))) {
    throw new AppError('La contraseña no puede contener tu correo', { status: 400, code: 'weak_password' });
  }
  return s;
}

module.exports = {
  COOKIE, hashPw, checkPw, getPwHash, setPassword, verifyPassword, cookieToken, sessionUser, startSession, refreshCookie, endSession,
  revokeSessions, currentSessionHash, userFromReq, fileUserFromReq, registerBearerResolver, requireAuth, optionalAuth, requireAdmin, registerAdminGuard, adminBlockReason, requireNonGuest, socketAuth, loginLimiter,
  rateLimit, validatePassword,
};
