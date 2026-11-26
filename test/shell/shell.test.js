// Feature #14 shell: preferences (validation, persistence, cross-device sync, privacy of local time),
// "Todos los no leídos" (only member conversations, never other channels), mark-all-read and the service worker route.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep, Client } = require('../core/helpers');

let srv; const sockets = [];
let owner; let member; let guest;
let so; let so2; let sm; let sg;
const ids = {};
const ch = {};

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };

test.before(async () => {
  srv = await startServer({ label: 'shell' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  ch.secret = (await so.ok('channel:create', { name: 'finanzas', isPrivate: true })).id;
  ch.ventas = (await so.ok('channel:create', { name: 'ventas', isPrivate: false })).id;
  member = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [ch.acme] });
  guest = await invitePerson(owner, { role: 'guest', channelIds: [ch.acme], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  ids.owner = (await me(owner)).id; ids.member = (await me(member)).id; ids.guest = (await me(guest)).id;
  so2 = await sock(owner); sm = await sock(member); sg = await sock(guest);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('bootstrap carries defaults', () => {
  const p = so.bootstrap.prefs;
  assert.ok(p, 'prefs in bootstrap');
  assert.equal(p.theme, 'light');
  assert.equal(p.sidebarTheme, 'bizmerk');
  assert.equal(p.density, 'clean');
  assert.equal(p.lang, 'es');
  assert.equal(p.sidebarShow, 'all');
  assert.equal(p.markReadMode, 'where_left');
  assert.equal(p.tourDone, false);
  assert.equal(sg.bootstrap.prefs.theme, 'light');
});

test('prefs:set validates, persists and syncs the other devices of the same person only', async () => {
  const r = await so.ok('prefs:set', { prefs: { theme: 'dark', sidebarTheme: 'aubergine', density: 'compact', clock24: true, unknownKey: 1 } });
  assert.equal(r.prefs.theme, 'dark');
  assert.equal(r.prefs.sidebarTheme, 'aubergine');
  assert.equal(r.prefs.density, 'compact');
  assert.equal(r.prefs.clock24, true);
  assert.ok(!('unknownKey' in r.prefs));
  const upd = await so2.waitFor('prefs:updated', (p) => p.theme === 'dark');
  assert.equal(upd.density, 'compact');
  await sleep(150);
  assert.ok(!so.events.some((e) => e.ev === 'prefs:updated'), 'sender socket does not receive its own echo');
  assert.ok(!sm.events.some((e) => e.ev === 'prefs:updated'), 'other people never receive my prefs');
  assert.ok(!sg.events.some((e) => e.ev === 'prefs:updated'));
  // persisted: fresh socket bootstrap + HTTP
  const s3 = await sock(owner);
  assert.equal(s3.bootstrap.prefs.theme, 'dark');
  const h = await owner.get('/api/prefs');
  assert.equal(h.status, 200);
  assert.equal(h.body.prefs.sidebarTheme, 'aubergine');
  // someone else still has defaults
  assert.equal((await sm.ok('prefs:get')).prefs.theme, 'light');
});

test('invalid values are rejected with a Spanish error and nothing changes', async () => {
  for (const bad of [{ theme: 'neon' }, { density: 3 }, { markReadMode: 'never' }, { tz: 'Mars/Olympus' }, { sidebarCustom: { bg: 'red' } },
    { lang: 'fr' }, { sidebarShow: 'some' }, { tipsDismissed: ['<script>'] }, { clock24: 'yes' }]) {
    const r = await sm.emitAck('prefs:set', { prefs: bad });
    assert.ok(r.error, `rejected ${JSON.stringify(bad)}`);
    assert.match(r.error, /no válido|inválidas/);
  }
  assert.ok((await sm.emitAck('prefs:set', { prefs: 'x' })).error);
  const p = (await sm.ok('prefs:get')).prefs;
  assert.equal(p.theme, 'light');
  assert.equal(p.markReadMode, 'where_left');
});

test('custom sidebar theme is normalized to lowercase hex', async () => {
  const r = await sm.ok('prefs:set', { prefs: { sidebarTheme: 'custom', sidebarCustom: { bg: '#112233', hover: '#223344', active: '#AABBCC', activeText: '#000000', text: '#FFFFFF', accent: '#FF0000' } } });
  assert.equal(r.prefs.sidebarTheme, 'custom');
  assert.equal(r.prefs.sidebarCustom.active, '#aabbcc');
  assert.equal(r.prefs.sidebarCustom.text, '#ffffff');
});

test('prefs:reset restores defaults (keeps onboarding + language)', async () => {
  await sm.ok('prefs:set', { prefs: { lang: 'en', tourDone: true, theme: 'dark' } });
  const r = await sm.ok('prefs:reset', {});
  assert.equal(r.prefs.theme, 'light');
  assert.equal(r.prefs.sidebarTheme, 'bizmerk');
  assert.equal(r.prefs.lang, 'en');
  assert.equal(r.prefs.tourDone, true);
  const r2 = await sm.ok('prefs:reset', { keys: ['lang'] });
  assert.equal(r2.prefs.lang, 'es');
});

test('HTTP /api/prefs requires a session, a same-origin POST and validates', async () => {
  const anon = new Client(srv.base);
  assert.equal((await anon.get('/api/prefs')).status, 401);
  assert.equal((await anon.post('/api/prefs', { prefs: { theme: 'dark' } })).status, 401);
  const bad = await member.post('/api/prefs', { prefs: { theme: 'x' } });
  assert.equal(bad.status, 400);
  assert.ok(bad.body.error);
  const cross = await member.post('/api/prefs', { prefs: { theme: 'dark' } }, { Origin: 'https://evil.example' });
  assert.equal(cross.status, 403);
  const ok = await member.post('/api/prefs', { prefs: { reduceMotion: true, underlineLinks: true } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.prefs.reduceMotion, true);
  await sm.waitFor('prefs:updated', (p) => p.reduceMotion === true);
});

test('local time privacy: timezone shown to others follows the preference', async () => {
  await sm.ok('prefs:set', { prefs: { detectedTz: 'America/Bogota' } });
  let u = await so.waitFor('user:updated', (x) => x.id === ids.member && x.tz === 'America/Bogota');
  assert.equal(u.tz, 'America/Bogota');
  await sm.ok('prefs:set', { prefs: { tzAuto: false, tz: 'Europe/Madrid' } });
  u = await so.waitFor('user:updated', (x) => x.id === ids.member && x.tz === 'Europe/Madrid');
  await sm.ok('prefs:set', { prefs: { showLocalTime: false } });
  u = await so.waitFor('user:updated', (x) => x.id === ids.member && x.tz === '');
  assert.equal(u.tz, '');
  // the guest shares a channel with Mario: it also sees the timezone hidden
  const gs = await sock(guest);
  assert.equal(gs.bootstrap.users.find((x) => x.id === ids.member).tz, '');
  // but Mario's own prefs keep the private value
  const p = (await sm.ok('prefs:get')).prefs;
  assert.equal(p.tz, 'Europe/Madrid');
  await sm.ok('prefs:set', { prefs: { showLocalTime: true } });
  await so.waitFor('user:updated', (x) => x.id === ids.member && x.tz === 'Europe/Madrid');
});

test('unreads:list only returns member conversations with unread messages, never other channels (guest privacy)', async () => {
  // traffic in: acme (guest is member), secret (guest not), ventas public (guest not, member not joined), general
  await so.ok('message:send', { channelId: ch.acme, text: 'Hola ACME, entrega lista' });
  await so.ok('message:send', { channelId: ch.acme, text: 'Segundo mensaje' });
  await so.ok('message:send', { channelId: ch.secret, text: 'Presupuesto confidencial' });
  await so.ok('message:send', { channelId: ch.ventas, text: 'Meta de ventas' });
  await so.ok('message:send', { channelId: ch.general, text: 'Anuncio general' });
  const g = await sg.ok('unreads:list', {});
  assert.deepEqual(g.channels.map((c) => c.channelId), [ch.acme]);
  const acme = g.channels[0];
  assert.deepEqual(acme.messages.map((m) => m.text), ['Hola ACME, entrega lista', 'Segundo mensaje']);
  assert.equal(acme.unread, 2);
  const flat = JSON.stringify(g);
  assert.ok(!flat.includes('confidencial') && !flat.includes('Meta de ventas') && !flat.includes('Anuncio general'));
  // member: acme + general (member of both), not ventas (only visible, not joined), not secret
  const m = await sm.ok('unreads:list', {});
  const mids = m.channels.map((c) => c.channelId).sort();
  assert.deepEqual(mids, [ch.acme, ch.general].sort());
  // author's own messages are not unread for the author
  const o = await so.ok('unreads:list', {});
  assert.equal(o.channels.length, 0);
});

test('unreads:list honours read state and perChannel limit', async () => {
  for (let i = 0; i < 5; i++) await so.ok('message:send', { channelId: ch.acme, text: `lote ${i}` });
  const r = await sg.ok('unreads:list', { perChannel: 3 });
  const acme = r.channels.find((c) => c.channelId === ch.acme);
  assert.equal(acme.messages.length, 3);
  assert.equal(acme.hasMore, true);
  assert.equal(acme.messages[2].text, 'lote 4');
  await sg.ok('read', { channelId: ch.acme });
  const r2 = await sg.ok('unreads:list', {});
  assert.equal(r2.channels.length, 0);
});

test('unreads:markAll marks every membership read and pushes a fresh (filtered) channel list', async () => {
  await so.ok('message:send', { channelId: ch.acme, text: 'otra vez' });
  await so.ok('message:send', { channelId: ch.general, text: 'otra general' });
  const before = await sm.ok('unreads:list', {});
  assert.ok(before.channels.length >= 2);
  sm.events.length = 0;
  const r = await sm.ok('unreads:markAll');
  assert.equal(r.ok, true);
  const list = await sm.waitFor('channels');
  assert.ok(list.every((c) => !c.isMember || c.unread === 0));
  assert.equal((await sm.ok('unreads:list', {})).channels.length, 0);
  // guest's mark-all never exposes other channels
  await so.ok('message:send', { channelId: ch.acme, text: 'para carla' });
  sg.events.length = 0;
  await sg.ok('unreads:markAll');
  const gl = await sg.waitFor('channels');
  assert.deepEqual(gl.map((c) => c.id), [ch.acme]);
});

test('service worker is served at the root with the right headers', async () => {
  const r = await fetch(`${srv.base}/sw.js`);
  if (r.status === 404) return; // client file not present in a server-only checkout
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /javascript/);
  assert.equal(r.headers.get('service-worker-allowed'), '/');
  assert.match(r.headers.get('cache-control'), /no-cache/);
});

test('socket events require an authenticated session', async () => {
  const anon = new Client(srv.base);
  await assert.rejects(connect(srv.base, anon.cookie));
});

test('message & advanced preferences (read by the composer) validate and persist', async () => {
  const d = (await sm.ok('prefs:get')).prefs;
  assert.equal(d.enterBehavior, 'send');
  assert.equal(d.showImages, true);
  assert.equal(d.showPreviews, true);
  assert.equal(d.largeEmoji, true);
  assert.equal(d.convertEmoticons, true);
  const r = await sm.ok('prefs:set', { prefs: { enterBehavior: 'newline', showImages: false, showPreviews: false, largeEmoji: false, convertEmoticons: false } });
  assert.equal(r.prefs.enterBehavior, 'newline');
  assert.equal(r.prefs.showImages, false);
  assert.ok((await sm.emitAck('prefs:set', { prefs: { enterBehavior: 'ctrl' } })).error);
  assert.ok((await sm.emitAck('prefs:set', { prefs: { showImages: 1 } })).error);
  const back = await sm.ok('prefs:reset', { keys: ['enterBehavior', 'showImages'] });
  assert.equal(back.prefs.enterBehavior, 'send');
  assert.equal(back.prefs.showImages, true);
  assert.equal(back.prefs.showPreviews, false, 'only the listed keys are reset');
});

test('privacy: "show when I am typing" off stops the typing relay on the server', async () => {
  // owner and member both belong to #cliente-acme
  await so.ok('channel:add', { channelId: ch.acme, userIds: [ids.member] }).catch(() => {});
  sm.events.length = 0; sg.events.length = 0;
  so.emit('typing', { channelId: ch.acme });
  await sm.waitFor('typing', (p) => p.userId === ids.owner && p.channelId === ch.acme);
  await sg.waitFor('typing', (p) => p.userId === ids.owner);
  await so.ok('prefs:set', { prefs: { shareTyping: false } });
  await sleep(3200); // typing relay is throttled per person/channel
  sm.events.length = 0; sg.events.length = 0;
  so.emit('typing', { channelId: ch.acme });
  await sleep(400);
  assert.ok(!sm.events.some((e) => e.ev === 'typing'), 'nobody sees me typing');
  assert.ok(!sg.events.some((e) => e.ev === 'typing'));
  await so.ok('prefs:set', { prefs: { shareTyping: true } });
});

test('guests only ever get their own preferences and cannot write someone else\'s', async () => {
  await sg.ok('prefs:set', { prefs: { theme: 'dark', lang: 'en', userId: ids.owner } });
  const own = (await so.ok('prefs:get')).prefs;
  assert.notEqual(own.lang, 'en', 'a stray userId in the payload never targets another person');
  const g = (await sg.ok('prefs:get')).prefs;
  assert.equal(g.lang, 'en');
  const h = await guest.get('/api/prefs');
  assert.equal(h.body.prefs.theme, 'dark');
});
