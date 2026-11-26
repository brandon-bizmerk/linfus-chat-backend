// Administración > Miembros and user groups: authz (members/guests locked out), account type rules, member -> guest
// with kept channels, guest expiry, deactivate / reactivate, revoke sessions, transfer ownership, CSV; user groups
// (@handle mentions, default channels, guests never see them).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, Client, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');

let srv; const sockets = [];
let owner; let admin; let member; let member2; let guest;
let ids = {}; let ch = {};
let so; let sa; let sm; let sm2; let sg;
const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };

test.before(async () => {
  srv = await startServer({ label: 'admin-members' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  ch.ventas = (await so.ok('channel:create', { name: 'ventas', isPrivate: false })).id;
  ch.secreto = (await so.ok('channel:create', { name: 'secreto', isPrivate: true })).id;
  admin = await invitePerson(owner, { role: 'admin', name: 'Ada Admin', email: 'ada@b.co' });
  member = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [ch.acme, ch.ventas] });
  member2 = await invitePerson(owner, { name: 'Nora', email: 'nora@b.co' });
  guest = await invitePerson(owner, { role: 'guest', channelIds: [ch.acme], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  ids = { owner: (await me(owner)).id, admin: (await me(admin)).id, member: (await me(member)).id, member2: (await me(member2)).id, guest: (await me(guest)).id };
  sa = await sock(admin); sm = await sock(member); sm2 = await sock(member2); sg = await sock(guest);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('admin endpoints are closed to members, guests and anonymous people', async () => {
  const anon = new Client(srv.base);
  for (const url of ['/api/admin/members', '/api/admin/members.csv', '/api/admin/settings', '/api/admin/analytics', '/api/admin/audit', '/api/admin/audit.csv', '/api/admin/exports', '/api/admin/retention/preview?days=30']) {
    assert.equal((await member.get(url)).status, 403, `member ${url}`);
    assert.equal((await guest.get(url)).status, 403, `guest ${url}`);
    assert.equal((await anon.get(url)).status, 401, `anon ${url}`);
  }
  assert.equal((await member.post(`/api/admin/members/${ids.member2}`, { deactivated: true })).status, 403);
  assert.equal((await guest.post(`/api/admin/members/${ids.member}/revoke-sessions`)).status, 403);
  assert.equal((await member.req('PATCH', '/api/admin/settings', { workspace: { name: 'Hack' } })).status, 403);
  assert.equal((await member.post('/api/admin/exports', { scope: 'public' })).status, 403);
});

test('members list: filters, last activity, CSV with formula protection', async () => {
  const all = (await admin.get('/api/admin/members')).body;
  assert.equal(all.counts.active, 5);
  assert.equal(all.counts.guests, 1);
  assert.ok(all.members.every((m) => m.email), 'admins see e-mails');
  assert.deepEqual((await admin.get('/api/admin/members?role=guest')).body.members.map((m) => m.id), [ids.guest]);
  assert.deepEqual((await admin.get('/api/admin/members?q=NORA')).body.members.map((m) => m.id), [ids.member2]);
  assert.ok((await admin.get('/api/admin/members')).body.members.find((m) => m.id === ids.member).lastActiveAt);
  await sm2.ok('profile', { title: '=HYPERLINK("http://x")' });
  const csv = await admin.get('/api/admin/members.csv');
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  const raw = Buffer.from(await (await fetch(`${srv.base}/api/admin/members.csv`, { headers: { cookie: admin.cookie } })).arrayBuffer());
  assert.equal(raw.subarray(0, 3).toString('hex'), 'efbbbf', 'UTF-8 BOM for Excel');
  assert.ok(csv.text.includes(`"'=HYPERLINK(""http://x"")"`), 'formula escaped');
});

test('account type rules: admins cannot touch admins or the owner; owner can', async () => {
  const other = await invitePerson(owner, { role: 'admin', name: 'Otro Admin', email: 'otro@b.co' });
  const otherId = (await me(other)).id;
  assert.equal((await admin.post(`/api/admin/members/${otherId}`, { role: 'member' })).status, 403);
  assert.equal((await admin.post(`/api/admin/members/${ids.owner}`, { deactivated: true })).status, 403);
  assert.equal((await admin.post(`/api/admin/members/${ids.admin}`, { role: 'member' })).status, 403, 'not on yourself');
  assert.equal((await admin.post(`/api/admin/members/${ids.member2}`, { role: 'owner' })).status, 400);
  assert.equal((await owner.post(`/api/admin/members/${otherId}`, { role: 'member' })).status, 200);
  assert.equal((await admin.post(`/api/admin/members/${otherId}`, { role: 'admin' })).status, 200, 'admins may promote members');
  const ev = (await owner.get('/api/admin/audit?category=members')).body.events;
  assert.ok(ev.some((e) => e.action === 'member.role_changed' && e.meta.from === 'member' && e.meta.to === 'admin'));
});

test('member -> guest keeps only the chosen channels; guest -> member rejoins default channels', async () => {
  const s = sm2;
  const r = await admin.post(`/api/admin/members/${ids.member2}`, { role: 'guest', keepChannelIds: [] });
  assert.equal(r.status, 400, 'needs at least one kept channel the person is in');
  await so.ok('channel:add', { channelId: ch.ventas, userIds: [ids.member2] });
  assert.equal((await admin.post(`/api/admin/members/${ids.member2}`, { role: 'guest', keepChannelIds: [ch.ventas] })).status, 200);
  const list = await s.waitFor('channels', (l) => l.every((c) => c.id === ch.ventas || c.type === 'dm'));
  assert.deepEqual(list.filter((c) => c.type !== 'dm').map((c) => c.id), [ch.ventas]);
  assert.ok((await s.emitAck('history', { channelId: ch.general })).error);
  assert.equal((await admin.post(`/api/admin/members/${ids.member2}`, { role: 'member' })).status, 200);
  const back = await s.waitFor('channels', (l) => l.some((c) => c.id === ch.general && c.isMember));
  assert.ok(back.some((c) => c.id === ch.general));
});

test('guest expiration date: blocks sign-in and sockets once it passes', async () => {
  const soon = Date.now() + 1500;
  assert.equal((await admin.post(`/api/admin/members/${ids.guest}`, { guestExpiresAt: Date.now() - 86400e3 })).status, 400, 'must be in the future');
  assert.equal((await admin.post(`/api/admin/members/${ids.member}`, { guestExpiresAt: soon })).status, 200, 'ignored for members');
  assert.equal((await admin.get('/api/admin/members?q=mario')).body.members[0].guestExpiresAt, null);
  assert.equal((await admin.post(`/api/admin/members/${ids.guest}`, { guestExpiresAt: soon })).status, 200);
  const gs = await connect(srv.base, guest.cookie); sockets.push(gs);
  await sleep(1700);
  await srv.ctx.jobs.tick();
  await sleep(200);
  assert.equal(gs.connected, false, 'expired guest is disconnected');
  const r = await new Client(srv.base).post('/api/login', { email: 'carla@acme.com', password: 'clave-segura-2' });
  assert.equal(r.status, 401);
  assert.equal(r.body.code, 'guest_expired');
  assert.equal((await admin.post(`/api/admin/members/${ids.guest}`, { guestExpiresAt: null })).status, 200, 'renewed');
  assert.equal((await guest.post('/api/login', { email: 'carla@acme.com', password: 'clave-segura-2' })).status, 200);
  sg = await sock(guest);
});

test('deactivate signs the person out everywhere; reactivate lets them back in', async () => {
  const extra = new Client(srv.base);
  await extra.post('/api/login', { email: 'nora@b.co', password: 'clave-segura-2' });
  const es = await connect(srv.base, extra.cookie); sockets.push(es);
  assert.equal((await admin.post(`/api/admin/members/${ids.member2}`, { deactivated: true })).status, 200);
  await sleep(150);
  assert.equal(es.connected, false);
  assert.equal((await extra.get('/api/state')).body.me, null);
  const r = await new Client(srv.base).post('/api/login', { email: 'nora@b.co', password: 'clave-segura-2' });
  assert.equal(r.body.code, 'deactivated');
  assert.equal((await admin.post(`/api/admin/members/${ids.member2}`, { deactivated: false })).status, 200);
  assert.equal((await member2.post('/api/login', { email: 'nora@b.co', password: 'clave-segura-2' })).status, 200);
});

test('revoke sessions (admin) and reset-password links follow the same rules', async () => {
  const r = await admin.post(`/api/admin/members/${ids.member2}/revoke-sessions`);
  assert.equal(r.status, 200);
  assert.ok(r.body.count >= 1);
  assert.equal((await member2.get('/api/state')).body.me, null);
  assert.equal((await member2.post('/api/login', { email: 'nora@b.co', password: 'clave-segura-2' })).status, 200);
  assert.equal((await admin.post(`/api/admin/members/${ids.owner}/revoke-sessions`)).status, 403);
  assert.equal((await admin.post('/api/admin/reset-link', { userId: ids.owner })).status, 403);
  assert.equal((await admin.post('/api/admin/reset-link', { userId: ids.member2 })).status, 200);
});

test('user groups: create, @handle mention notifies members, default channels, guests never see them', async () => {
  assert.equal((await guest.get('/api/usergroups')).status, 403);
  assert.equal((await guest.post('/api/usergroups', { name: 'X' })).status, 403);
  assert.equal((await member.post('/api/usergroups', { name: 'Ventas', handle: 'here' })).status, 400, 'reserved');
  assert.equal((await member.post('/api/usergroups', { name: 'Ventas', handle: 'Ventas!' })).status, 400, 'invalid');
  assert.equal((await member.post('/api/usergroups', { name: 'Ventas', memberIds: [ids.guest] })).status, 400, 'no guests');
  const r = await member.post('/api/usergroups', { name: 'Equipo de Ventas', handle: 'ventas', description: 'Todo el equipo comercial', memberIds: [ids.member, ids.member2], channelIds: [ch.ventas, ch.secreto] });
  assert.equal(r.status, 200, r.text);
  const g = r.body.group;
  assert.equal(g.handle, 'ventas');
  assert.deepEqual(g.channelIds, [ch.ventas], 'private channel the creator is not in is ignored');
  assert.equal((await member.post('/api/usergroups', { name: 'Otro', handle: 'VENTAS' })).status, 400, 'handle taken (case-insensitive)');
  const chans = await sm2.waitFor('channels', (l) => l.some((c) => c.id === ch.ventas && c.isMember)).catch(() => null);
  assert.ok(chans || (await sm2.ok('history', { channelId: ch.ventas })), 'member2 joined the default channel');
  await sa.waitFor('usergroup:updated', (x) => x.id === g.id);
  assert.ok(!sg.events.some((e) => e.ev === 'usergroup:updated'), 'guests never receive user groups');
  const sg2 = await sock(guest);
  assert.equal(sg2.bootstrap.userGroups.length, 0);
  const s2 = await sock(member);
  assert.equal(s2.bootstrap.userGroups[0].handle, 'ventas');
  // mention -> the group members get mention rows
  const msg = await so.ok('message:send', { channelId: ch.ventas, text: `Hola <!subteam^${g.id}|@ventas>, reunión a las 3` });
  const rows = (await srv.ctx.db.all('SELECT user_id FROM message_mentions WHERE message_id = ?', [msg.message.id])).map((x) => x.user_id).sort();
  assert.deepEqual(rows, [ids.member, ids.member2].sort());
  // guests cannot mention groups
  assert.match((await sg.emitAck('message:send', { channelId: ch.acme, text: `<!subteam^${g.id}|@ventas>` })).error, /grupos/);
  // disabled group -> no resolution
  assert.equal((await member.post(`/api/usergroups/${g.id}/disable`)).status, 200);
  const m2 = await so.ok('message:send', { channelId: ch.ventas, text: `otra vez <!subteam^${g.id}|@ventas>` });
  assert.equal((await srv.ctx.db.get('SELECT COUNT(*) AS n FROM message_mentions WHERE message_id = ?', [m2.message.id])).n, 0);
  assert.equal((await member.get(`/api/usergroups/${g.id}`)).status, 200);
  assert.equal((await member.post(`/api/usergroups/${g.id}/enable`)).status, 200);
  // policy: only admins manage groups
  await owner.req('PATCH', '/api/admin/settings', { policies: { userGroups: { manage: 'admins' } } });
  assert.equal((await member.req('PATCH', `/api/usergroups/${g.id}`, { name: 'x' })).status, 403);
  assert.equal((await admin.req('PATCH', `/api/usergroups/${g.id}`, { memberIds: [ids.member] })).status, 200);
  assert.deepEqual((await admin.get(`/api/usergroups/${g.id}`)).body.group.memberIds, [ids.member]);
  // deactivation removes from groups
  await owner.post(`/api/admin/members/${ids.member}`, { deactivated: true });
  assert.deepEqual((await admin.get(`/api/usergroups/${g.id}`)).body.group.memberIds, []);
  await owner.post(`/api/admin/members/${ids.member}`, { deactivated: false });
});

test('transfer ownership requires the owner password and a full member', async () => {
  assert.equal((await admin.post('/api/admin/transfer-ownership', { userId: ids.admin, password: 'clave-segura-2' })).status, 403);
  assert.equal((await owner.post('/api/admin/transfer-ownership', { userId: ids.admin, password: 'mala' })).status, 400);
  assert.equal((await owner.post('/api/admin/transfer-ownership', { userId: ids.guest, password: 'clave-segura-1' })).status, 400);
  assert.equal((await owner.post('/api/admin/transfer-ownership', { userId: ids.admin, password: 'clave-segura-1' })).status, 200);
  assert.equal((await me(admin)).role, 'owner');
  assert.equal((await me(owner)).role, 'admin');
  await sa.waitFor('workspace:role_changed', (x) => x.role === 'owner');
  // hand it back
  assert.equal((await admin.post('/api/admin/transfer-ownership', { userId: ids.owner, password: 'clave-segura-2' })).status, 200);
});

test('legacy admin:users socket event still works with the same rules', async () => {
  assert.ok((await sg.emitAck('admin:users', { userId: ids.member2, deactivated: true })).error);
  assert.ok((await so.ok('admin:users', { userId: ids.member2, role: 'admin' })).ok);
  assert.ok((await so.ok('admin:users', { userId: ids.member2, role: 'member' })).ok);
});
