// Read receipts (WhatsApp ticks) in DMs and group DMs: per-reader "seen" markers on the conversation view,
// realtime 'receipt:read' updates, the per-person privacy toggle (Preferencias › "Mostrar confirmaciones de lectura":
// off = you neither send nor see them), never in channels, never to people outside the conversation (guests).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');

let srv; const sockets = [];
let owner; let ana; let luis; let carla;
let so; let sa; let sl; let sg;
const ids = {}; const ch = {};

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const clear = (...ss) => ss.forEach((s) => { s.events.length = 0; });
const got = (s, ev, pred = () => true) => s.events.filter((e) => e.ev === ev && pred(e.payload)).map((e) => e.payload);
const listFor = async (userId) => srv.ctx.views.visibleChannels(await srv.ctx.access.getUser(userId));
const viewOf = async (userId, id) => (await listFor(userId)).find((c) => c.id === id);

test.before(async () => {
  srv = await startServer({ label: 'receipts' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  ana = await invitePerson(owner, { name: 'Ana', email: 'ana@b.co', channelIds: [ch.acme] });
  luis = await invitePerson(owner, { name: 'Luis', email: 'luis@b.co' });
  carla = await invitePerson(owner, { role: 'guest', channelIds: [ch.acme], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  for (const [k, c] of Object.entries({ owner, ana, luis, carla })) ids[k] = (await me(c)).id;
  sa = await sock(ana); sl = await sock(luis); sg = await sock(carla);
  ch.dm = (await so.ok('dm:open', { userIds: [ids.ana] })).id;
  ch.group = (await so.ok('dm:open', { userIds: [ids.ana, ids.luis] })).id;
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('DM view carries the other members\' seen markers; channels never do', async () => {
  const dm = await viewOf(ids.owner, ch.dm);
  assert.ok(dm.receipts, 'dm has receipts');
  assert.equal(typeof dm.receipts[ids.ana], 'number');
  assert.equal(dm.receipts[ids.owner], undefined, 'never my own marker');
  const group = await viewOf(ids.owner, ch.group);
  assert.deepEqual(Object.keys(group.receipts).sort(), [ids.ana, ids.luis].sort());
  const general = await viewOf(ids.owner, ch.general);
  assert.equal(general.receipts, undefined);
  const acme = await viewOf(ids.owner, ch.acme);
  assert.equal(acme.receipts, undefined);
});

test('reading a DM sends receipt:read to the other members only (never to outsiders or for channels)', async () => {
  const { message } = await so.ok('message:send', { channelId: ch.group, text: 'Hola equipo' });
  await sleep(20);
  clear(so, sa, sl, sg);
  await sa.ok('read', { channelId: ch.group });
  const r = await so.waitFor('receipt:read', (p) => p.channelId === ch.group && p.userId === ids.ana);
  assert.ok(r.at >= message.at);
  await sl.waitFor('receipt:read', (p) => p.channelId === ch.group && p.userId === ids.ana);
  await sleep(100);
  assert.equal(got(sa, 'receipt:read').length, 0, 'the reader does not get their own receipt');
  assert.equal(got(sg, 'receipt:read').length, 0, 'guest outside the group gets nothing');
  const v = await viewOf(ids.owner, ch.group);
  assert.ok(v.receipts[ids.ana] >= message.at);

  // channels: reading never emits receipts
  await so.ok('message:send', { channelId: ch.acme, text: 'Hola ACME' });
  clear(so, sa, sl, sg);
  await sg.ok('read', { channelId: ch.acme });
  await sa.ok('read', { channelId: ch.acme });
  await sleep(150);
  for (const s of [so, sa, sl, sg]) assert.equal(got(s, 'receipt:read').length, 0);
});

test('mark unread never takes a receipt back; sending in the DM counts as having read it', async () => {
  const { message } = await so.ok('message:send', { channelId: ch.dm, text: '¿Viste esto?' });
  await sa.ok('read', { channelId: ch.dm });
  await so.waitFor('receipt:read', (p) => p.channelId === ch.dm && p.at >= message.at);
  await sa.ok('message:markUnread', { id: message.id });
  const v = await viewOf(ids.owner, ch.dm);
  assert.ok(v.receipts[ids.ana] >= message.at, 'still seen');

  const m2 = (await so.ok('message:send', { channelId: ch.dm, text: 'Otra cosa' })).message;
  clear(so);
  const reply = (await sa.ok('message:send', { channelId: ch.dm, text: 'Sí' })).message;
  const r = await so.waitFor('receipt:read', (p) => p.channelId === ch.dm && p.userId === ids.ana);
  assert.ok(r.at >= m2.at && r.at >= reply.at - 5);
});

test('a guest in a group DM sees its members\' receipts, and only there', async () => {
  const g = (await sa.ok('dm:open', { userIds: [ids.carla, ids.owner] })).id;
  const { message } = await sg.ok('message:send', { channelId: g, text: 'Hola' });
  clear(sg);
  await so.ok('read', { channelId: g });
  const r = await sg.waitFor('receipt:read', (p) => p.channelId === g && p.userId === ids.owner);
  assert.ok(r.at >= message.at);
  const list = await listFor(ids.carla);
  for (const c of list) {
    if (c.receipts) {
      assert.ok(c.type === 'dm' || c.type === 'group');
      assert.ok(c.members.includes(ids.carla));
    }
  }
});

test('privacy toggle: off = my reads are never shared and I see nobody\'s', async () => {
  const { message } = await so.ok('message:send', { channelId: ch.group, text: 'Pregunta' });
  await sl.ok('prefs:set', { prefs: { readReceipts: false } });
  await sleep(50);
  // the others' views no longer carry Luis' marker
  const v = await viewOf(ids.owner, ch.group);
  assert.equal(v.receipts[ids.luis], undefined);
  assert.ok(ids.ana in v.receipts);
  // Luis sees no receipts at all
  const lv = await viewOf(ids.luis, ch.group);
  assert.equal(lv.receipts, null);
  clear(so, sa, sl);
  await sl.ok('read', { channelId: ch.group });
  await sa.ok('read', { channelId: ch.group });
  await so.waitFor('receipt:read', (p) => p.userId === ids.ana && p.at >= message.at);
  await sleep(150);
  assert.equal(got(so, 'receipt:read', (p) => p.userId === ids.luis).length, 0, 'Luis\' read is not sent');
  assert.equal(got(sa, 'receipt:read', (p) => p.userId === ids.luis).length, 0);
  assert.equal(got(sl, 'receipt:read').length, 0, 'Luis receives nobody\'s receipts');

  // turning it back on shares the (current) marker again and pushes fresh views
  clear(so);
  await sl.ok('prefs:set', { prefs: { readReceipts: true } });
  const fresh = await so.waitFor('channels', (list) => list.some((c) => c.id === ch.group && c.receipts && c.receipts[ids.luis]));
  assert.ok(fresh.find((c) => c.id === ch.group).receipts[ids.luis] >= message.at);
});

test('receipts for many DMs come from one query (no N+1)', async () => {
  const db = srv.ctx.db;
  for (let i = 0; i < 4; i++) {
    const p = await invitePersonSafe(i);
    if (p) await so.ok('dm:open', { userIds: [p] });
  }
  const orig = db.all;
  let n = 0;
  db.all = function all(sql, ...rest) { if (/read_receipts/.test(sql)) n++; return orig.call(this, sql, ...rest); };
  try { await listFor(ids.owner); } finally { db.all = orig; }
  assert.equal(n, 1);
});

let extra = 0;
async function invitePersonSafe(i) {
  try {
    const c = await invitePerson(owner, { name: `Extra ${i}`, email: `extra${i}-${extra++}@b.co` });
    return (await me(c)).id;
  } catch { return null; }
}
