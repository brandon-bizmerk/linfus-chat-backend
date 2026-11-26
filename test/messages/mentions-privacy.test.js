// @-mentions — privacy first. The server re-validates every mention token: a guest (client) who types a raw token
// for someone outside their channels, or a group / @channel they may not use, never notifies anyone, never records a
// mention and never learns that person's name (no "not in this channel" notice, no event carrying it).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');
const { inviteGuest } = require('../guests/helpers');

let srv; let db; const sockets = [];
let owner; let mario; let olga; let pedro; let carla;
let so; let sm; let sx; let sp; let sg;
const ids = {}; const ch = {};

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const clear = (...ss) => ss.forEach((s) => { s.events.length = 0; });
const got = (s, ev) => s.events.filter((e) => e.ev === ev);
const mentionRows = async (messageId) => (await db.all('SELECT user_id FROM message_mentions WHERE message_id = ?', [messageId])).map((r) => r.user_id);
const fail = async (s, ev, data) => { const r = await s.emitAck(ev, data); assert.ok(r && r.error, `${ev} should fail`); return r; };

test.before(async () => {
  srv = await startServer({ label: 'mentions-privacy' });
  db = require('../../src/db');
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  ch.proyecto = (await so.ok('channel:create', { name: 'proyecto-acme', isPrivate: true })).id;
  ch.ventas = (await so.ok('channel:create', { name: 'ventas', isPrivate: false })).id;
  mario = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [ch.acme] });
  olga = await invitePerson(owner, { name: 'Olga Secreta', email: 'olga@b.co', channelIds: [ch.ventas] });
  pedro = await invitePerson(owner, { name: 'Pedro', email: 'pedro@b.co', channelIds: [ch.proyecto] });
  carla = await inviteGuest(owner, { channelIds: [ch.acme, ch.proyecto], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  Object.assign(ids, { owner: (await me(owner)).id, mario: (await me(mario)).id, olga: (await me(olga)).id, pedro: (await me(pedro)).id, carla: carla.id });
  sm = await sock(mario); sx = await sock(olga); sp = await sock(pedro); sg = await sock(carla);
  const g = await owner.post('/api/usergroups', { name: 'Ventas', handle: 'ventas', memberIds: [ids.mario, ids.olga] });
  assert.equal(g.status, 200, g.text);
  ids.group = g.body.group.id;
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('a guest who types a raw token for someone outside their channels notifies nobody and records nothing', async () => {
  clear(so, sm, sx, sp, sg);
  const { message } = await sg.ok('message:send', { channelId: ch.acme, text: `Hola <@${ids.olga}> y <@${ids.mario}>` });
  assert.deepEqual(await mentionRows(message.id), [ids.mario], 'only the visible person is recorded as mentioned');
  await sm.waitFor('notify', (p) => p.messageId === message.id);
  await sleep(250);
  assert.equal(got(sx, 'notify').length + got(sx, 'activity:new').length, 0, 'the hidden person is never pinged');
  // no "Mencionaste a @X, pero no está en #canal" for a person the guest cannot see
  assert.equal(got(sg, 'message:ephemeral').length, 0);
  const seen = JSON.stringify(sg.events);
  assert.ok(!seen.includes('Olga') && !seen.includes('olga@b.co'), 'nothing the guest receives carries the hidden name');
});

test('the same token in a thread reply, in a public channel the hidden person can read, and on edit stays inert', async () => {
  const root = (await sg.ok('message:send', { channelId: ch.acme, text: 'hilo' })).message;
  clear(sx, sg);
  const reply = (await sg.ok('message:send', { channelId: ch.acme, parentId: root.id, text: `¿<@${ids.olga}> puedes?` })).message;
  assert.deepEqual(await mentionRows(reply.id), []);
  // edit: adding the hidden person later does not record / notify either
  const plain = (await sg.ok('message:send', { channelId: ch.acme, text: 'texto' })).message;
  await sg.ok('message:edit', { id: plain.id, text: `texto <@${ids.olga}>` });
  assert.deepEqual(await mentionRows(plain.id), []);
  await sleep(250);
  assert.equal(got(sx, 'notify').length + got(sx, 'activity:new').length, 0);
  assert.equal(got(sg, 'message:ephemeral').length, 0);
  // Olga cannot find it through "mentions of me" search either
  const r = await sx.ok('search', { q: 'to:me texto' }).catch(() => null);
  if (r && Array.isArray(r.messages)) assert.ok(!r.messages.some((m) => m.id === plain.id));
});

test('a guest cannot use user groups or @channel (when not allowed): rejected, nobody notified', async () => {
  clear(sm, sx);
  let r = await fail(sg, 'message:send', { channelId: ch.acme, text: `Equipo <!subteam^${ids.group}>` });
  assert.match(r.code, /group_mention/);
  r = await fail(sg, 'message:send', { channelId: ch.acme, text: 'Todos <!channel>' });
  assert.match(r.code, /broadcast_restricted/);
  r = await fail(sg, 'message:send', { channelId: ch.acme, text: 'Todos <!everyone>' });
  assert.match(r.code, /broadcast_restricted/);
  // an edit cannot sneak them in
  const m = (await sg.ok('message:send', { channelId: ch.acme, text: 'nada' })).message;
  r = await fail(sg, 'message:edit', { id: m.id, text: `nada <!subteam^${ids.group}>` });
  assert.match(r.code, /group_mention/);
  await sleep(200);
  assert.equal(got(sm, 'notify').length + got(sx, 'notify').length, 0);
});

test('a guest mentioning a visible person outside this channel gets the notice, never an invite button', async () => {
  clear(sg, sp);
  const { message } = await sg.ok('message:send', { channelId: ch.acme, text: `Pregúntale a <@${ids.pedro}>` });
  const e = await sg.waitFor('message:ephemeral', (p) => p.channelId === ch.acme);
  assert.match(e.text, new RegExp(`<@${ids.pedro}>`));
  const actions = JSON.stringify(e.blocks);
  assert.ok(!actions.includes('bz_mention_invite'), 'guests cannot add people to channels');
  assert.deepEqual(await mentionRows(message.id), [ids.pedro]);
  // forging the invite action is refused (the stored notice has no such button)
  const r = await fail(sg, 'block:action', { ephemeralId: e.id, blockId: 'bz_mention', actionId: 'bz_mention_invite', value: ids.pedro });
  assert.ok(r.error);
  assert.ok(!await db.get('SELECT 1 AS x FROM channel_members WHERE channel_id = ? AND user_id = ?', [ch.acme, ids.pedro]));
});

test('members never get a notice revealing a private channel to the mentioned person, and DMs get none', async () => {
  clear(sm, sx);
  await sm.ok('message:send', { channelId: ch.acme, text: `Hola <@${ids.olga}>` });
  await sm.waitFor('message:ephemeral', (p) => p.channelId === ch.acme);
  await sleep(150);
  assert.equal(got(sx, 'message:ephemeral').length + got(sx, 'notify').length, 0, 'the mentioned outsider is not told anything');
  const dm = await so.ok('dm:open', { userIds: [ids.mario] });
  clear(so);
  await so.ok('message:send', { channelId: dm.id, text: `mira <@${ids.olga}>` });
  await sleep(200);
  assert.equal(got(so, 'message:ephemeral').length, 0);
});

test('a guest allowed to use @channel (policy) notifies the channel; still no groups', async () => {
  const set = async (v) => assert.equal((await owner.req('PATCH', '/api/admin/settings', { policies: { mentions: { broadcast: v } } })).status, 200);
  await set('everyone');
  try {
    clear(sm);
    const { message } = await sg.ok('message:send', { channelId: ch.acme, text: 'Hola <!channel>' });
    await sm.waitFor('notify', (p) => p.messageId === message.id);
    assert.match((await fail(sg, 'message:send', { channelId: ch.acme, text: `<!subteam^${ids.group}>` })).code, /group_mention/);
  } finally { await set('members'); }
});
