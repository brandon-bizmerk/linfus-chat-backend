// HTTP plumbing: security headers, same-origin guard for state-changing requests, JSON errors in Spanish.
const config = require('../config');

const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self' ws: wss:",
  "worker-src 'self'",
  "frame-src 'self' blob:",
  "manifest-src 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), display-capture=(self), geolocation=()');
  // Strict CSP for the app: only our own scripts (no inline, no eval), so an escaping bug cannot run injected code.
  // Routes serving user content (files, previews, exports) replace it with their own sandboxed CSP.
  if (!res.getHeader('Content-Security-Policy')) res.setHeader('Content-Security-Policy', APP_CSP);
  // HSTS only over HTTPS (Tailscale Funnel / reverse proxy); plain http://localhost keeps working.
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  next();
}

// Hosts this server legitimately answers to (for Origin checks).
function allowedHosts(req) {
  return [req.headers.host, req.headers['x-forwarded-host'], config.PUBLIC_HOST].filter(Boolean).map((h) => String(h).split(',')[0].trim().toLowerCase());
}
function originAllowed(req) {
  const o = req.headers.origin;
  if (!o) return true;
  let oh = '';
  try { oh = new URL(o).host.toLowerCase(); } catch { return false; }
  return allowedHosts(req).includes(oh);
}

// Reject cross-site state-changing requests (CSRF defense in depth on top of SameSite=Lax cookies).
function sameOrigin(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS' && !originAllowed(req)) {
    return res.status(403).json({ error: 'Origen no permitido', code: 'bad_origin' });
  }
  next();
}

function sendError(res, err) {
  if (res.headersSent) return;
  if (err && err.expose) return res.status(err.status || 400).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'La solicitud es demasiado grande', code: 'too_large' });
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Solicitud inválida', code: 'bad_request' });
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'El archivo supera el límite de 50 MB', code: 'too_large' });
  if (err && err.code === 'LIMIT_FILE_COUNT') return res.status(400).json({ error: 'Máximo 10 archivos por envío', code: 'too_many_files' });
  console.error(err);
  res.status(500).json({ error: 'Algo salió mal en el servidor. Intenta de nuevo.', code: 'server_error' });
}

// Wrap a (possibly async) route handler: thrown AppErrors become JSON errors; returned values are sent as JSON.
const handler = (fn) => (req, res, next) => {
  Promise.resolve()
    .then(() => fn(req, res, next))
    .then((out) => { if (out !== undefined && !res.headersSent) res.json(out); })
    .catch((e) => sendError(res, e));
};

function errorHandler(err, req, res, next) { // eslint-disable-line no-unused-vars
  sendError(res, err);
}

module.exports = { securityHeaders, sameOrigin, originAllowed, allowedHosts, sendError, handler, asyncHandler: handler, errorHandler };
