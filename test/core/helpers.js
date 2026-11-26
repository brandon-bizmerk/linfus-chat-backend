// Test helpers shared by core (and feature) tests. Each test file runs in its own process (node --test), so the
// server is started in-process on a random port with a fresh DATA_DIR under tmp/.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { io: ioc } = require('socket.io-client');
const { databaseFor, dropDatabaseFor } = require('../pg');

const ROOT = path.join(__dirname, '..', '..');
// Legacy MVP data for import tests: the real local snapshot when present (git-ignored), else a synthetic fixture.
const LEGACY_SNAPSHOT = [path.join(ROOT, '.data-snapshot', 'db.json'), path.join(ROOT, 'test', 'fixtures', 'legacy-db.json')].find((f) => fs.existsSync(f));

function tempDir(label = 'test') {
  const dir = path.join(ROOT, 'tmp', 'tests', `${label}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function rmDir(dir) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ } }

// Each server gets its own PostgreSQL database (test/pg.js); restarting on the same dataDir reuses it.
// stop({ keep: true }) keeps dataDir + database for a restart test; plain stop() drops both.
async function startServer({ label = 'test', dataDir, before } = {}) {
  const dir = dataDir || tempDir(label);
  if (before) await before(dir);
  const databaseUrl = await databaseFor(dir);
  const { start } = require('../../src/app');
  const srv = await start({ port: 0, dataDir: dir, databaseUrl, quiet: true, host: '127.0.0.1', publicUrl: '' });
  return {
    ...srv, dataDir: dir, databaseUrl, base: srv.url,
    async stop({ keep = false } = {}) { await srv.close(); if (!keep) { await dropDatabaseFor(dir); rmDir(dir); } },
  };
}

// Minimal HTTP client with a cookie jar.
class Client {
  constructor(base) { this.base = base; this.cookie = ''; }
  async req(method, url, body, headers = {}) {
    const h = { ...headers };
    if (this.cookie) h.cookie = this.cookie;
    let payload;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const r = await fetch(this.base + url, { method, headers: h, body: payload, redirect: 'manual' });
    const sc = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
    for (const c of sc) {
      const m = /^nexo_session=([^;]*)/.exec(c);
      if (m) this.cookie = m[1] ? `nexo_session=${m[1]}` : '';
    }
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, body: json, text, headers: r.headers };
  }
  get(url, headers) { return this.req('GET', url, undefined, headers); }
  post(url, body = {}, headers) { return this.req('POST', url, body, headers); }
  get token() { return this.cookie.replace(/^nexo_session=/, ''); }
}

// Socket connected with the client's cookie. Collects every event in s.events; waits for bootstrap.
async function connect(base, cookie) {
  const s = ioc(base, { transports: ['websocket'], extraHeaders: { cookie }, reconnection: false, forceNew: true });
  s.events = [];
  s.onAny((ev, payload) => s.events.push({ ev, payload }));
  s.emitAck = (ev, data = {}) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout ${ev}`)), 8000);
    s.emit(ev, data, (r) => { clearTimeout(t); resolve(r); });
  });
  s.ok = async (ev, data) => { const r = await s.emitAck(ev, data); if (r && r.error) throw new Error(`${ev}: ${r.error}`); return r; };
  s.waitFor = (ev, pred = () => true, ms = 5000) => new Promise((resolve, reject) => {
    const found = s.events.find((e) => e.ev === ev && pred(e.payload));
    if (found) return resolve(found.payload);
    const t = setTimeout(() => { s.offAny(h); reject(new Error(`no ${ev} in ${ms}ms`)); }, ms);
    const h = (e, p) => { if (e === ev && pred(p)) { clearTimeout(t); s.offAny(h); resolve(p); } };
    s.onAny(h);
  });
  s.bootstrap = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no bootstrap')), 8000);
    s.once('bootstrap', (b) => { clearTimeout(t); resolve(b); });
    s.once('connect_error', (e) => { clearTimeout(t); reject(e); });
  });
  return s;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// setup -> owner client
async function setupWorkspace(base, { email = 'owner@bizmerk.co', password = 'clave-segura-1', name = 'Dueña' } = {}) {
  const c = new Client(base);
  const r = await c.post('/api/setup', { workspace: 'Bizmerk', name, email, password });
  if (r.status !== 200) throw new Error(`setup ${r.status} ${r.text}`);
  c.email = email; c.password = password;
  return c;
}

// Invite + accept -> new client logged in
async function invitePerson(inviter, { role = 'member', channelIds = [], company = '', name, email, password = 'clave-segura-2' }) {
  const r = await inviter.post('/api/invites', { role, channelIds, company, uses: 'single', expiresDays: 7 });
  if (r.status !== 200) throw new Error(`invite ${r.status} ${r.text}`);
  const token = new URL(r.body.url).searchParams.get('invite');
  const c = new Client(inviter.base);
  const a = await c.post(`/api/invites/${token}/accept`, { name, email, password });
  if (a.status !== 200) throw new Error(`accept ${a.status} ${a.text}`);
  c.email = email; c.password = password;
  return c;
}

const me = async (c) => (await c.get('/api/state')).body.me;

module.exports = { ROOT, LEGACY_SNAPSHOT, tempDir, rmDir, startServer, Client, connect, sleep, setupWorkspace, invitePerson, me };
