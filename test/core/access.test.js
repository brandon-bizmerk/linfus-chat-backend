// Privacy rules: guest vs member vs admin across channels, DMs/groups, files, search and socket events.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('./helpers');

let srv; const sockets = [];
let owner; let member; let outsider; let guest; let guest2;
let so; let sm; let sx; let sg; let sg2;
let ids = {};
let ch = {};

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };

test.before(async () => {
  srv = await startServer({ label: 'access' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  ch.beta = (await so.ok('channel:create', { name: 'cliente-beta', isPrivate: true })).id;
  ch.ventas = (await so.ok('channel:create', { name: 'ventas', isPrivate: false })).id;
  member = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [ch.acme] });
  outsider = await invitePerson(owner, { name: 'Olga', email: 'olga@b.co' });
  guest = await invitePerson(owner, { role: 'guest', channelIds: [ch.acme], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  guest2 = await invitePerson(owner, { role: 'guest', channelIds: [ch.beta], company: 'Beta', name: 'Bruno', email: 'bruno@beta.com' });
  ids = { owner: (await me(owner)).id, member: (await me(member)).id, outsider: (await me(outsider)).id, guest: (await me(guest)).id, guest2: (await me(guest2)).id };
  sm = await sock(member); sx = await sock(outsider); sg = await sock(guest); sg2 = await sock(guest2);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('guest bootstrap only contains its channels and the people in them', () => {
  assert.deepEqual(sg.bootstrap.channels.map((c) => c.id), [ch.acme]);
  assert.deepEqual(sg.bootstrap.users.filter((u) => !u.isBot).map((u) => u.id).sort(), [ids.owner, ids.member, ids.guest].sort()); // + workspace bots (AI, search)
  assert.ok(!sg.bootstrap.online.includes(ids.outsider), 'no presence for invisible people');
  assert.ok(sg.bootstrap.users.every((u) => u.id === ids.guest || u.email === ''));
  assert.deepEqual(sg2.bootstrap.channels.map((c) => c.id), [ch.beta]);
  assert.ok(!sg2.bootstrap.users.some((u) => u.id === ids.guest), 'guests of different clients never see each other');
});

test('members see public channels and only their private ones; admins do not see private channels they are not in', async () => {
  const names = sx.bootstrap.channels.map((c) => c.name).sort();
  assert.deepEqual(names, ['general', 'random', 'ventas']);
  assert.ok((await sx.emitAck('history', { channelId: ch.acme })).error);
  const hist = await sx.ok('history', { channelId: ch.ventas }); // public preview without joining
  assert.ok(Array.isArray(hist.messages));
  assert.ok((await sx.emitAck('message:send', { channelId: ch.ventas, text: 'hola' })).error, 'must join to post');
});

test('guest cannot read, join, post, search or download outside its channels', async () => {
  for (const id of [ch.general, ch.beta, ch.ventas]) {
    assert.ok((await sg.emitAck('history', { channelId: id })).error, `history ${id}`);
    assert.ok((await sg.emitAck('channel:join', { channelId: id })).error, `join ${id}`);
    assert.ok((await sg.emitAck('message:send', { channelId: id, text: 'x' })).error, `send ${id}`);
    assert.ok((await sg.emitAck('channel:add', { channelId: id, userIds: [ids.guest] })).error, `add ${id}`);
  }
  await so.ok('message:send', { channelId: ch.general, text: 'palabraclave interna' });
  await so.ok('message:send', { channelId: ch.beta, text: 'palabraclave de beta' });
  await so.ok('message:send', { channelId: ch.acme, text: 'palabraclave de acme' });
  const r = await sg.ok('search', { q: 'palabraclave' });
  assert.deepEqual(r.results.map((m) => m.channelId), [ch.acme]);
  assert.equal(r.total, 1);
  const r2 = await sx.ok('search', { q: 'palabraclave' });
  assert.deepEqual(r2.results.map((m) => m.channelId), [ch.general]);
  const r3 = await so.ok('search', { q: 'palabraclave' });
  assert.equal(r3.total, 3);

  const fd = new FormData();
  fd.append('channelId', ch.general);
  fd.append('files', new Blob([Buffer.from('interno')], { type: 'text/plain' }), 'interno.txt');
  const up = await owner.req('POST', '/api/upload', fd);
  assert.equal(up.status, 200);
  assert.equal((await guest.get(`/files/${up.body.files[0].id}`)).status, 404);
  await so.ok('message:send', { channelId: ch.general, text: 'adjunto', files: [up.body.files[0].id] }); // unsent uploads are private to the uploader (06)
  assert.equal((await outsider.get(`/files/${up.body.files[0].id}`)).status, 200, 'public channel files are visible to members');
  const fd2 = new FormData();
  fd2.append('files', new Blob([Buffer.from('x')]), 'x.txt');
  assert.equal((await guest.req('POST', `/api/upload?channelId=${ch.general}`, fd2)).status, 403);
});

test('guest cannot DM people outside its channels; can DM people it shares a channel with', async () => {
  assert.ok((await sg.emitAck('dm:open', { userIds: [ids.outsider] })).error);
  assert.ok((await sg.emitAck('dm:open', { userIds: [ids.guest2] })).error);
  const dm = await sg.ok('dm:open', { userIds: [ids.member] });
  assert.equal(dm.channel.type, 'dm');
  await sg.ok('message:send', { channelId: dm.id, text: 'hola Mario, pregunta privada' });
  await sm.waitFor('message:new', (m) => m.channelId === dm.id);
  assert.ok((await sx.emitAck('history', { channelId: dm.id })).error, 'DMs are private to their members');
  assert.ok((await so.emitAck('history', { channelId: dm.id })).error, 'even admins cannot read other people\'s DMs');
  assert.equal((await so.ok('search', { q: 'pregunta privada' })).total, 0);
});

test('socket events never leak to people who cannot see the conversation', async () => {
  const marker = `evento-${Date.now()}`;
  await so.ok('message:send', { channelId: ch.general, text: marker });
  so.emit('typing', { channelId: ch.general });
  await sm.waitFor('message:new', (m) => m.text === marker);
  await sleep(300);
  for (const s of [sg, sg2]) {
    assert.ok(!s.events.some((e) => JSON.stringify(e.payload || '').includes(marker)), 'no message leak');
    assert.ok(!s.events.some((e) => e.ev === 'typing' && e.payload.channelId === ch.general), 'no typing leak');
    assert.ok(!s.events.some((e) => (e.ev === 'channel:updated' && e.payload.id === ch.general)), 'no channel leak');
  }
  // new private channel: nobody outside hears about it
  const secret = await so.ok('channel:create', { name: 'directivos', isPrivate: true });
  await sleep(300);
  for (const s of [sm, sx, sg, sg2]) {
    assert.ok(!s.events.some((e) => JSON.stringify(e.payload || '').includes(secret.id)), 'private channel creation not broadcast');
  }
  // presence: a user invisible to the guest connects -> guest gets nothing, members do
  sx.close();
  await sleep(2300);
  const g = sg.events.filter((e) => e.ev.startsWith('presence')).map((e) => JSON.stringify(e.payload));
  assert.ok(!g.some((p) => p.includes(ids.outsider)), 'guest never learns presence of invisible users');
  assert.ok(sm.events.some((e) => e.ev === 'presence:batch' && e.payload.some((c) => c.userId === ids.outsider && !c.online)));
  // profile/status updates reach guests only for people they can see, without emails
  await sm.ok('status', { status: { emoji: '🚀', text: 'Lanzando' } });
  const up = await sg.waitFor('user:updated', (u) => u.id === ids.member);
  assert.equal(up.email, '');
  await (async () => { const s = await sock(outsider); await s.ok('status', { status: { emoji: '🙈', text: 'oculto' } }); })();
  await sleep(300);
  assert.ok(!sg.events.some((e) => e.ev === 'user:updated' && [ids.outsider, ids.guest2].includes(e.payload.id)));
  assert.ok(!sg2.events.some((e) => e.ev === 'user:updated' && [ids.outsider, ids.guest, ids.member].includes(e.payload.id)));
  const lists = sg.events.filter((e) => e.ev === 'users').map((e) => e.payload.map((u) => u.id));
  for (const l of lists) assert.ok(!l.includes(ids.outsider) && !l.includes(ids.guest2));
});

test('adding a guest to a channel reveals exactly that channel; removing hides it again', async () => {
  await so.ok('channel:add', { channelId: ch.ventas, userIds: [ids.guest] });
  const list = await sg.waitFor('channels', (l) => l.some((c) => c.id === ch.ventas));
  assert.deepEqual(list.filter((c) => c.type !== 'dm').map((c) => c.id).sort(), [ch.acme, ch.ventas].sort());
  const hist = await sg.ok('history', { channelId: ch.ventas });
  assert.ok(hist.messages.length >= 1);
  await sg.ok('channel:leave', { channelId: ch.ventas });
  await sg.waitFor('channel:removed', (p) => p.id === ch.ventas);
  assert.ok((await sg.emitAck('history', { channelId: ch.ventas })).error, 'public channel hidden again after leaving');
  const marker = `despues-${Date.now()}`;
  await so.ok('message:send', { channelId: ch.ventas, text: marker });
  await sleep(300);
  assert.ok(!sg.events.some((e) => e.ev === 'message:new' && e.payload.text === marker), 'socket left the channel room');
});

test('non-admins cannot manage users; admins cannot touch the owner', async () => {
  assert.ok((await sm.emitAck('admin:users', { userId: ids.outsider, deactivated: true })).error);
  assert.ok((await so.emitAck('admin:users', { userId: ids.owner, role: 'member' })).error);
  assert.equal((await member.post('/api/admin/reset-link', { userId: ids.outsider })).status, 403);
  assert.equal((await guest.get('/api/invites')).status, 403);
});

test('turning a member into a guest removes public channels live', async () => {
  const s = await sock(outsider);
  await so.ok('admin:users', { userId: ids.outsider, role: 'guest' });
  const list = await s.waitFor('channels', (l) => !l.some((c) => c.id === ch.ventas));
  assert.ok(!list.some((c) => c.type === 'public' && !c.members.includes(ids.outsider)));
  assert.ok((await s.emitAck('history', { channelId: ch.ventas })).error);
});
