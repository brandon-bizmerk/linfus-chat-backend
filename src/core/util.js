// Small shared helpers.
const crypto = require('crypto');

// Ids: prefix_ + base36 time + random hex (same format as the legacy MVP, so imported ids look alike).
const newId = (prefix) => `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(5).toString('hex')}`;
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('hex');

const HTML_ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => HTML_ESC[c]);

// Error whose message is safe to show to the user (Spanish). Anything else becomes a generic error.
class AppError extends Error {
  constructor(message, { status = 400, code } = {}) {
    super(message);
    this.expose = true;
    this.status = status;
    this.code = code;
  }
}
const userError = (message, status = 400, code) => new AppError(message, { status, code });
const forbidden = (message = 'No tienes permiso para hacer esto') => new AppError(message, { status: 403, code: 'forbidden' });
const notFound = (message = 'No encontrado') => new AppError(message, { status: 404, code: 'not_found' });

// Sliding-window limiter: limiter({ max, windowMs })(key) -> true when the key is over the limit.
function limiter({ max = 10, windowMs = 60000 } = {}) {
  const hits = new Map();
  const fn = (key) => {
    const now = Date.now();
    let arr = hits.get(key);
    if (!arr) { arr = []; hits.set(key, arr); }
    while (arr.length && arr[0] <= now - windowMs) arr.shift();
    arr.push(now);
    return arr.length > max;
  };
  fn.reset = (key) => (key === undefined ? hits.clear() : hits.delete(key));
  const sweep = setInterval(() => {
    const cut = Date.now() - windowMs;
    for (const [k, arr] of hits) { while (arr.length && arr[0] <= cut) arr.shift(); if (!arr.length) hits.delete(k); }
  }, Math.max(windowMs, 10000));
  sweep.unref?.();
  return fn;
}

const clampStr = (v, max) => String(v ?? '').slice(0, max);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const parseJson = (s, fallback) => { if (s === null || s === undefined || s === '') return fallback; try { return JSON.parse(s); } catch { return fallback; } };
const uniq = (arr) => [...new Set(arr)];
const EMAIL_RE = /^[^\s@<>"'`]+@[^\s@<>"'`]+\.[^\s@<>"'`]+$/;
const isEmail = (s) => typeof s === 'string' && s.length <= 254 && EMAIL_RE.test(s);
const normEmail = (s) => String(s || '').trim().toLowerCase();

// Constant-time string compare.
function safeEqual(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

module.exports = {
  newId, sha256, randomToken, escapeHtml, html: escapeHtml, AppError, userError, forbidden, notFound,
  limiter, clampStr, isObj, parseJson, uniq, isEmail, normEmail, safeEqual,
};
