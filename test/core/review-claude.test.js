// Regression tests for the Claude review of core auth/access (admin review): session/cookie handling and privilege
// escalation through accounts that lost their rights.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, Client, sleep } = require('./helpers');

let srv; const sockets = [];
let owner;

test.before(async () => {
  srv = await startServer({ label: 'core-review-claude' });
  owner = await setupWorkspace(srv.base);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('a malformed session cookie (bad %-escape) never crashes the server (HTTP + socket handshake)', async () => {
  const bad = 'nexo_session=%E0%A4%A';
  const { io: ioc } = require('socket.io-client');
  const s = ioc(srv.base, { transports: ['websocket'], extraHeaders: { cookie: bad }, reconnection: false, forceNew: true });
  sockets.push(s);
  const err = await new Promise((resolve) => { s.once('connect_error', (e) => resolve(e)); s.once('connect', () => resolve(null)); });
  assert.ok(err, 'the handshake is refused');
  await sleep(100);
  const ok = await fetch(`${srv.base}/api/state`, { headers: { cookie: owner.cookie } });
  assert.equal(ok.status, 200, 'server still up');
  const r = await new Client(srv.base).get('/api/state', { cookie: bad });
  assert.ok(r.status < 500, `treated as signed out, got ${r.status}`);
  assert.ok(!(r.body && r.body.me), 'no user');
});

test('strict Content-Security-Policy on the app and HSTS only over HTTPS', async () => {
  const s = await startServer({ label: 'csp' });
  try {
    const r = await fetch(`${s.base}/`);
    const csp = r.headers.get('content-security-policy');
    assert.match(csp, /script-src 'self'(;|$)/, 'no inline or eval scripts');
    assert.doesNotMatch(csp, /script-src[^;]*unsafe/, 'no unsafe-* for scripts');
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(r.headers.get('strict-transport-security'), null, 'no HSTS on plain http');
    const tls = await fetch(`${s.base}/`, { headers: { 'x-forwarded-proto': 'https' } });
    assert.match(tls.headers.get('strict-transport-security') || '', /max-age=\d{7,}/);
  } finally { await s.stop(); }
});
