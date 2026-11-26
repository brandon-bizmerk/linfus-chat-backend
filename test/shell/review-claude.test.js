// Regression tests for the Claude review of the shell feature: the service worker must never keep private
// downloads (CSV / ZIP exports, anything marked no-store) in Cache Storage, and never replace the app shell with them.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'features', 'shell', 'sw.js'), 'utf8');
const ORIGIN = 'https://chat.example.com';

// Minimal service-worker sandbox: CacheStorage in memory, fetch answered by `respond(url)`.
function loadSw(respond) {
  const stores = new Map();
  const open = async (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const m = stores.get(name);
    const key = (r) => new URL(typeof r === 'string' ? r : r.url, ORIGIN).pathname + new URL(typeof r === 'string' ? r : r.url, ORIGIN).search;
    return { put: async (r, res) => { m.set(key(r), res); }, match: async (r) => m.get(key(r)), add: async () => {} };
  };
  const caches = { open, keys: async () => [...stores.keys()], delete: async (n) => stores.delete(n) };
  const handlers = {};
  const self = {
    location: { origin: ORIGIN }, addEventListener: (ev, fn) => { handlers[ev] = fn; }, skipWaiting: () => {},
    clients: { claim: async () => {} }, registration: { showNotification: async () => {} },
  };
  const fetch = async (req) => respond(new URL(req.url).pathname);
  vm.runInNewContext(SRC, { self, caches, fetch, URL, Request, Response, console });
  async function get(url, mode = 'cors', method = 'GET') {
    let p = null; const waits = [];
    handlers.fetch({ request: { url: ORIGIN + url, method, mode }, respondWith: (x) => { p = x; }, waitUntil: (x) => waits.push(x) }); // await-ok: the service worker's fetch listener is synchronous (it hands its promise to respondWith)
    if (p) await p;
    await Promise.all(waits);
    await new Promise((r) => setTimeout(r, 10)); // caches.open().then(put) is fire-and-forget
  }
  return { stores, get };
}

test('the service worker never caches private downloads nor lets them replace the app shell', async () => {
  const csv = () => new Response('id,correo\nusr_1,secreta@b.co\n', { headers: { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename=miembros.csv', 'Cache-Control': 'no-store' } });
  const zip = () => new Response('PK\u0003\u0004', { headers: { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename=export.zip', 'Cache-Control': 'no-store' } });
  const html = () => new Response('<!doctype html><title>Bizmerk</title>', { headers: { 'Content-Type': 'text/html' } });
  const json = () => new Response('{"ok":true}', { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
  const sw = loadSw((p) => (p.endsWith('.csv') ? csv() : p.endsWith('/download') ? zip() : p.startsWith('/api/') ? json() : html()));
  // Basic responses: Node's Response has type 'default'; the SW only caches 'basic' — emulate a same-origin response.
  const realGet = sw.get;
  const typeDesc = Object.getOwnPropertyDescriptor(Response.prototype, 'type');
  Object.defineProperty(Response.prototype, 'type', { get() { return 'basic'; }, configurable: true });
  try {
    await realGet('/', 'navigate');
    const shell = [...sw.stores.values()].find((m) => m.has('/'));
    assert.ok(shell, 'the app shell is cached (sanity)');
    await realGet('/api/admin/members.csv?status=all', 'navigate'); // <a download> / opening the link
    assert.equal(shell.get('/').headers.get('Content-Type'), 'text/html', 'the cached app shell is still the app, not a CSV');
    await realGet('/api/admin/exports/exp_1/download');
    await realGet('/api/admin/audit.csv');
    for (const [, m] of sw.stores) {
      for (const [k, res] of m) assert.ok(!/csv|zip/.test(res.headers.get('Content-Type') || '') && !res.headers.get('Content-Disposition'), `no download cached (${k})`);
    }
    await realGet('/api/state');
    assert.ok([...sw.stores.values()].some((m) => m.has('/api/state')), 'ordinary API reads still get an offline copy');
    await realGet('/api/login', 'cors', 'POST'); // someone else signs in on this device (the old session just expired)
    assert.ok(![...sw.stores.values()].some((m) => m.has('/api/state')), 'a new sign-in never sees the previous person\'s offline copies');
  } finally { Object.defineProperty(Response.prototype, 'type', typeDesc); }
});
