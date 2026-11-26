// Regression tests for the Claude review of the admin feature (accounts, members, exports, audit…).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, Client, connect, setupWorkspace, invitePerson, me } = require('../core/helpers');

let srv; const sockets = [];
let owner; let so;
const ch = {}; const ids = {};
const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const tokenOf = (url) => new URL(url).searchParams.get('invite');
const accept = (url, { name, email, password = 'clave-segura-9' }) => new Client(srv.base).post(`/api/invites/${tokenOf(url)}/accept`, { name, email, password });

test.before(async () => {
  srv = await startServer({ label: 'admin-review-claude' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ids.owner = so.bootstrap.me.id;
  ch.secreto = (await so.ok('channel:create', { name: 'secreto', isPrivate: true })).id;
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('invite links die with their creator\'s rights (demoted admin, member turned guest, deactivated, removed from channel)', async () => {
  const { access } = srv.ctx;
  // 1) an admin makes an unlimited "admin" link, then is demoted to member
  const ada = await invitePerson(owner, { role: 'admin', name: 'Ada Admin', email: 'ada@b.co' });
  ids.ada = (await me(ada)).id;
  const adminLink = await ada.post('/api/invites', { role: 'admin', uses: 'unlimited', expiresDays: 0 });
  assert.equal(adminLink.status, 200, adminLink.text);
  assert.equal((await owner.post(`/api/admin/members/${ids.ada}`, { role: 'member' })).status, 200);
  const a1 = await accept(adminLink.body.url, { name: 'Nuevo Admin', email: 'nuevo-admin@b.co' });
  const u1 = await access.getUserByEmail('nuevo-admin@b.co');
  assert.ok(!(a1.status === 200 && u1 && access.isAdmin(u1)), 'a demoted admin cannot mint admins with an old link');
  assert.equal((await new Client(srv.base).get(`/api/invites/${tokenOf(adminLink.body.url)}`)).status, 404, 'the old admin link is dead');

  // 2) a member makes an unlimited "member" link, then becomes a client (guest)
  const mario = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [ch.secreto] });
  ids.mario = (await me(mario)).id;
  const memberLink = await mario.post('/api/invites', { role: 'member', uses: 'unlimited', expiresDays: 0 });
  assert.equal(memberLink.status, 200, memberLink.text);
  assert.equal((await owner.post(`/api/admin/members/${ids.mario}`, { role: 'guest', keepChannelIds: [ch.secreto] })).status, 200);
  const a2 = await accept(memberLink.body.url, { name: 'Alter Ego', email: 'alter@b.co' });
  const u2 = await access.getUserByEmail('alter@b.co');
  assert.ok(!(a2.status === 200 && u2 && !access.isGuest(u2)), 'a client cannot become a full member through its old link');

  // 3) a member makes a link and is deactivated (fired)
  const olga = await invitePerson(owner, { name: 'Olga', email: 'olga@b.co' });
  ids.olga = (await me(olga)).id;
  const olgaLink = await olga.post('/api/invites', { role: 'member', uses: 'unlimited', expiresDays: 0 });
  assert.equal(olgaLink.status, 200);
  assert.equal((await owner.post(`/api/admin/members/${ids.olga}`, { deactivated: true })).status, 200);
  const a3 = await accept(olgaLink.body.url, { name: 'Olga 2', email: 'olga2@b.co' });
  assert.notEqual(a3.status, 200, 'a deactivated person\'s links stop working');
  assert.ok(!(await access.getUserByEmail('olga2@b.co')));

  // 4) a member makes a link into a private channel, then is removed from that channel
  const pia = await invitePerson(owner, { name: 'Pía', email: 'pia@b.co', channelIds: [ch.secreto] });
  ids.pia = (await me(pia)).id;
  const piaLink = await pia.post('/api/invites', { role: 'member', channelIds: [ch.secreto], uses: 'unlimited', expiresDays: 0 });
  assert.equal(piaLink.status, 200);
  await srv.ctx.conversations.removeMember(ch.secreto, ids.pia, { actorId: ids.owner, silent: true });
  const a4 = await accept(piaLink.body.url, { name: 'Pía 2', email: 'pia2@b.co' });
  const u4 = await access.getUserByEmail('pia2@b.co');
  assert.ok(!(u4 && (await access.isMember(u4, ch.secreto))), 'the link no longer opens a private channel its creator left');
  if (a4.status === 200) assert.ok(u4);
});

test('workspace policies (who creates channels, delete window) also bind personal API tokens', async () => {
  const { db } = srv.ctx;
  const rita = await invitePerson(owner, { name: 'Rita', email: 'rita@b.co' });
  const sr = await sock(rita);
  const pub = so.bootstrap.channels.find((c) => c.name === 'general').id;
  const msg = (await sr.ok('message:send', { channelId: pub, text: 'para borrar' }));
  const msgId = (msg.message || msg).id;
  assert.ok(msgId);
  const r = await owner.req('PATCH', '/api/admin/settings', { policies: { channels: { createPublic: 'admins', createPrivate: 'admins' }, messages: { deleteWindow: 'never' } } });
  assert.equal(r.status, 200, r.text);
  // the socket protocol refuses both
  assert.ok((await sr.emitAck('channel:create', { name: 'por-socket', isPrivate: false })).error);
  assert.ok((await sr.emitAck('message:delete', { id: msgId })).error);
  // …and so must the Web API with the same person's token
  const tok = (await rita.post('/api/integrations/tokens', { name: 'script', scopes: ['chat:write', 'channels:manage', 'groups:write'] })).body.secret;
  assert.match(tok, /^xoxp-/);
  const call = async (method, params) => (await fetch(`${srv.base}/api/slack/${method}`, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify(params) })).json();
  const c1 = await call('conversations.create', { name: 'por-api' });
  assert.equal(c1.ok, false, 'members cannot create public channels through the API when only admins may');
  const c2 = await call('conversations.create', { name: 'por-api-privado', is_private: true });
  assert.equal(c2.ok, false, 'nor private ones');
  assert.ok(!(await db.get("SELECT 1 AS x FROM channels WHERE name IN ('por-api', 'por-api-privado')")));
  const d = await call('chat.delete', { channel: pub, ts: msgId });
  assert.equal(d.ok, false, 'the delete window applies to the API too');
  assert.equal((await db.get('SELECT deleted FROM messages WHERE id = ?', [msgId])).deleted, 0);
  await owner.req('PATCH', '/api/admin/settings', { policies: { channels: { createPublic: 'members', createPrivate: 'members' }, messages: { deleteWindow: 'any' } } });
});

test('audit log: admins outside a private channel cannot learn its name (target search oracle, deleted channels)', async () => {
  const ana = await invitePerson(owner, { role: 'admin', name: 'Ana Admin', email: 'ana-admin@b.co' });
  const top = (await so.ok('channel:create', { name: 'fusion-confidencial', isPrivate: true })).id;
  const gone = (await so.ok('channel:create', { name: 'despidos-2027', isPrivate: true })).id;
  await so.ok('channel:delete', { channelId: gone, confirm: true });
  const hits = (await ana.get('/api/admin/audit?target=fusion-confidencial&limit=200')).body.events;
  assert.equal(hits.length, 0, 'searching by the hidden name finds nothing');
  const all = (await ana.get('/api/admin/audit?limit=200')).text;
  assert.ok(!all.includes('despidos-2027'), 'a deleted private channel keeps its name hidden');
  assert.ok(!(await ana.get('/api/admin/audit.csv?target=fusion')).text.includes(top), 'CSV search too');
  // the owner still finds it
  assert.ok((await owner.get('/api/admin/audit?target=fusion-confidencial')).body.events.length >= 1);
  assert.ok((await owner.get('/api/admin/audit?limit=200')).text.includes('despidos-2027'));
});

test('"members can add guests" off: members cannot bring clients in through the generic invite link either', async () => {
  const { access } = srv.ctx;
  const leo = await invitePerson(owner, { name: 'Leo', email: 'leo@b.co', channelIds: [ch.secreto] });
  const sl = await sock(leo);
  const early = await leo.post('/api/invites', { role: 'guest', channelIds: [ch.secreto], company: 'ACME', uses: 'unlimited', expiresDays: 0 });
  assert.equal(early.status, 200, early.text);
  assert.ok((await so.ok('guests:settings:update', { membersCanAddGuests: false })).settings.membersCanAddGuests === false);
  // the guests feature already refuses a member here…
  assert.ok((await sl.emitAck('guests:channels:add', { userId: ids.owner, channelIds: [ch.secreto] })).error);
  // …and so must /api/invites (new links) and links made before the change
  const r = await leo.post('/api/invites', { role: 'guest', channelIds: [ch.secreto], company: 'ACME', uses: 'single', expiresDays: 7 });
  if (r.status === 200) {
    await accept(r.body.url, { name: 'Cliente Nuevo', email: 'cliente-nuevo@acme.com' });
    const u = await access.getUserByEmail('cliente-nuevo@acme.com');
    assert.ok(!(u && (await access.isMember(u, ch.secreto))), 'no client lands in the channel through a new member link');
  }
  await accept(early.body.url, { name: 'Cliente Viejo', email: 'cliente-viejo@acme.com' });
  const old = await access.getUserByEmail('cliente-viejo@acme.com');
  assert.ok(!(old && (await access.isMember(old, ch.secreto))), 'nor through a link made before the change');
  await so.ok('guests:settings:update', { membersCanAddGuests: true });
});

test('the invite links list never shows an admin the names of private channels they are not in', async () => {
  const ivo = await invitePerson(owner, { role: 'admin', name: 'Ivo Admin', email: 'ivo@b.co' });
  const hush = (await so.ok('channel:create', { name: 'adquisicion-hush', isPrivate: true })).id;
  const link = await owner.post('/api/invites', { role: 'member', channelIds: [hush], uses: 'unlimited', expiresDays: 0 });
  assert.equal(link.status, 200);
  const r = await ivo.get('/api/invites');
  assert.equal(r.status, 200);
  assert.ok(r.body.invites.some((i) => i.id === link.body.id), 'the admin sees the link itself');
  assert.ok(!r.text.includes('adquisicion-hush'), 'but not the private channel name');
  assert.ok((await owner.get('/api/invites')).text.includes('adquisicion-hush'), 'its creator does');
});
