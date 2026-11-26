// Regression tests for the Claude review of notifications (reminders, delivery, Web Push).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep, Client } = require('../core/helpers');

let srv; const sockets = [];
let owner; let mario; let carla; let zeta;
let so; let sm; let sg;
const ids = {}; const ch = {};
const pushed = [];

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const clear = (...ss) => ss.forEach((s) => { s.events.length = 0; });
const got = (s, ev, pred = () => true) => s.events.filter((e) => e.ev === ev && pred(e.payload)).map((e) => e.payload);
const db = () => srv.ctx.db;

async function runJob(dedupeKey) {
  await db().run('UPDATE jobs SET run_at = 0 WHERE dedupe_key = ?', [dedupeKey]);
  for (let i = 0; i < 40; i++) {
    await srv.ctx.jobs.tick();
    if (!(await db().get("SELECT 1 AS x FROM jobs WHERE dedupe_key = ? AND status = 'pending' AND run_at = 0", [dedupeKey]))) return;
    await sleep(50);
  }
  throw new Error(`job ${dedupeKey} did not run`);
}

test.before(async () => {
  srv = await startServer({ label: 'notifications-review' });
  srv.ctx.notifications._push.setSender(async (sub, body) => { pushed.push({ endpoint: sub.endpoint, payload: JSON.parse(body) }); });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  ch.interno = (await so.ok('channel:create', { name: 'interno', isPrivate: true })).id;
  mario = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [ch.acme] });
  zeta = await invitePerson(owner, { name: 'Zeta Oculta', email: 'zeta@b.co', channelIds: [ch.interno] });
  carla = await invitePerson(owner, { role: 'guest', channelIds: [ch.acme], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  for (const [k, c] of Object.entries({ owner, mario, carla, zeta })) ids[k] = (await me(c)).id;
  sm = await sock(mario); sg = await sock(carla);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('a guest cannot make Bizmerk Bot broadcast @channel through a channel reminder', async () => {
  const r = await sg.emitAck('reminder:create', { text: '<!channel> reunión urgente', at: Date.now() + 60e3, targetType: 'channel', targetId: ch.acme });
  assert.equal(r.code, 'broadcast_restricted', 'rejected at creation');
  // and even if one was stored (older data / policy changed later), delivery re-checks the message rules
  const rem = 'rem_reviewlegacy1';
  const at = Date.now() + 60e3;
  await db().run(`INSERT INTO reminders (id, creator_id, target_type, target_id, text, remind_at, tz, status, created_at)
    VALUES (?, ?, 'channel', ?, ?, ?, 'UTC', 'pending', ?)`, [rem, ids.carla, ch.acme, '<!channel> reunión urgente', at, Date.now()]);
  await srv.ctx.jobs.schedule('reminder.due', at, { id: rem, at }, { dedupeKey: `rem:${rem}` });
  const before = (await db().get('SELECT COUNT(*) AS n FROM messages WHERE channel_id = ?', [ch.acme])).n;
  await runJob(`rem:${rem}`);
  const after = (await db().get('SELECT COUNT(*) AS n FROM messages WHERE channel_id = ?', [ch.acme])).n;
  assert.equal(after, before, 'the bot posted nothing in the channel');
});

test('a guest in a read-only shared channel cannot post there through a channel reminder', async () => {
  await so.ok('guests:channel:policy', { channelId: ch.acme, canPost: false });
  try {
    const direct = await sg.emitAck('message:send', { channelId: ch.acme, text: 'hola' });
    assert.ok(direct.error, 'the guest cannot post directly');
    const r = await sg.emitAck('reminder:command', { text: `<#${ch.acme}> en 5 minutos anuncio falso del cliente` });
    assert.equal(r.code, 'guest_post_restricted', 'the reminder is rejected too');
  } finally {
    await so.ok('guests:channel:policy', { channelId: ch.acme, canPost: true });
  }
});

test('a delayed Web Push is not sent for a message deleted in the meantime', async () => {
  await sg.ok('notify:prefs:set', { prefs: { pushDelay: 5 } });
  await sg.ok('push:subscribe', { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/carla-review', keys: { p256dh: 'BPk3', auth: 'Zm9v' } } });
  await sg.ok('presence:activity', { visible: false }); // tab in the background: push after the delay
  pushed.length = 0;
  const { message } = await so.ok('message:send', { channelId: ch.acme, text: `<@${ids.carla}> datos confidenciales por error` });
  const key = `push:${ids.carla}:${message.id}`;
  assert.ok(await db().get('SELECT 1 AS x FROM jobs WHERE dedupe_key = ?', [key]), 'push delayed (the guest is online)');
  await so.ok('message:delete', { id: message.id });
  await runJob(key);
  assert.equal(pushed.filter((p) => p.payload.messageId === message.id).length, 0, 'no push with the deleted text');
  // control: a message that stays is pushed after the delay
  const keep = await so.ok('message:send', { channelId: ch.acme, text: `<@${ids.carla}> esto sí` });
  await runJob(`push:${ids.carla}:${keep.message.id}`);
  assert.equal(pushed.filter((p) => p.payload.messageId === keep.message.id).length, 1);
  await sg.ok('presence:activity', { visible: true });
});

test('keywords never match the name of a person the guest cannot see', async () => {
  await sm.ok('notify:prefs:set', { prefs: { keywords: ['presupuesto'] } }); // a member (computed first) has keywords too
  await sg.ok('notify:prefs:set', { prefs: { keywords: ['Zeta'] } });
  clear(sg);
  const { message } = await so.ok('message:send', { channelId: ch.acme, text: `le pregunto a <@${ids.zeta}> por el presupuesto` });
  await sm.waitFor('activity:new', (p) => p.item.messageId === message.id);
  await sleep(200);
  assert.equal(got(sg, 'activity:new', (p) => p.item.messageId === message.id).length, 0, 'no keyword hit on a hidden name');
  assert.equal(got(sg, 'notify', (p) => p.messageId === message.id).length, 0);
});

test('after logging out on a device, its Web Push subscription no longer receives that person\'s notifications', async () => {
  // a second device (shared computer): log in, subscribe, log out
  const shared = new Client(srv.base);
  assert.equal((await shared.post('/api/login', { email: mario.email, password: mario.password })).status, 200);
  const ss = await connect(srv.base, shared.cookie);
  await ss.ok('push:subscribe', { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/shared-pc', keys: { p256dh: 'BPk3', auth: 'Zm9v' } } });
  ss.close();
  assert.equal((await shared.post('/api/logout', {})).status, 200);
  // Mario's own phone (still signed in)
  await sm.ok('push:subscribe', { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/mario-phone', keys: { p256dh: 'BPk3', auth: 'Zm9v' } } });
  await sm.ok('presence:activity', { visible: false });
  pushed.length = 0;
  const { message } = await so.ok('message:send', { channelId: ch.acme, text: `<@${ids.mario}> nota privada` });
  for (let i = 0; i < 40 && !pushed.some((p) => p.payload.messageId === message.id); i++) await sleep(25);
  await sleep(100);
  const to = pushed.filter((p) => p.payload.messageId === message.id).map((p) => p.endpoint);
  assert.deepEqual(to, ['https://fcm.googleapis.com/fcm/send/mario-phone']);
  await sm.ok('presence:activity', { visible: true });
});
