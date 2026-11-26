// Shared helpers for integrations tests: a workspace with owner / member / guest, a local HTTP receiver that plays
// the role of an external app, and small Slack API / webhook clients.
const http = require('http');
const crypto = require('crypto');
const core = require('../core/helpers');

// Local receiver (loopback is blocked by the SSRF guard in production; tests allow private targets explicitly).
function receiver(handler) {
  const hits = [];
  const waiters = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = raw;
      const ct = String(req.headers['content-type'] || '');
      if (ct.includes('json')) { try { body = JSON.parse(raw); } catch { /* keep raw */ } }
      if (ct.includes('x-www-form-urlencoded')) body = Object.fromEntries(new URLSearchParams(raw));
      const hit = { method: req.method, url: req.url, headers: req.headers, raw, body };
      hits.push(hit);
      for (const w of [...waiters]) if (w.pred(hit)) { waiters.splice(waiters.indexOf(w), 1); clearTimeout(w.t); w.resolve(hit); }
      try {
        const out = handler ? await handler(hit, res) : null;
        if (res.writableEnded) return;
        if (out === undefined || out === null) { res.writeHead(200); res.end(); return; }
        if (typeof out === 'object' && out.status) { res.writeHead(out.status, out.headers || {}); res.end(out.body || ''); return; }
        if (typeof out === 'string') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(out); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out));
      } catch (e) { res.writeHead(500); res.end(String(e)); }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    resolve({
      url: `http://127.0.0.1:${port}`, hits, server,
      handler(fn) { handler = fn; },
      wait(pred = () => true, ms = 6000) {
        const found = hits.find(pred);
        if (found) return Promise.resolve(found);
        return new Promise((res, rej) => {
          const w = { pred, resolve: res, t: setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); rej(new Error('receiver timeout')); }, ms) };
          waiters.push(w);
        });
      },
      close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
    });
  }));
}

function verifySignature(hit, secret) {
  const ts = hit.headers['x-slack-request-timestamp'];
  const sig = hit.headers['x-slack-signature'];
  const want = `v0=${crypto.createHmac('sha256', secret).update(`v0:${ts}:${hit.raw}`).digest('hex')}`;
  return !!ts && sig === want && Math.abs(Date.now() / 1000 - Number(ts)) < 300;
}

// Slack Web API call (JSON by default; form: true for x-www-form-urlencoded).
async function api(base, token, method, params = {}, { form = false } = {}) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  let body;
  if (form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(params).toString(); } else { headers['Content-Type'] = 'application/json; charset=utf-8'; body = JSON.stringify(params); }
  const r = await fetch(`${base}/api/slack/${method}`, { method: 'POST', headers, body });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, ...json, _status: r.status };
}

async function hook(base, path, payload, { form = false, raw } = {}) {
  const headers = {};
  let body;
  if (raw !== undefined) { headers['Content-Type'] = 'application/json'; body = raw; } else if (form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString(); } else { headers['Content-Type'] = 'application/json'; body = JSON.stringify(payload); }
  const r = await fetch(`${base}${path}`, { method: 'POST', headers, body });
  return { status: r.status, text: await r.text() };
}

// owner + member + guest (guest only in #cliente-acme), sockets for each.
async function workspace(srv, sockets = []) {
  const owner = await core.setupWorkspace(srv.base);
  const so = await core.connect(srv.base, owner.cookie); sockets.push(so);
  const general = so.bootstrap.channels.find((c) => c.name === 'general');
  const acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).channel;
  const secreto = (await so.ok('channel:create', { name: 'secreto', isPrivate: true })).channel;
  const member = await core.invitePerson(owner, { name: 'Mario', email: 'mario@bizmerk.co' });
  const guest = await core.invitePerson(owner, { role: 'guest', channelIds: [acme.id], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  const sm = await core.connect(srv.base, member.cookie); sockets.push(sm);
  const sg = await core.connect(srv.base, guest.cookie); sockets.push(sg);
  const ids = { owner: (await core.me(owner)).id, member: (await core.me(member)).id, guest: (await core.me(guest)).id };
  return { owner, member, guest, so, sm, sg, general, acme, secreto, ids };
}

async function createApp(owner, body = {}) {
  const r = await owner.post('/api/integrations/apps', { name: 'Robot Deploy', description: 'Avisa despliegues', ...body });
  if (r.status !== 200) throw new Error(`createApp ${r.status} ${r.text}`);
  return { app: r.body.app, token: r.body.token };
}

const patch = (c, url, body) => c.req('PATCH', url, body);
const del = (c, url) => c.req('DELETE', url);

module.exports = { ...core, receiver, verifySignature, api, hook, workspace, createApp, patch, del };
