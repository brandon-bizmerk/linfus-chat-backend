// @-mentions — parsing, notifications, groups and the Slack "Mencionaste a @X, pero no está en #canal" notice with
// its [Invitarlo] [Enviarle un mensaje directo] [No hacer nada] actions.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');
const mentions = require('../../src/core/mentions');

let srv; let db; const sockets = [];
let owner; let mario; let olga; let luis;
let so; let sm; let sx; let sl;
const ids = {}; const ch = {};

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const clear = (...ss) => ss.forEach((s) => { s.events.length = 0; });
const got = (s, ev) => s.events.filter((e) => e.ev === ev);
const isMember = async (cid, uid) => !!await db.get('SELECT 1 AS x FROM channel_members WHERE channel_id = ? AND user_id = ?', [cid, uid]);
const actionIds = (e) => (e.blocks || []).flatMap((b) => (b.elements || []).map((x) => x.action_id)).filter(Boolean);

test.before(async () => {
  srv = await startServer({ label: 'mentions' });
  db = require('../../src/db');
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.diseno = (await so.ok('channel:create', { name: 'diseno', isPrivate: false })).id;
  ch.secreto = (await so.ok('channel:create', { name: 'secreto', isPrivate: true })).id;
  mario = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [ch.diseno, ch.secreto] });
  olga = await invitePerson(owner, { name: 'Olga', email: 'olga@b.co' });
  luis = await invitePerson(owner, { name: 'Luis', email: 'luis@b.co' });
  Object.assign(ids, { owner: (await me(owner)).id, mario: (await me(mario)).id, olga: (await me(olga)).id, luis: (await me(luis)).id });
  sm = await sock(mario); sx = await sock(olga); sl = await sock(luis);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('parse: users, channels, groups and broadcasts, labels ignored, duplicates removed', () => {
  const p = mentions.parse('Hola <@usr_a1|Ana> <@usr_a1> <#cnv_x> <!subteam^ugr_v1|@ventas> <!here> <!channel> <!everyone> <@nada <@>');
  assert.deepEqual(p.users, ['usr_a1']);
  assert.deepEqual(p.channels, ['cnv_x']);
  assert.deepEqual(p.groups, ['ugr_v1']);
  assert.equal(p.here && p.channel && p.everyone, true);
  assert.equal(mentions.toPlain('<@usr_a1> <!subteam^ugr_v1>', { userName: () => 'Ana', groupName: () => 'ventas' }), '@Ana @ventas');
});

test('mentioning a member notifies them (Actividad → Menciones), mentioning a group reaches its members', async () => {
  clear(sm, sx);
  const { message } = await so.ok('message:send', { channelId: ch.diseno, text: `Hola <@${ids.mario}>` });
  const n = await sm.waitFor('notify', (p) => p.messageId === message.id);
  assert.equal(n.reason, 'mention');
  const a = await sm.waitFor('activity:new', (p) => p.item.messageId === message.id);
  assert.equal(a.item.reason, 'user');
  const g = await owner.post('/api/usergroups', { name: 'Diseño', handle: 'diseno-equipo', memberIds: [ids.mario] });
  assert.equal(g.status, 200, g.text);
  const m2 = (await so.ok('message:send', { channelId: ch.diseno, text: `Equipo <!subteam^${g.body.group.id}|@diseno-equipo>` })).message;
  const a2 = await sm.waitFor('activity:new', (p) => p.item.messageId === m2.id);
  assert.equal(a2.item.reason, 'group');
});

test('mentioning someone who is not in the channel: notice only for the sender, with the three actions', async () => {
  clear(so, sm, sx);
  const { message } = await sm.ok('message:send', { channelId: ch.diseno, text: `¿Qué opinas <@${ids.olga}>?` });
  const e = await sm.waitFor('message:ephemeral', (p) => p.channelId === ch.diseno);
  assert.match(e.text, new RegExp(`Mencionaste a <@${ids.olga}>, pero no está en <#${ch.diseno}>`));
  assert.deepEqual(actionIds(e), ['bz_mention_invite', 'bz_mention_dm', 'bz_mention_dismiss']);
  await sleep(150);
  assert.equal(got(so, 'message:ephemeral').length, 0, 'nobody else sees the notice');
  assert.equal(got(sx, 'notify').length + got(sx, 'message:ephemeral').length, 0, 'the outsider is not notified');
  assert.ok(message.id);
});

