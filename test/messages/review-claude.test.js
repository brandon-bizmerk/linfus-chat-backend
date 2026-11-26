// Regression tests for the Claude security review of messages / threads / search (cloud/review-msgs).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me } = require('../core/helpers');

let srv; const sockets = [];
let owner; let guest; let so; let sg;
const ch = {}; const ids = {};

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };

test.before(async () => {
  srv = await startServer({ label: 'msgs-review' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.secreto = (await so.ok('channel:create', { name: 'secreto', isPrivate: true })).id; // team only
  ch.equipo = (await so.ok('channel:create', { name: 'equipo', isPrivate: false })).id; // public, no clients
  ch.cliente = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id; // has a client
  guest = await invitePerson(owner, { role: 'guest', channelIds: [ch.cliente], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  ids.guest = (await me(guest)).id;
  sg = await sock(guest);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('forwarding a forward cannot carry private content to external guests (forward chain)', async () => {
  const secret = await so.ok('message:send', { channelId: ch.secreto, text: 'margen interno 42% confidencial' });
  // Direct forward of the private message into the client channel is refused (existing rule).
  const direct = await so.emitAck('message:forward', { id: secret.message.id, channelId: ch.cliente });
  assert.equal(direct.code, 'forward_not_allowed');
  // Two hops: private -> public team channel (no clients, allowed) -> client channel.
  const hop1 = await so.ok('message:forward', { id: secret.message.id, channelId: ch.equipo, text: 'mirad esto' });
  const hop2 = await so.emitAck('message:forward', { id: hop1.message.id, channelId: ch.cliente });
  if (hop2 && hop2.ok) {
    // Show what the client could read through the chain before asserting.
    const a = await sg.ok('forward:resolve', { ids: [hop2.message.id] });
    const inner = a.items[hop2.message.id] && a.items[hop2.message.id].source && a.items[hop2.message.id].source.forwardOf;
    const b = inner ? await sg.ok('forward:resolve', { ids: [hop1.message.id] }) : { items: {} };
    const leaked = JSON.stringify(b.items).includes('confidencial');
    assert.fail(`second-hop forward must be refused (client could read the private text: ${leaked})`); // await-ok: node:assert fail() is synchronous (throws)
  }
  assert.equal(hop2.code, 'forward_not_allowed');
});

test('link previews: a hostile page without </head> cannot freeze the server while parsing (linear parseHtml)', () => {
  const { parseHtml } = require('../../src/features/messages/unfurl');
  // A page the attacker serves (up to the 1 MB HTML cap); a member or client only has to post its link.
  for (const tag of ['<meta', '<link', '<title']) {
    const buf = Buffer.from(`<html><head>${tag.repeat(Math.floor(200000 / tag.length))}`);
    const t = Date.now();
    parseHtml(buf, 'https://evil.example/');
    const ms = Date.now() - t;
    assert.ok(ms < 1000, `${tag} x200KB took ${ms} ms (quadratic regex)`);
  }
  // Still extracts the usual metadata.
  const ok = parseHtml(Buffer.from('<html><head><title>Hola &amp; adiós</title><meta property="og:description" content="Desc"><link rel="icon" href="/f.png"></head>'), 'https://a.example/x');
  assert.equal(ok.title, 'Hola & adiós');
  assert.equal(ok.description, 'Desc');
  assert.equal(ok.icon, 'https://a.example/f.png');
});

test('link previews: URL extraction from a 40 000-char message is linear (no per-message event-loop freeze)', () => {
  const { extractUrls } = require('../../src/features/messages/unfurl');
  // Runs synchronously on every message.created / message.updated, for any member or client.
  const payloads = {
    parens: `http://a${')'.repeat(39990)}x`,
    dots: `http://a${'.'.repeat(39990)}x`,
    angles: '<'.repeat(40000),
    tokens: '<http://a|'.repeat(4000),
  };
  // best of 3 runs: a scheduling spike on a busy machine (full parallel suite) must not fail the test, while a
  // super-linear regex still would (it takes seconds on these inputs, not milliseconds)
  for (const [k, text] of Object.entries(payloads)) {
    let ms = Infinity;
    for (let i = 0; i < 3; i++) {
      const t = process.hrtime.bigint();
      extractUrls(text);
      ms = Math.min(ms, Number(process.hrtime.bigint() - t) / 1e6);
    }
    assert.ok(ms < 150, `${k}: ${ms.toFixed(1)} ms`);
  }
  assert.deepEqual(extractUrls('mira https://a.example/x). y <https://b.example/p|Etiqueta> `https://c.example`'),
    ['https://b.example/p', 'https://a.example/x']);
});

// Client mrkdwn renderer (public/js/core/format.js) loaded through data: URLs with tiny stubs for its imports.
async function loadFormat() {
  const fs = require('fs');
  const path = require('path');
  const R = path.join(__dirname, '..', '..', 'public', 'js', 'core');
  const url = (s) => JSON.stringify(`data:text/javascript,${encodeURIComponent(s)}`);
  const dom = url(fs.readFileSync(path.join(R, 'dom.js'), 'utf8'));
  const stub = url(`export const state = { users: new Map(), channels: new Map(), me: null, subscribe() {}, isMember: () => false };
    export const emoji = { loaded: false, fromShortcode: () => null }; export const i18n = { locale: 'es' }; export const t = (k) => k;`);
  const src = fs.readFileSync(path.join(R, 'format.js'), 'utf8')
    .replace("import { raw, esc } from './dom.js';", `import { raw, esc } from ${dom};`)
    .replace("import { state } from './state.js';", `import { state } from ${stub};`)
    .replace("import { emoji } from './emoji.js';", `import { emoji } from ${stub};`)
    .replace("import { i18n, t } from './i18n.js';", `import { i18n, t } from ${stub};`);
  globalThis.location = globalThis.location || { origin: 'https://app.example' };
  return (await import(`data:text/javascript,${encodeURIComponent(src)}`)).format;
}

test('client renderer: a URL followed by thousands of ")" does not freeze every viewer\'s tab', async () => {
  const format = await loadFormat();
  const t = Date.now();
  format.render(`http://a.example/${')'.repeat(39980)}`);
  const ms = Date.now() - t;
  assert.ok(ms < 500, `render took ${ms} ms`);
  // Balanced parentheses and trailing punctuation keep working.
  const out = String(format.render('ver https://es.wikipedia.org/wiki/Bogot%C3%A1_(ciudad)). (https://a.example/x)'));
  assert.ok(out.includes('href="https://es.wikipedia.org/wiki/Bogot%C3%A1_(ciudad)"'), out);
  assert.ok(out.includes('href="https://a.example/x"'), out);
});

test('client plain text (notifications, previews): unterminated tokens do not freeze the tab', async () => {
  const format = await loadFormat();
  for (const p of ['<@', '<#', '<http://a', '<mailto:a']) {
    const text = p.repeat(Math.ceil(40000 / p.length)).slice(0, 40000);
    let ms = Infinity; // best of 3 (see the extractUrls test): load spikes must not fail it, a super-linear parser would
    for (let i = 0; i < 3; i++) {
      const t = process.hrtime.bigint();
      format.plain(text);
      format.render(text);
      ms = Math.min(ms, Number(process.hrtime.bigint() - t) / 1e6);
    }
    assert.ok(ms < 150, `${p}: ${ms.toFixed(1)} ms`);
  }
  assert.equal(format.plain('hola <@usr_x|Ana> mira <https://a.example|esto> <!subteam^grp_1|@ventas>'), 'hola @Ana mira esto @ventas');
});

test('forward cards never show a client content from a private conversation it is not in (chains made before the fix)', async () => {
  const { db } = srv.ctx;
  const secret = await so.ok('message:send', { channelId: ch.secreto, text: 'precio secreto 1234' });
  const hop1 = await so.ok('message:forward', { id: secret.message.id, channelId: ch.equipo });
  // A forward of hop1 that reached the client channel before the forward-time check existed.
  const carrier = await so.ok('message:send', { channelId: ch.cliente, text: 'reenviado antes' });
  await db.run('INSERT INTO message_forwards (message_id, source_id, forwarded_by, created_at) VALUES (?, ?, ?, ?)', [carrier.message.id, hop1.message.id, so.bootstrap.me.id, Date.now()]);
  const outer = (await sg.ok('forward:resolve', { ids: [carrier.message.id] })).items[carrier.message.id];
  assert.ok(outer, 'the public hop is still shown');
  const inner = (await sg.ok('forward:resolve', { ids: [hop1.message.id] })).items[hop1.message.id];
  assert.ok(!JSON.stringify(inner || {}).includes('precio secreto'), `client read private text: ${JSON.stringify(inner)}`);
  // Team members still see what was forwarded to them.
  const team = (await so.ok('forward:resolve', { ids: [hop1.message.id] })).items[hop1.message.id];
  assert.equal(team.source.text, 'precio secreto 1234');
});
