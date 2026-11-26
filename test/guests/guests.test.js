// Feature #09 — guests, client organizations, shared channels, external policy, expiry.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep, Client } = require('../core/helpers');
const { inviteGuest, PNG } = require('./helpers');

let srv; const sockets = [];
let owner; let member; let so; let sm;
const ch = {};
let ownerId; let memberId;

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const expectErr = async (s, ev, data) => { const r = await s.emitAck(ev, data); assert.ok(r && r.error, `${ev} should fail: ${JSON.stringify(r)}`); return r; };

test.before(async () => {
  srv = await startServer({ label: 'guests' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ownerId = so.bootstrap.me.id;
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.acme = (await so.ok('channel:create', { name: 'proyecto-acme', isPrivate: true })).id;
  ch.acme2 = (await so.ok('channel:create', { name: 'acme-soporte', isPrivate: false })).id;
  ch.globex = (await so.ok('channel:create', { name: 'globex', isPrivate: true })).id;
  ch.interno = (await so.ok('channel:create', { name: 'interno', isPrivate: true })).id;
  member = await invitePerson(owner, { name: 'Mario Miembro', email: 'mario@bizmerk.co', channelIds: [ch.acme, ch.globex] });
  memberId = (await me(member)).id;
  sm = await sock(member);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('multi-channel guest invite: org, type and expiry are attached; badge data reaches everyone', async () => {
  const exp = Date.now() + 20 * 864e5;
  const g = await inviteGuest(owner, { channelIds: [ch.acme], company: 'ACME S.A.S.', expiresAt: exp, name: 'Carla Cliente', email: 'carla@acme.com' });
  const sg = await sock(g);
  assert.equal(sg.bootstrap.me.role, 'guest');
  assert.equal(sg.bootstrap.me.guest.type, 'multi');
  assert.equal(sg.bootstrap.me.guest.orgName, 'ACME S.A.S.');
  assert.equal(sg.bootstrap.me.guest.expiresAt, exp);
  assert.equal(sg.bootstrap.myGuest.type, 'multi');
  assert.deepEqual(sg.bootstrap.orgs.map((o) => o.name), ['ACME S.A.S.']);
  assert.equal(sg.bootstrap.orgs[0].domain, undefined, 'guests do not get admin-only org fields');
  const acmeView = sg.bootstrap.channels.find((c) => c.id === ch.acme);
  assert.equal(acmeView.shared, true);
  assert.equal(acmeView.guestCanPost, true);
  // members see the badge + expiry, and the channel as shared with the org
  await sm.waitFor('user:updated', (u) => u.id === g.id && u.guest && u.guest.orgName === 'ACME S.A.S.');
  const s2 = await sock(member);
  const gv = s2.bootstrap.users.find((u) => u.id === g.id);
  assert.equal(gv.guest.orgName, 'ACME S.A.S.');
  assert.equal(gv.guest.expiresAt, exp);
  const cv = s2.bootstrap.channels.find((c) => c.id === ch.acme);
  assert.equal(cv.shared, true);
  assert.deepEqual(cv.sharedOrgs, [sg.bootstrap.orgs[0].id]);
  assert.equal(cv.guestCount, 1);
  const info = await s2.ok('guests:channel', { channelId: ch.acme });
  assert.equal(info.orgs[0].name, 'ACME S.A.S.');
  assert.deepEqual(info.orgs[0].guests, [g.id]);
  // the expiry warning job was scheduled
  assert.ok(await srv.ctx.jobs.get(`guest-expire:${g.id}`));
  assert.ok(await srv.ctx.jobs.get(`guest-warn:${g.id}`));
  s2.close();
});

test('guest invitations validate channels, type and permissions', async () => {
  let r = await owner.post('/api/guests/invites', { type: 'single', channelIds: [ch.acme, ch.acme2], company: 'X' });
  assert.equal(r.status, 400); assert.equal(r.body.code, 'single_channel_guest_requires_one_channel');
  r = await owner.post('/api/guests/invites', { type: 'multi', channelIds: [ch.general], company: 'X' });
  assert.equal(r.status, 400); assert.equal(r.body.code, 'guest_not_allowed_in_default');
  r = await owner.post('/api/guests/invites', { type: 'multi', channelIds: [], company: 'X' });
  assert.equal(r.status, 400);
  r = await owner.post('/api/guests/invites', { type: 'multi', channelIds: [ch.acme] });
  assert.equal(r.status, 400); assert.equal(r.body.code, 'no_company');
  r = await member.post('/api/guests/invites', { type: 'multi', channelIds: [ch.interno], company: 'X' });
  assert.equal(r.status, 400, 'members cannot invite into private channels they are not in'); assert.equal(r.body.code, 'channel_not_accessible');
  r = await owner.post('/api/guests/invites', { type: 'multi', channelIds: [ch.acme], company: 'X', expiresAt: Date.now() - 1000 });
  assert.equal(r.status, 400); assert.equal(r.body.code, 'bad_guest_expiry');
  const list = await owner.get('/api/guests/invites');
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.body.invites));
});

test('single-channel guests can only ever be in one channel; converting keeps one channel', async () => {
  const g = await inviteGuest(owner, { type: 'single', channelIds: [ch.acme], company: 'ACME S.A.S.', name: 'Sandra Solo', email: 'sandra@acme.com' });
  const sg = await sock(g);
  assert.equal(sg.bootstrap.me.guest.type, 'single');
  let r = await expectErr(so, 'channel:add', { channelId: ch.acme2, userIds: [g.id] });
  assert.equal(r.code, 'single_channel_guest_limit');
  r = await expectErr(so, 'guests:channels:add', { userId: g.id, channelIds: [ch.acme2] });
  assert.equal(r.code, 'single_channel_guest_limit');
  await so.ok('guests:update', { userId: g.id, type: 'multi' });
  await so.ok('guests:channels:add', { userId: g.id, channelIds: [ch.acme2] });
  assert.ok(await srv.ctx.access.isMember(g.id, ch.acme2));
  r = await expectErr(so, 'guests:update', { userId: g.id, type: 'single' });
  assert.equal(r.code, 'keep_channel_required');
  await so.ok('guests:update', { userId: g.id, type: 'single', keepChannelId: ch.acme2 });
  assert.ok(!(await srv.ctx.access.isMember(g.id, ch.acme)));
  assert.ok(await srv.ctx.access.isMember(g.id, ch.acme2));
  await sg.waitFor('channel:removed', (p) => p.id === ch.acme);
  const audits = (await srv.ctx.audit.list({ limit: 200 })).filter((a) => a.action === 'guest.update' && a.meta.userId === g.id);
  assert.ok(audits.length >= 2);
});

test('guests are never added to #general; members may add guests only when the workspace allows it', async () => {
  const carla = await srv.ctx.access.getUserByEmail('carla@acme.com');
  let r = await expectErr(so, 'channel:add', { channelId: ch.general, userIds: [carla.id] });
  assert.equal(r.code, 'guest_not_allowed_in_default');
  await so.ok('guests:settings:update', { membersCanAddGuests: false });
  r = await expectErr(sm, 'channel:add', { channelId: ch.globex, userIds: [carla.id] });
  assert.equal(r.code, 'guest_requires_admin');
  assert.ok((await sm.emitAck('guests:settings:update', { membersCanAddGuests: true })).error, 'only admins change guest settings');
  await so.ok('guests:settings:update', { membersCanAddGuests: true });
  await sm.ok('channel:add', { channelId: ch.globex, userIds: [carla.id] });
  assert.ok(await srv.ctx.access.isMember(carla.id, ch.globex));
  await srv.ctx.conversations.removeMember(ch.globex, carla.id, { actorId: ownerId, silent: true });
});

test('guests cannot use @channel/@here/@everyone or group mentions unless the workspace policy allows it', async () => {
  const g = new Client(srv.base);
  await g.post('/api/login', { email: 'carla@acme.com', password: 'clave-cliente-1' });
  const sg = await sock(g);
  let r = await expectErr(sg, 'message:send', { channelId: ch.acme, text: 'Hola <!channel>' });
  assert.match(r.code, /broadcast_restricted/);
  r = await expectErr(sg, 'message:send', { channelId: ch.acme, text: 'Hola <!here>' });
  assert.match(r.code, /broadcast_restricted/);
  r = await expectErr(sg, 'message:send', { channelId: ch.acme, text: 'Hola <!subteam^ugr_abc123>' });
  assert.match(r.code, /group_mention/);
  await sm.ok('message:send', { channelId: ch.acme, text: 'Equipo <!channel>' });
  const setBroadcast = async (v) => assert.equal((await owner.req('PATCH', '/api/admin/settings', { policies: { mentions: { broadcast: v } } })).status, 200);
  await setBroadcast('everyone');
  await sg.ok('message:send', { channelId: ch.acme, text: 'Ahora sí <!channel>' });
  await setBroadcast('admins');
  r = await expectErr(sm, 'message:send', { channelId: ch.acme, text: 'Otra vez <!channel>' });
  assert.equal(r.code, 'broadcast_restricted');
  await so.ok('message:send', { channelId: ch.acme, text: 'Admin <!channel>' });
  await setBroadcast('members');
  r = await sg.ok('message:send', { channelId: ch.acme, text: 'Mensaje normal del cliente' });
  assert.ok(r.message.id);
});

test('per-channel policy for externals: read-only and no uploads', async () => {
  const g = new Client(srv.base);
  await g.post('/api/login', { email: 'carla@acme.com', password: 'clave-cliente-1' });
  const sg = await sock(g);
  assert.ok((await sm.emitAck('guests:channel:policy', { channelId: ch.acme, canPost: false })).error, 'only the creator or admins');
  assert.ok((await sg.emitAck('guests:channel:policy', { channelId: ch.acme, canPost: true })).error, 'never guests');
  await so.ok('guests:channel:policy', { channelId: ch.acme, canPost: false });
  const view = await sg.waitFor('channel:updated', (c) => c.id === ch.acme && c.guestCanPost === false);
  assert.equal(view.guestPolicy.canPost, false);
  let r = await expectErr(sg, 'message:send', { channelId: ch.acme, text: 'no debería salir' });
  assert.equal(r.code, 'guest_post_restricted');
  await sm.ok('message:send', { channelId: ch.acme, text: 'el equipo sí publica' });
  const sys = (await so.ok('history', { channelId: ch.acme })).messages.filter((m) => m.subtype === 'channel_guest_policy');
  assert.equal(sys.length, 1);
  await so.ok('guests:channel:policy', { channelId: ch.acme, canPost: true, canUpload: false });
  const fd = new FormData();
  fd.append('channelId', ch.acme);
  fd.append('files', new Blob([Buffer.from('hola')], { type: 'text/plain' }), 'nota.txt');
  const up = await g.req('POST', '/api/upload', fd);
  if (up.status === 200) {
    r = await expectErr(sg, 'message:send', { channelId: ch.acme, text: 'con archivo', files: [up.body.files[0].id] });
    assert.equal(r.code, 'guest_upload_restricted');
  } else {
    assert.equal(up.status, 403);
  }
  await sg.ok('message:send', { channelId: ch.acme, text: 'solo texto está bien' });
  await so.ok('guests:channel:policy', { channelId: ch.acme, canPost: true, canUpload: true });
  assert.ok((await srv.ctx.audit.list({ limit: 300 })).some((a) => a.action === 'channel.guest_policy'));
});

test('organizations: create, rename, logo, visibility and permissions', async () => {
  const g = new Client(srv.base);
  await g.post('/api/login', { email: 'carla@acme.com', password: 'clave-cliente-1' });
  const sg = await sock(g);
  assert.ok((await sg.emitAck('orgs:create', { name: 'Hackers' })).error);
  const globex = (await sm.ok('orgs:create', { name: 'Globex', domain: 'https://www.globex.com/x' })).org;
  assert.equal(globex.domain, 'globex.com');
  assert.ok((await sm.emitAck('orgs:create', { name: 'globex' })).error, 'names are unique (case-insensitive)');
  assert.ok((await sm.emitAck('orgs:update', { id: globex.id, name: 'Globex Corp' })).error, 'only admins edit');
  // guests never learn about orgs unrelated to them
  const orgs = (await sg.ok('orgs:list')).orgs.map((o) => o.name);
  assert.deepEqual(orgs, ['ACME S.A.S.']);
  assert.ok(!sg.events.some((e) => JSON.stringify(e.payload || '').includes('Globex')));
  // logo
  const acme = (await so.ok('orgs:list')).orgs.find((o) => o.name === 'ACME S.A.S.');
  const fd = new FormData();
  fd.append('file', new Blob([PNG], { type: 'image/png' }), 'logo.png');
  let r = await member.req('POST', `/api/guests/orgs/${acme.id}/logo`, fd);
  assert.equal(r.status, 403);
  const fd2 = new FormData();
  fd2.append('file', new Blob([PNG], { type: 'image/png' }), 'logo.png');
  r = await owner.req('POST', `/api/guests/orgs/${acme.id}/logo`, fd2);
  assert.equal(r.status, 200, r.text);
  const logoUrl = r.body.org.logoUrl;
  assert.ok(logoUrl);
  assert.equal((await g.get(logoUrl)).status, 200, 'the org\'s own guests see its logo');
  const fd3 = new FormData();
  fd3.append('file', new Blob([Buffer.from('not an image')], { type: 'image/png' }), 'x.png');
  assert.equal((await owner.req('POST', `/api/guests/orgs/${acme.id}/logo`, fd3)).status, 400);
  const fd4 = new FormData();
  fd4.append('file', new Blob([PNG], { type: 'image/png' }), 'g.png');
  const gl = await owner.req('POST', `/api/guests/orgs/${globex.id}/logo`, fd4);
  assert.equal((await g.get(gl.body.org.logoUrl)).status, 404, 'other orgs\' logos are private');
  // rename propagates to guests' company
  await so.ok('orgs:update', { id: acme.id, name: 'ACME' });
  await sm.waitFor('user:updated', (u) => u.email === 'carla@acme.com' && u.guest.orgName === 'ACME');
  assert.equal((await srv.ctx.access.getUserByEmail('carla@acme.com')).company, 'ACME');
});

test('share a channel with an org and revoke it in one click (removes every guest of that org)', async () => {
  const globex = (await so.ok('orgs:list')).orgs.find((o) => o.name === 'Globex');
  const g1 = await inviteGuest(owner, { channelIds: [ch.acme2], orgId: globex.id, name: 'Gina Globex', email: 'gina@globex.com' });
  const g2 = await inviteGuest(member, { channelIds: [ch.globex], orgId: globex.id, name: 'Gus Globex', email: 'gus@globex.com' });
  const s1 = await sock(g1);
  // share #globex with Globex: Gina (not yet in it) is added automatically
  const r = await sm.ok('guests:channel:share', { channelId: ch.globex, orgId: globex.id });
  assert.deepEqual(r.added, [g1.id]);
  assert.equal(r.sharing.orgs[0].linked, true);
  await s1.waitFor('channels', (list) => list.some((c) => c.id === ch.globex));
  assert.ok((await so.emitAck('guests:channel:share', { channelId: ch.general, orgId: globex.id })).error, '#general is never shared');
  // Gina can DM the member now (they share #globex)
  const dm = await s1.ok('dm:open', { userIds: [memberId] });
  await s1.ok('message:send', { channelId: dm.id, text: 'Hola Mario' });
  // revoke
  const rv = await sm.ok('guests:channel:revoke', { channelId: ch.globex, orgId: globex.id });
  assert.deepEqual(rv.removed.sort(), [g1.id, g2.id].sort());
  assert.ok(!(await srv.ctx.access.isMember(g1.id, ch.globex)));
  assert.ok(!(await srv.ctx.access.isMember(g2.id, ch.globex)));
  await s1.waitFor('channel:removed', (p) => p.id === ch.globex);
  const hist = await sm.ok('history', { channelId: ch.globex });
  assert.ok(hist.messages.some((m) => m.subtype === 'channel_unshared' && /Globex/.test(m.text)));
  const a = (await srv.ctx.audit.list({ limit: 300 })).find((x) => x.action === 'channel.unshare');
  assert.deepEqual(a.meta.removed.sort(), [g1.id, g2.id].sort());
  // the DM stays readable but nobody can keep writing there (no shared channel any more)
  assert.ok(Array.isArray((await s1.ok('history', { channelId: dm.id })).messages));
  let e = await expectErr(s1, 'message:send', { channelId: dm.id, text: 'sigo aquí' });
  assert.equal(e.code, 'dm_not_allowed');
  e = await expectErr(sm, 'message:send', { channelId: dm.id, text: 'hola?' });
  assert.equal(e.code, 'dm_not_allowed');
});

test('guest directory for admins; members see only guests they work with; guests are refused', async () => {
  const list = await so.ok('guests:list');
  assert.equal(list.canManage, true);
  const carla = list.guests.find((g) => g.email === 'carla@acme.com');
  assert.equal(carla.type, 'multi');
  assert.ok(carla.channels.some((c) => c.id === ch.acme));
  const ml = await sm.ok('guests:list');
  assert.ok(ml.guests.every((g) => g.channels.length > 0 || g.hiddenChannels > 0));
  const g = new Client(srv.base);
  await g.post('/api/login', { email: 'carla@acme.com', password: 'clave-cliente-1' });
  const sg = await sock(g);
  assert.ok((await sg.emitAck('guests:list')).error);
  assert.ok((await sg.emitAck('guests:audit')).error);
  assert.ok((await sm.emitAck('guests:audit')).error);
  const au = await so.ok('guests:audit');
  assert.ok(au.entries.some((x) => x.action === 'guest.joined'));
});

test('expiry: warning DM, then the account stops working; renewing lets the guest back in', async () => {
  const g = await inviteGuest(owner, { channelIds: [ch.acme2], company: 'Initech', name: 'Iván Initech', email: 'ivan@initech.com' });
  const sg = await sock(g);
  // expires in two days: warning goes out right away (warnDays = 3)
  await so.ok('guests:update', { userId: g.id, expiresAt: Date.now() + 2 * 864e5 });
  await srv.ctx.jobs.tick();
  const bot = await srv.ctx.bots.byKey('bizmerk');
  assert.ok(bot, 'notice bot exists');
  const notice = await sg.waitFor('message:new', (m) => m.userId === bot.id && /vence/.test(m.text));
  assert.ok(notice);
  // now make it expire
  await so.ok('guests:update', { userId: g.id, expiresAt: Date.now() + 1500 });
  await sleep(1700);
  await srv.ctx.db.run("UPDATE jobs SET run_at = 0 WHERE dedupe_key = ?", [`guest-expire:${g.id}`]);
  await srv.ctx.jobs.tick();
  await sleep(200);
  assert.equal(sg.connected, false, 'expired guest is disconnected');
  const login = await new Client(srv.base).post('/api/login', { email: 'ivan@initech.com', password: 'clave-cliente-1' });
  assert.equal(login.status, 401);
  assert.equal(login.body.code, 'guest_expired');
  assert.ok((await srv.ctx.audit.list({ limit: 300 })).some((a) => a.action === 'guest.expired' && a.meta.userId === g.id));
  const listed = (await so.ok('guests:list')).guests.find((x) => x.userId === g.id);
  assert.equal(listed.expired, true);
  // renew
  await so.ok('guests:update', { userId: g.id, expiresAt: null });
  const again = await new Client(srv.base).post('/api/login', { email: 'ivan@initech.com', password: 'clave-cliente-1' });
  assert.equal(again.status, 200);
});