test('[Invitarlo] adds the person (system message) and replaces the notice', async () => {
  clear(sm, sx);
  await sm.ok('message:send', { channelId: ch.diseno, text: `Ven <@${ids.olga}>` });
  const e = await sm.waitFor('message:ephemeral', (p) => p.channelId === ch.diseno && !p.replace);
  assert.equal((await sm.ok('block:action', { ephemeralId: e.id, blockId: 'bz_mention', actionId: 'bz_mention_invite', value: ids.olga })).ok, true);
  assert.ok(await isMember(ch.diseno, ids.olga));
  await sm.waitFor('message:new', (m) => m.channelId === ch.diseno && m.system && /Olga/.test(m.text));
  const r = await sm.waitFor('message:ephemeral', (p) => p.id === e.id && p.replace);
  assert.match(r.text, /Agregaste a/);
  assert.deepEqual(actionIds(r), []);
});

test('[No hacer nada] removes the notice; [Enviarle un mensaje directo] opens the DM', async () => {
  clear(sm);
  await sm.ok('message:send', { channelId: ch.diseno, text: `Hola <@${ids.luis}>` });
  const e = await sm.waitFor('message:ephemeral', (p) => p.channelId === ch.diseno);
  await sm.ok('block:action', { ephemeralId: e.id, blockId: 'bz_mention', actionId: 'bz_mention_dismiss' });
  await sm.waitFor('message:ephemeral:delete', (p) => p.id === e.id);
  assert.ok(!await isMember(ch.diseno, ids.luis));
  clear(sm);
  await sm.ok('message:send', { channelId: ch.diseno, text: `Otra vez <@${ids.luis}>` });
  const e2 = await sm.waitFor('message:ephemeral', (p) => p.channelId === ch.diseno);
  await sm.ok('block:action', { ephemeralId: e2.id, blockId: 'bz_mention', actionId: 'bz_mention_dm', value: ids.luis });
  const nav = await sm.waitFor('mention:openDm', () => true);
  const dm = await db.get('SELECT * FROM channels WHERE id = ?', [nav.channelId]);
  assert.equal(dm.type, 'dm');
  assert.ok(await isMember(dm.id, ids.mario) && await isMember(dm.id, ids.luis));
});

test('private channels: the notice works for members; invite re-checks permissions at click time', async () => {
  clear(sm);
  await sm.ok('message:send', { channelId: ch.secreto, text: `<@${ids.luis}> mira esto` });
  const e = await sm.waitFor('message:ephemeral', (p) => p.channelId === ch.secreto);
  assert.ok(actionIds(e).includes('bz_mention_invite'));
  // Mario leaves before clicking: the invite is refused and nobody is added
  await sm.ok('channel:leave', { channelId: ch.secreto });
  const r = await sm.emitAck('block:action', { ephemeralId: e.id, blockId: 'bz_mention', actionId: 'bz_mention_invite', value: ids.luis });
  assert.ok(r.error || !await isMember(ch.secreto, ids.luis));
  assert.ok(!await isMember(ch.secreto, ids.luis));
});

test('thread replies and edits that add someone outside the channel also get the notice; bots and members never do', async () => {
  const root = (await so.ok('message:send', { channelId: ch.general, text: 'raíz' })).message;
  ch.cerrado = (await so.ok('channel:create', { name: 'cerrado', isPrivate: false })).id;
  clear(so);
  await so.ok('message:send', { channelId: ch.cerrado, parentId: (await so.ok('message:send', { channelId: ch.cerrado, text: 'r' })).message.id, text: `<@${ids.luis}> hilo` });
  const e = await so.waitFor('message:ephemeral', (p) => p.channelId === ch.cerrado);
  assert.ok(e.parentId, 'shown in the thread');
  clear(so);
  const m = (await so.ok('message:send', { channelId: ch.cerrado, text: 'sin menciones' })).message;
  await so.ok('message:edit', { id: m.id, text: `ahora sí <@${ids.mario}>` });
  await so.waitFor('message:ephemeral', (p) => p.channelId === ch.cerrado && /Mario|usr_/.test(p.text));
  clear(so);
  await so.ok('message:send', { channelId: ch.general, parentId: root.id, text: `<@${ids.mario}> está en general` });
  await sleep(250);
  assert.equal(got(so, 'message:ephemeral').length, 0, 'members of the channel: no notice');
});
