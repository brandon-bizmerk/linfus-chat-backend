// Regression tests for the guests security/privacy review (tmp/findings/guests.md #1–#5, search.md #14).
// Clients (guests) must never reach #general/default channels, people outside their channels, or keep access
// after their date — and the DM guest rule must stay cheap in big groups.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { startServer, connect, setupWorkspace, invitePerson, me, Client } = require('../core/helpers');
const { inviteGuest } = require('./helpers');

let srv; const sockets = [];
let owner; let so;
const ch = {}; const ids = {};
let mario; let sMario; // member in proyecto-acme
let olga; // member who shares nothing with the clients

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const tokenOf = (url) => new URL(url).searchParams.get('invite');
async function accept(url, { name, email, password = 'clave-cliente-1' }) {
  const c = new Client(srv.base);
  const a = await c.post(`/api/invites/${tokenOf(url)}/accept`, { name, email, password });
  assert.equal(a.status, 200, a.text);
  c.id = (await srv.ctx.access.getUserByEmail(email)).id;
  return c;
}

test.before(async () => {
  srv = await startServer({ label: 'guests-review' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ids.owner = so.bootstrap.me.id;
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.random = so.bootstrap.channels.find((c) => c.name === 'random').id;
  ch.acme = (await so.ok('channel:create', { name: 'proyecto-acme', isPrivate: true })).id;
  ch.beta = (await so.ok('channel:create', { name: 'proyecto-beta', isPrivate: true })).id;
  ch.interno = (await so.ok('channel:create', { name: 'interno', isPrivate: true })).id;
  mario = await invitePerson(owner, { name: 'Mario Miembro', email: 'mario@bizmerk.co', channelIds: [ch.acme] });
  ids.mario = (await me(mario)).id;
  sMario = await sock(mario);
  olga = await invitePerson(owner, { name: 'Olga Oculta', email: 'olga@bizmerk.co', channelIds: [ch.interno] });
  ids.olga = (await me(olga)).id;
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

// ---------------------------------------------------------------- #1
test('#1 the generic invite link never puts a client in #general or default channels', async () => {
  const { access, db } = srv.ctx;
  const only = await owner.post('/api/invites', { role: 'guest', channelIds: [ch.general], company: 'ACME', uses: 'unlimited', expiresDays: 0 });
  assert.equal(only.status, 400, 'a client invite with only #general is rejected');
  const r = await owner.post('/api/invites', { role: 'guest', channelIds: [ch.general, ch.random, ch.acme], company: 'ACME', uses: 'unlimited', expiresDays: 0 });
  assert.equal(r.status, 200, r.text);
  const g = await accept(r.body.url, { name: 'Gabi Genérica', email: 'gabi@acme.com' });
  const user = await access.getUser(g.id);
  assert.equal(user.role, 'guest');
  assert.ok(!(await access.isMember(user, ch.general)), 'not in #general');
  assert.ok(!(await access.isMember(user, ch.random)), 'not in #random');
  assert.ok(await access.isMember(user, ch.acme), 'in the requested shared channel');
  assert.ok(await db.get('SELECT 1 AS x FROM guest_invites WHERE invite_id = ?', [r.body.id]), 'the link carries guest data (type, org)');
  const sg = await sock(g);
  assert.ok(!sg.bootstrap.users.some((u) => u.id === ids.olga), 'no company directory');
  assert.ok(!sg.bootstrap.channels.some((c) => c.id === ch.general));
});

// ---------------------------------------------------------------- #2
test('#2 a member cannot put a client in a group DM with people outside the client\'s channels', async () => {
  const { access } = srv.ctx;
  const g = await inviteGuest(owner, { channelIds: [ch.acme], company: 'ACME', name: 'Carla Cliente', email: 'carla@acme.com' });
  const carla = await access.getUser(g.id);
  const r = await sMario.emitAck('dm:open', { userIds: [g.id, ids.olga] });
  assert.ok(r && r.error, `group with a non-peer must fail: ${JSON.stringify(r)}`);
  assert.equal(r.code, 'guest_dm_not_allowed');
  assert.ok(!(await access.canSeeUser(carla, ids.olga)), 'the client still cannot see Olga');
  assert.equal((await g.get(`/api/users/${ids.olga}/profile`)).status, 404);

  // adding a non-peer to an existing group with a client
  const pedro = await invitePerson(owner, { name: 'Pedro Par', email: 'pedro@bizmerk.co', channelIds: [ch.acme] });
  ids.pedro = (await me(pedro)).id;
  const grp = await sMario.ok('dm:open', { userIds: [g.id, ids.pedro] });
  const add = await sMario.emitAck('channel:add', { channelId: grp.channel ? grp.channel.id : grp.id, userIds: [ids.olga] });
  assert.ok(add && add.error, `adding a non-peer must fail: ${JSON.stringify(add)}`);
  assert.equal(add.code, 'guest_dm_not_allowed');
  assert.ok(!(await access.canSeeUser(carla, ids.olga)));
});

test('#2 an old DM never lets a client open new DMs or ring someone it no longer shares a channel with', async () => {
  const { access, conversations } = srv.ctx;
  const g = await inviteGuest(owner, { channelIds: [ch.beta], company: 'Beta', name: 'Bruno Beta', email: 'bruno@beta.com' });
  const tomas = await invitePerson(owner, { name: 'Tomás Temporal', email: 'tomas@bizmerk.co', channelIds: [ch.beta] });
  ids.tomas = (await me(tomas)).id;
  const sg = await sock(g);
  const dm = await sg.ok('dm:open', { userIds: [ids.tomas] });
  const dmId = dm.channel ? dm.channel.id : dm.id;
  await conversations.removeMember(ch.beta, ids.tomas, { actorId: ids.owner, silent: true });
  const bruno = await access.getUser(g.id);
  assert.equal(await access.canDM(bruno, [ids.tomas]), false, 'DM co-membership does not grant DMs');
  assert.ok((await sg.emitAck('dm:open', { userIds: [ids.tomas] })).error);
  const st = await sock(tomas);
  const j = await sg.emitAck('huddle:join', { channelId: dmId });
  assert.ok(j && j.error, `a client cannot start a huddle with a non-peer: ${JSON.stringify(j)}`);
  assert.ok(!st.events.some((e) => e.ev === 'huddle:ring'), 'Tomás is never rung');
  const k = await st.emitAck('huddle:join', { channelId: dmId });
  assert.ok(k && k.error, 'nor can the member ring the client there');
});

// ---------------------------------------------------------------- #3
test('#3 an invitation accepted after the access date creates an already-expired guest (fail closed)', async () => {
  const { access, db } = srv.ctx;
  const accessAt = Date.now() + 2 * 36e5;
  const r = await owner.post('/api/guests/invites', { type: 'multi', channelIds: [ch.acme], company: 'ACME', expiresAt: accessAt, linkExpiresDays: 0, uses: 'unlimited' });
  assert.equal(r.status, 200, r.text);
  const inv = await db.get('SELECT expires_at FROM invites WHERE id = ?', [r.body.id]);
  assert.ok(inv.expires_at !== null && inv.expires_at <= accessAt, 'the link never outlives the access date');
  // the access date passes while the link is still alive
  const past = Date.now() - 60e3;
  await db.run('UPDATE guest_invites SET guest_expires_at = ? WHERE invite_id = ?', [past, r.body.id]);
  const c = new Client(srv.base);
  const a = await c.post(`/api/invites/${tokenOf(r.body.url)}/accept`, { name: 'Tardío', email: 'tardio@acme.com', password: 'clave-cliente-1' });
  if (a.status === 200) {
    const u = await access.getUserByEmail('tardio@acme.com');
    assert.ok(u.guest_expires_at, 'the expiry date is kept');
    assert.equal(access.isActive(u), false, 'the guest is already expired');
    assert.equal((await c.get('/api/state')).body.me, null, 'no working session');
  } else {
    assert.equal(await access.getUserByEmail('tardio@acme.com'), undefined);
  }
});

// ---------------------------------------------------------------- #4
test('#4 member -> guest never keeps #general/default channels; guest type follows the kept channels', async () => {
  const { access, db } = srv.ctx;
  const nora = await invitePerson(owner, { name: 'Nora Nueva', email: 'nora@bizmerk.co', channelIds: [ch.acme, ch.beta] });
  const noraId = (await me(nora)).id;
  assert.ok(await access.isMember(noraId, ch.general));
  const k = await owner.post(`/api/admin/members/${noraId}`, { role: 'guest', keepChannelIds: [ch.general, ch.acme] });
  assert.equal(k.status, 400, 'default channels cannot be kept');
  assert.equal(k.body.code, 'guest_not_allowed_in_default');
  assert.equal((await access.getUser(noraId)).role, 'member', 'nothing changed');
  const bad = await owner.post(`/api/admin/members/${noraId}`, { role: 'guest', guestType: 'single', keepChannelIds: [ch.acme, ch.beta] });
  assert.equal(bad.status, 400, 'single-channel guests keep exactly one channel');
  // API without keepChannelIds: defaults are still dropped
  assert.equal((await owner.post(`/api/admin/members/${noraId}`, { role: 'guest' })).status, 200);
  assert.ok(!(await access.isMember(noraId, ch.general)) && !(await access.isMember(noraId, ch.random)), 'out of default channels');
  assert.equal((await db.get('SELECT guest_type FROM guest_accounts WHERE user_id = ?', [noraId])).guest_type, 'multi');
  // back to member, then single-channel guest
  assert.equal((await owner.post(`/api/admin/members/${noraId}`, { role: 'member' })).status, 200);
  assert.equal((await owner.post(`/api/admin/members/${noraId}`, { role: 'guest', guestType: 'single', keepChannelIds: [ch.acme] })).status, 200);
  assert.equal((await db.get('SELECT guest_type FROM guest_accounts WHERE user_id = ?', [noraId])).guest_type, 'single');
  // a former single-channel guest converted back keeping two channels is multi-channel
  assert.equal((await owner.post(`/api/admin/members/${noraId}`, { role: 'member' })).status, 200);
  await so.ok('channel:add', { channelId: ch.beta, userIds: [noraId] });
  assert.equal((await owner.post(`/api/admin/members/${noraId}`, { role: 'guest', keepChannelIds: [ch.acme, ch.beta] })).status, 200);
  assert.equal((await db.get('SELECT guest_type FROM guest_accounts WHERE user_id = ?', [noraId])).guest_type, 'multi', 'no stale single type');
});

// ---------------------------------------------------------------- #5
test('#5 the DM guest rule does a bounded amount of work in a 100-person group with guests', async () => {
  const { db, access, conversations } = srv.ctx;
  const now = Date.now();
  const mk = async (role, i) => {
    const id = `usr_perf${role[0]}${i}${crypto.randomBytes(3).toString('hex')}`;
    await db.run('INSERT INTO users (id, email, name, role, company, pw_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, `${id}@perf.co`, `${role} ${i}`, role, role === 'guest' ? 'Perf' : '', 'x', now]);
    return id;
  };
  const members = []; for (let i = 0; i < 99; i++) members.push(await mk('member', i));
  const guests = []; for (let i = 0; i < 30; i++) guests.push(await mk('guest', i));
  const sala = await conversations.createChannel({ name: 'perf-sala', type: 'private', createdBy: ids.owner, silent: true });
  for (const id of [...members, ...guests]) await db.run('INSERT INTO channel_members (channel_id, user_id, joined_at, last_read_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', [sala.id, id, now, now]);
  const ownerUser = await access.getUser(ids.owner);
  const withGuests = (await conversations.openDm(ownerUser, [...members.slice(0, 69), ...guests])).channel;
  const noGuests = (await conversations.openDm(ownerUser, members)).channel;

  const count = async (channelId) => {
    let n = 0;
    const orig = { get: db.get, all: db.all, run: db.run };
    db.get = (...a) => { n++; return orig.get(...a); };
    db.all = (...a) => { n++; return orig.all(...a); };
    db.run = (...a) => { n++; return orig.run(...a); };
    try { await so.ok('message:send', { channelId, text: 'hola a todos', clientId: crypto.randomUUID() }); } finally { Object.assign(db, orig); }
    return n;
  };
  await count(noGuests.id); await count(withGuests.id); // warm up
  const base = await count(noGuests.id);
  const guestCase = await count(withGuests.id);
  assert.ok(guestCase - base < 60, `guest rule must not scale with guests × people: ${guestCase} vs ${base} queries`);
});

// ---------------------------------------------------------------- #14
test('#14 clients do not discover apps (bots) outside their channels', async () => {
  const { access, bots } = srv.ctx;
  const app1 = await bots.ensure('jira-review', { name: 'Jira Secreto', title: 'App interna', ownerId: ids.owner });
  const app2 = await bots.ensure('acme-review', { name: 'Bot Acme', title: 'App del proyecto', ownerId: ids.owner });
  await so.ok('channel:add', { channelId: ch.acme, userIds: [app2.id] }).catch(() => srv.ctx.conversations.addMembers(ch.acme, [app2.id]));
  const g = await inviteGuest(owner, { channelIds: [ch.acme], company: 'ACME', name: 'Dora Descubre', email: 'dora@acme.com' });
  const dora = await access.getUser(g.id);
  assert.ok(!(await access.visibleUserIds(dora)).includes(app1.id), 'outside app not visible');
  assert.equal(await access.canSeeUser(dora, app1.id), false);
  assert.ok(await access.canSeeUser(dora, app2.id), 'an app in the client\'s channel is visible');
  const sg = await sock(g);
  assert.ok(!sg.bootstrap.users.some((u) => u.id === app1.id));
  const people = await g.get('/api/people?accountType=bot');
  assert.ok(!JSON.stringify(people.body || '').includes(app1.id), 'directory does not list the outside app');
  assert.ok(!JSON.stringify(people.body || '').includes('Jira Secreto'));
});

// ---------------------------------------------------------------- codex #9
test('codex #9 clients neither list nor run slash commands of apps outside their channels', async () => {
  const mk = async (name, command) => {
    const r = await owner.post('/api/integrations/apps', { name, description: 'interna' });
    assert.equal(r.status, 200, r.text);
    const c = await owner.post(`/api/integrations/apps/${r.body.app.id}/commands`, { command, url: 'https://example.com/cmd', description: `${name} cmd` });
    assert.equal(c.status, 200, c.text);
    return r.body.app;
  };
  await mk('Jira Secreto Interno', '/jira-interno');
  const acmeApp = await mk('Bot Proyecto Acme', '/acme-estado');
  assert.equal((await owner.post(`/api/integrations/apps/${acmeApp.id}/channels`, { channelId: ch.acme })).status, 200);
  const g = await inviteGuest(owner, { channelIds: [ch.acme], company: 'ACME', name: 'Ceci Comandos', email: 'ceci@acme.com' });
  const sg = await sock(g);
  const list = await sg.ok('commands:list');
  const names = list.commands.map((c) => c.command);
  assert.ok(!names.includes('/jira-interno'), 'internal app command hidden from the client');
  assert.ok(!JSON.stringify(list).includes('Jira Secreto Interno'), 'internal app name hidden');
  assert.ok(names.includes('/acme-estado'), 'command of an app in the client\'s channel is listed');
  const run = await sg.emitAck('command:run', { channelId: ch.acme, command: '/jira-interno', text: 'x' });
  assert.equal(run.error && run.code, 'unknown_command', JSON.stringify(run));
  const memberList = await sMario.ok('commands:list');
  assert.ok(memberList.commands.some((c) => c.command === '/jira-interno'), 'members still see every command');
});
