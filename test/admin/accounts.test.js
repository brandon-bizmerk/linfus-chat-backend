// Accounts & profiles: sessions list / sign out other devices, login audit, invitation policy, profile editing with
// name policy, custom profile fields (incl. hidden ones), full profile privacy for guests, profile photo.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, Client, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');

let srv; const sockets = [];
let owner; let member; let guest; let outsider;
let ids = {}; let ch = {};
let so; let sm; let sg;
const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };

// Minimal PNG header (the server only reads magic bytes + IHDR size).
function png(w = 64, h = 64) {
  const b = Buffer.alloc(64);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(b, 0);
  b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
  return b;
}

test.before(async () => {
  srv = await startServer({ label: 'admin-accounts' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  member = await invitePerson(owner, { name: 'Mario Pérez', email: 'mario@b.co', channelIds: [ch.acme] });
  outsider = await invitePerson(owner, { name: 'Olga', email: 'olga@b.co' });
  guest = await invitePerson(owner, { role: 'guest', channelIds: [ch.acme], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  ids = { owner: (await me(owner)).id, member: (await me(member)).id, guest: (await me(guest)).id, outsider: (await me(outsider)).id };
  sm = await sock(member); sg = await sock(guest);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('sessions: list with device info, sign out one device and all other devices', async () => {
  const phone = new Client(srv.base);
  const r = await phone.post('/api/login', { email: 'mario@b.co', password: 'clave-segura-2' }, { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile Safari/604.1' });
  assert.equal(r.status, 200);
  const laptop = new Client(srv.base);
  await laptop.post('/api/login', { email: 'mario@b.co', password: 'clave-segura-2' }, { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/126.0 Safari/537.36' });
  const list = (await member.get('/api/account/sessions')).body.sessions;
  assert.equal(list.length, 3);
  assert.equal(list[0].current, true, 'current session first');
  assert.ok(list.some((s) => s.os === 'iOS' && s.type === 'mobile'));
  assert.ok(list.some((s) => s.browser === 'Chrome' && s.os === 'Windows'));
  assert.ok(list.every((s) => !('token_hash' in s) && /^[0-9a-f]{24}$/.test(s.id)));
  const current = list.find((s) => s.current);
  assert.equal((await member.post(`/api/account/sessions/${current.id}/revoke`)).status, 400, 'current session is closed with logout');
  const iphone = list.find((s) => s.os === 'iOS');
  assert.equal((await member.post(`/api/account/sessions/${iphone.id}/revoke`)).status, 200);
  assert.equal((await phone.get('/api/state')).body.me, null, 'phone signed out');
  assert.equal((await outsider.post(`/api/account/sessions/${list.find((s) => s.os === 'Windows').id}/revoke`)).status, 404, 'cannot revoke other people sessions');
  const ps = await connect(srv.base, laptop.cookie); sockets.push(ps);
  const out = await member.post('/api/account/sessions/revoke-others');
  assert.equal(out.body.count, 1);
  assert.equal((await laptop.get('/api/state')).body.me, null);
  await sleep(200);
  assert.equal(ps.connected, false, 'socket of the revoked session is disconnected');
  assert.ok((await member.get('/api/state')).body.me, 'this device stays signed in');
  assert.equal((await member.get('/api/account/sessions')).body.sessions.length, 1);
});

test('logins (ok and failed) are audited with the IP', async () => {
  await new Client(srv.base).post('/api/login', { email: 'olga@b.co', password: 'mala-clave-99' });
  const ev = (await owner.get('/api/admin/audit?category=auth')).body.events;
  assert.ok(ev.some((e) => e.action === 'auth.login_failed' && e.meta.email === 'olga@b.co' && e.ip));
  assert.ok(ev.some((e) => e.action === 'auth.login' && e.actor && e.actor.id === ids.member));
});

test('invitation policy: "solo administradores" blocks members, admins still invite', async () => {
  assert.equal((await owner.req('PATCH', '/api/admin/settings', { policies: { invites: { who: 'admins' } } })).status, 200);
  const r = await member.post('/api/invites', { role: 'member', uses: 'single', expiresDays: 7 });
  assert.equal(r.status, 403);
  assert.match(r.body.error, /administradores/);
  assert.equal((await member.get('/api/invites')).body.canInvite, false);
  assert.equal((await owner.post('/api/invites', { role: 'member', uses: 'single', expiresDays: 7 })).status, 200);
  await owner.req('PATCH', '/api/admin/settings', { policies: { invites: { who: 'members' } } });
  assert.equal((await member.post('/api/invites', { role: 'member', uses: 'single', expiresDays: 7 })).status, 200);
});

test('profile: names, pronouns, phone, time zone; validation and the name policy', async () => {
  const r = await sm.ok('profile', { name: '  Mario   Pérez Gómez ', displayName: 'Mario', title: 'Ventas', pronouns: 'él', phone: '+57 300 123 4567', tz: 'America/Bogota' });
  assert.equal(r.me.name, 'Mario Pérez Gómez');
  assert.equal(r.me.displayName, 'Mario');
  assert.equal(r.me.phone, '+57 300 123 4567');
  assert.ok((await sm.emitAck('profile', { name: '' })).error);
  assert.match((await sm.emitAck('profile', { displayName: 'here' })).error, /reservado/);
  assert.match((await sm.emitAck('profile', { displayName: 'Mario @admin' })).error, /@/);
  assert.match((await sm.emitAck('profile', { phone: 'llámame' })).error, /teléfono/);
  assert.match((await sm.emitAck('profile', { tz: 'Marte/Olympus' })).error, /Zona horaria/);
  const upd = await so.waitFor('user:updated', (u) => u.id === ids.member && u.displayName === 'Mario');
  assert.equal(upd.email, 'mario@b.co');
  await owner.req('PATCH', '/api/admin/settings', { policies: { names: { editFull: false } } });
  assert.match((await sm.emitAck('profile', { name: 'Otro Nombre' })).error, /administradores/);
  assert.ok((await sm.ok('profile', { title: 'Ventas y alianzas', name: 'Mario Pérez Gómez' })).ok, 'unchanged name is fine');
  const byAdmin = await owner.post(`/api/admin/members/${ids.member}/profile`, { name: 'Mario P. Gómez' });
  assert.equal(byAdmin.status, 200);
  assert.equal(byAdmin.body.user.name, 'Mario P. Gómez');
  assert.equal((await member.post(`/api/admin/members/${ids.outsider}/profile`, { name: 'x' })).status, 403);
  await owner.req('PATCH', '/api/admin/settings', { policies: { names: { editFull: true } } });
});

test('custom profile fields: admin defines, members fill, hidden and locked fields', async () => {
  const f1 = (await owner.post('/api/admin/profile-fields', { label: 'Área', type: 'options', options: ['Ventas', 'Soporte'] })).body.field;
  const f2 = (await owner.post('/api/admin/profile-fields', { label: 'Cumpleaños', type: 'date', hidden: true })).body.field;
  const f3 = (await owner.post('/api/admin/profile-fields', { label: 'Código interno', type: 'text', editableByMember: false })).body.field;
  const f4 = (await owner.post('/api/admin/profile-fields', { label: 'LinkedIn', type: 'link' })).body.field;
  assert.equal((await member.post('/api/admin/profile-fields', { label: 'x', type: 'text' })).status, 403);
  assert.equal((await owner.req('PATCH', `/api/admin/profile-fields/${f1.id}`, { type: 'text' })).status, 400, 'type is locked');
  await sm.ok('profile', { fields: { [f1.id]: f1.options[0].id, [f2.id]: '1990-05-17', [f4.id]: { url: 'https://linkedin.com/in/mario', label: 'Mi perfil' } } });
  assert.match((await sm.emitAck('profile', { fields: { [f3.id]: 'X-1' } })).error, /administradores/);
  assert.match((await sm.emitAck('profile', { fields: { [f4.id]: 'javascript:alert(1)' } })).error, /enlace/);
  assert.match((await sm.emitAck('profile', { fields: { [f2.id]: '1990-02-31x' } })).error, /fecha/);
  const own = (await member.get(`/api/users/${ids.member}/profile`)).body;
  assert.ok(own.fields.some((f) => f.id === f2.id && f.value === '1990-05-17'), 'own hidden field visible');
  const byColleague = (await outsider.get(`/api/users/${ids.member}/profile`)).body;
  assert.ok(!byColleague.fields.some((f) => f.id === f2.id), 'hidden field not shown to colleagues');
  assert.equal(byColleague.fields.find((f) => f.id === f1.id).display, 'Ventas');
  assert.equal(byColleague.fields.find((f) => f.id === f4.id).value.url, 'https://linkedin.com/in/mario');
  const byAdmin = (await owner.get(`/api/users/${ids.member}/profile`)).body;
  assert.ok(byAdmin.fields.some((f) => f.id === f2.id), 'admins see hidden fields');
  await owner.req('DELETE', `/api/admin/profile-fields/${f3.id}`);
  assert.ok(!(await owner.get('/api/profile-fields')).body.fields.some((f) => f.id === f3.id));
});

test('full profile: guests only reach people who share a channel, never phone/e-mail/groups', async () => {
  const r = await guest.get(`/api/users/${ids.member}/profile`);
  assert.equal(r.status, 200);
  assert.equal(r.body.user.email, '');
  assert.equal(r.body.phone, '');
  assert.deepEqual(r.body.groups, []);
  assert.equal(r.body.lastActiveAt, null);
  assert.equal((await guest.get(`/api/users/${ids.outsider}/profile`)).status, 404, 'no shared channel -> not visible');
  const colleague = (await outsider.get(`/api/users/${ids.member}/profile`)).body;
  assert.equal(colleague.user.email, 'mario@b.co');
  assert.equal(colleague.phone, '+57 300 123 4567');
  assert.equal(colleague.canDM, true);
  assert.equal((await new Client(srv.base).get(`/api/users/${ids.member}/profile`)).status, 401);
});

test('profile photo: upload (images only), live update, remove', async () => {
  const fd = new FormData();
  fd.append('photo', new Blob([png()], { type: 'image/png' }), 'yo.png');
  const r = await member.req('POST', '/api/profile/photo', fd);
  assert.equal(r.status, 200, r.text);
  assert.match(r.body.avatarUrl, /^\/files\/fil_/);
  const u = await so.waitFor('user:updated', (x) => x.id === ids.member && x.avatarUrl === r.body.avatarUrl);
  assert.ok(u);
  assert.equal((await guest.get(r.body.avatarUrl)).status, 200, 'guest sharing a channel sees the photo');
  assert.equal((await outsider.get(r.body.avatarUrl)).status, 200);
  const bad = new FormData();
  bad.append('photo', new Blob([Buffer.from('MZ fake exe')], { type: 'image/png' }), 'x.png');
  assert.equal((await member.req('POST', '/api/profile/photo', bad)).status, 400);
  const tiny = new FormData();
  tiny.append('photo', new Blob([png(8, 8)], { type: 'image/png' }), 't.png');
  assert.equal((await member.req('POST', '/api/profile/photo', tiny)).status, 400);
  const del = await member.req('DELETE', '/api/profile/photo');
  assert.equal(del.body.me.avatarUrl, null);
  assert.equal((await member.get(r.body.avatarUrl)).status, 404, 'old photo removed');
});

test('password change keeps this device and signs out the others', async () => {
  const other = new Client(srv.base);
  await other.post('/api/login', { email: 'olga@b.co', password: 'clave-segura-2' });
  assert.equal((await outsider.post('/api/password', { current: 'mala', next: 'nueva-clave-123' })).status, 400);
  assert.equal((await outsider.post('/api/password', { current: 'clave-segura-2', next: 'nueva-clave-123' })).status, 200);
  assert.ok((await outsider.get('/api/state')).body.me);
  assert.equal((await other.get('/api/state')).body.me, null);
});
