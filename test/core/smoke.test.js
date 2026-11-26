// End-to-end API + realtime flow: setup -> private channels -> guest invite -> guest sees only what it should ->
// search leak check -> realtime delivery, edits, reactions, threads, pins, files, status, admin actions.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, Client, connect, setupWorkspace, invitePerson, me, sleep } = require('./helpers');

let srv; const sockets = [];
test.before(async () => { srv = await startServer({ label: 'smoke' }); });
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });
const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };

test('full flow', async () => {
  const anon = new Client(srv.base);
  assert.equal((await anon.get('/api/state')).body.needsSetup, true);
  const owner = await setupWorkspace(srv.base);
  const ownerMe = await me(owner);
  assert.equal(ownerMe.role, 'owner');
  assert.equal((await anon.get('/api/state')).body.needsSetup, false);

  const so = await sock(owner);
  const general = so.bootstrap.channels.find((c) => c.name === 'general');
  assert.ok(general && general.isDefault);
  assert.ok(so.bootstrap.channels.find((c) => c.name === 'random'));
  assert.equal(so.bootstrap.workspace.name, 'Bizmerk');

  // private channels
  const acme = await so.ok('channel:create', { name: 'Cliente ACME', isPrivate: true, topic: 'Proyecto ACME' });
  assert.equal(acme.channel.name, 'cliente-acme');
  assert.equal(acme.channel.type, 'private');
  const interno = await so.ok('channel:create', { name: 'interno', isPrivate: true });
  const dup = await so.emitAck('channel:create', { name: 'interno' });
  assert.match(dup.error, /Ya existe/);

  // team member + guest
  const member = await invitePerson(owner, { name: 'Mario', email: 'mario@bizmerk.co' });
  const guest = await invitePerson(owner, { role: 'guest', channelIds: [acme.id], company: 'ACME', name: 'Cliente Carla', email: 'carla@acme.com' });
  const guestMe = await me(guest);
  assert.equal(guestMe.role, 'guest');
  assert.equal(guestMe.company, 'ACME');

  const sm = await sock(member);
  const sg = await sock(guest);
  assert.deepEqual(sg.bootstrap.channels.map((c) => c.name), ['cliente-acme']);
  assert.ok(sm.bootstrap.channels.find((c) => c.name === 'general' && c.isMember));
  assert.ok(!sm.bootstrap.channels.find((c) => c.id === interno.id));
  const guestUserIds = sg.bootstrap.users.filter((u) => !u.isBot).map((u) => u.id).sort(); // bots are visible to everyone
  assert.deepEqual(guestUserIds, [ownerMe.id, guestMe.id].sort());
  assert.equal(sg.bootstrap.users.find((u) => u.id === ownerMe.id).email, '', 'guests never see other people\'s emails');

  // realtime delivery + unread
  await so.ok('message:send', { channelId: general.id, text: 'Hola equipo, el presupuesto secreto es 5000' });
  const got = await sm.waitFor('message:new', (m) => m.channelId === general.id && !m.system);
  assert.equal(got.text, 'Hola equipo, el presupuesto secreto es 5000');
  await so.ok('message:send', { channelId: acme.id, text: 'Bienvenida Carla al proyecto ACME' });
  const gmsg = await sg.waitFor('message:new', (m) => m.channelId === acme.id && !m.system);
  assert.equal(gmsg.userId, ownerMe.id);
  await sleep(150);
  assert.ok(!sg.events.some((e) => e.ev === 'message:new' && e.payload.channelId === general.id), 'guest never gets #general traffic');

  // search leak check
  const gs = await sg.ok('search', { q: 'presupuesto' });
  assert.equal(gs.results.length, 0);
  const gs2 = await sg.ok('search', { q: 'proyecto' });
  assert.equal(gs2.results.length, 1);
  const ms = await sm.ok('search', { q: 'presupuesto secreto' });
  assert.equal(ms.results.length, 1);
  assert.equal((await sm.ok('search', { q: 'ACME' })).results.length, 0, 'member not in private channel gets no hits');
  assert.equal((await so.ok('search', { q: 'presupuésto' })).results.length, 1, 'accent-insensitive');

  // guest restrictions
  assert.ok((await sg.emitAck('history', { channelId: general.id })).error);
  assert.ok((await sg.emitAck('channel:join', { channelId: general.id })).error);
  assert.ok((await sg.emitAck('channel:create', { name: 'x' })).error);
  assert.ok((await sg.emitAck('message:send', { channelId: general.id, text: 'hola' })).error);
  assert.equal((await guest.post('/api/invites', { role: 'member' })).status, 403);

  // edit / react / thread / pin
  const sent = await sm.ok('message:send', { channelId: general.id, text: 'mensaje con eror' });
  await sm.ok('message:edit', { id: sent.message.id, text: 'mensaje sin error' });
  const upd = await so.waitFor('message:updated', (m) => m.id === sent.message.id && m.edited);
  assert.equal(upd.text, 'mensaje sin error');
  assert.ok((await so.emitAck('message:edit', { id: sent.message.id, text: 'hack' })).error, 'only the author edits');
  await so.ok('reaction:toggle', { id: sent.message.id, emoji: '👍' });
  const reacted = await sm.waitFor('message:updated', (m) => m.id === sent.message.id && m.reactions['👍']);
  assert.deepEqual(reacted.reactions['👍'], [ownerMe.id]);
  const reply = await so.ok('message:send', { channelId: general.id, text: 'respuesta en hilo', parentId: sent.message.id });
  assert.equal(reply.message.parentId, sent.message.id);
  const th = await sm.ok('thread', { parentId: sent.message.id });
  assert.equal(th.replies.length, 1);
  assert.equal(th.parent.replyCount, 1);
  await so.ok('pin:toggle', { id: sent.message.id });
  assert.ok((await sm.waitFor('message:updated', (m) => m.id === sent.message.id && m.pinned)).pinned);
  assert.ok((await sg.emitAck('pin:toggle', { id: gmsg.id })).error, 'guests cannot pin');

  // mentions count
  const mentionMsg = await so.ok('message:send', { channelId: general.id, text: `Hola <@${(await me(member)).id}> revisa esto` });
  assert.ok(mentionMsg.ok);
  const s2 = await connect(srv.base, member.cookie);
  sockets.push(s2);
  const gen2 = s2.bootstrap.channels.find((c) => c.id === general.id);
  assert.ok(gen2.mentions >= 1 && gen2.unread >= 1);
  await s2.ok('read', { channelId: general.id });
  const after = await s2.waitFor('channel:updated', (c) => c.id === general.id);
  assert.equal(after.unread, 0);

  // files
  const fd = new FormData();
  fd.append('channelId', acme.id);
  fd.append('files', new Blob([Buffer.from('hola archivo')], { type: 'text/plain' }), 'notas cliente.txt');
  const up = await owner.req('POST', '/api/upload', fd);
  assert.equal(up.status, 200);
  const file = up.body.files[0];
  assert.equal(file.name, 'notas cliente.txt');
  await so.ok('message:send', { channelId: acme.id, text: '', files: [file.id] });
  const dl = await guest.get(`/files/${file.id}`);
  assert.equal(dl.status, 200);
  assert.equal(dl.text, 'hola archivo');
  assert.match(dl.headers.get('content-disposition'), /attachment/);
  assert.equal((await member.get(`/files/${file.id}`)).status, 404, 'member outside the private channel cannot download');

  // status + profile propagate
  await sm.ok('status', { status: { emoji: '🌴', text: 'De vacaciones' } });
  const uu = await so.waitFor('user:updated', (u) => u.status && u.status.text === 'De vacaciones');
  assert.equal(uu.status.emoji, '🌴');
  assert.ok(uu.email, 'members see emails');
  const prof = await sm.ok('profile', { name: 'Mario R.', title: 'Operaciones' });
  assert.equal(prof.me.title, 'Operaciones');

  // DM + archive + leave
  const dm = await sm.ok('dm:open', { userIds: [ownerMe.id] });
  assert.equal(dm.channel.type, 'dm');
  assert.equal((await so.ok('dm:open', { userIds: [(await me(member)).id] })).id, dm.id, 'same DM is reused');
  await so.ok('channel:add', { channelId: interno.id, userIds: [(await me(member)).id] });
  await sm.waitFor('channels', (list) => list.some((c) => c.id === interno.id));
  await sm.ok('channel:leave', { channelId: interno.id });
  await sm.waitFor('channels', (list) => !list.some((c) => c.id === interno.id));
  assert.ok((await sm.emitAck('channel:leave', { channelId: general.id })).error, 'cannot leave #general');
  await so.ok('channel:update', { channelId: interno.id, archived: true });
  assert.ok((await so.emitAck('message:send', { channelId: interno.id, text: 'x' })).error);

  // admin deactivates the member: sessions revoked, sockets disconnected
  const discon = new Promise((r) => sm.once('disconnect', r));
  await so.ok('admin:users', { userId: (await me(member)).id, deactivated: true });
  await discon;
  assert.equal((await member.get('/api/state')).body.me, null);
  assert.equal((await member.post('/api/login', { email: 'mario@bizmerk.co', password: 'clave-segura-2' })).status, 401);
});
