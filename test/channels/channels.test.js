// Feature #03 channels: create/browse/join/leave, members, rename/topic/description, archive, convert, delete,
// posting permissions, DMs + groups of up to 100 (add people, rename, leave, close/reopen), sidebar prefs,
// custom sections and bookmarks — with guest privacy checks on every path.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');

let srv; const sockets = [];
let owner; let member; let other; let guest; let guest2;
let so; let sm; let sx; let sg; let sg2;
const ids = {};
const ch = {};

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const fail = async (s, ev, data, re) => {
  const r = await s.emitAck(ev, data);
  assert.ok(r && r.error, `${ev} should fail: ${JSON.stringify(r)}`);
  if (re) assert.match(r.error, re);
  return r;
};

test.before(async () => {
  srv = await startServer({ label: 'feat-channels' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  ch.beta = (await so.ok('channel:create', { name: 'cliente-beta', isPrivate: true })).id;
  member = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co' });
  other = await invitePerson(owner, { name: 'Olga', email: 'olga@b.co' });
  guest = await invitePerson(owner, { role: 'guest', channelIds: [ch.acme], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  guest2 = await invitePerson(owner, { role: 'guest', channelIds: [ch.beta], company: 'Beta', name: 'Bruno', email: 'bruno@beta.com' });
  for (const [k, c] of Object.entries({ owner, member, other, guest, guest2 })) ids[k] = (await me(c)).id;
  sm = await sock(member); sx = await sock(other); sg = await sock(guest); sg2 = await sock(guest2);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('bootstrap carries the sidebar and per-person channel fields', () => {
  assert.ok(so.bootstrap.sidebar);
  assert.deepEqual(so.bootstrap.sidebar.sections, []);
  assert.equal(so.bootstrap.sidebar.state.sort.dms, 'recent');
  const g = so.bootstrap.channels.find((c) => c.id === ch.general);
  assert.equal(g.starred, false); assert.equal(g.muted, false); assert.equal(g.sectionId, null); assert.deepEqual(g.bookmarks, []);
});

test('create channel: name rules, reserved names, uniqueness, step-2 people, name-check', async () => {
  const r = await sm.ok('channel:create', { name: '  Plan De Mercadeo 2026 ', isPrivate: false, description: 'Todo sobre el plan' });
  assert.equal(r.channel.name, 'plan-de-mercadeo-2026');
  assert.equal(r.channel.description, 'Todo sobre el plan');
  ch.plan = r.id;
  await fail(sm, 'channel:create', { name: 'plan-de-mercadeo-2026' }, /Ya existe un canal/);
  await fail(sm, 'channel:create', { name: 'here' }, /reservado/);
  await fail(sm, 'channel:create', { name: '!!!' }, /nombre/);
  await fail(sm, 'channel:create', { name: 'x'.repeat(81) }, /80/);
  const nc = await sm.ok('channel:name-check', { name: 'Plan de mercadeo 2026' });
  assert.equal(nc.available, false);
  const nc2 = await sm.ok('channel:name-check', { name: 'Diseño Web' });
  assert.deepEqual([nc2.available, nc2.name], [true, 'diseño-web']);
  await fail(sg, 'channel:name-check', { name: 'algo' });
  await fail(sg, 'channel:create', { name: 'de-invitado' }, /invitados/);
  // private channel + people in one step
  const p = await sm.ok('channel:create', { name: 'secreto', isPrivate: true, userIds: [ids.other] });
  ch.secreto = p.id;
  assert.deepEqual(p.channel.members.sort(), [ids.member, ids.other].sort());
  // a member cannot add a guest they cannot... (guests are visible to members, so allowed) but a stranger id fails
  await fail(sm, 'channel:create', { name: 'con-fantasma', userIds: ['usr_fantasma'] });
});

test('browse: filters, search, sort, counts — and guests only ever see their own channels', async () => {
  const all = await sx.ok('channel:browse', {});
  const names = all.channels.map((c) => c.name);
  assert.ok(names.includes('general') && names.includes('plan-de-mercadeo-2026'));
  assert.ok(names.includes('secreto'), 'private channel I belong to');
  assert.ok(!names.includes('cliente-acme') && !names.includes('cliente-beta'), 'never private channels of others');
  assert.equal(all.total, all.channels.length);
  const joined = await sx.ok('channel:browse', { membership: 'joined' });
  assert.ok(joined.channels.every((c) => c.isMember));
  const notJoined = await sx.ok('channel:browse', { membership: 'not_joined' });
  assert.ok(notJoined.channels.some((c) => c.name === 'plan-de-mercadeo-2026'));
  const priv = await sx.ok('channel:browse', { type: 'private' });
  assert.deepEqual(priv.channels.map((c) => c.name), ['secreto']);
  const q = await sx.ok('channel:browse', { q: 'mercadeo' });
  assert.deepEqual(q.channels.map((c) => c.name), ['plan-de-mercadeo-2026']);
  const qd = await sx.ok('channel:browse', { q: 'sobre el plan' });
  assert.deepEqual(qd.channels.map((c) => c.name), ['plan-de-mercadeo-2026'], 'searches descriptions too');
  const wild = await sx.ok('channel:browse', { q: '%' });
  assert.equal(wild.total, 0, 'LIKE wildcards are escaped');
  const za = await sx.ok('channel:browse', { sort: 'za' });
  assert.deepEqual(za.channels.map((c) => c.name), [...za.channels.map((c) => c.name)].sort().reverse());
  const most = await so.ok('channel:browse', { sort: 'most' });
  assert.equal(most.channels[0].name, 'general');
  const page = await so.ok('channel:browse', { limit: 1, offset: 1 });
  assert.equal(page.channels.length, 1);
  assert.ok(page.total > 1);
  const g = await sg.ok('channel:browse', {});
  assert.deepEqual(g.channels.map((c) => c.id), [ch.acme]);
  const g2 = await sg.ok('channel:browse', { q: 'general' });
  assert.equal(g2.total, 0);
  await fail(sg, 'channel:info', { channelId: ch.general });
  await fail(sx, 'channel:info', { channelId: ch.acme });
  const info = await sx.ok('channel:info', { channelId: ch.plan });
  assert.equal(info.channel.isMember, false);
});

test('join and leave; default channel cannot be left; last one out of a private channel archives it', async () => {
  const j = await sx.ok('channel:join', { channelId: ch.plan });
  assert.equal(j.channel.isMember, true);
  await sx.ok('channel:leave', { channelId: ch.plan });
  await fail(sx, 'channel:leave', { channelId: ch.general }, /Nadie puede salir/);
  await fail(sx, 'channel:join', { channelId: ch.acme });
  const solo = await sx.ok('channel:create', { name: 'solito', isPrivate: true });
  const left = await sx.ok('channel:leave', { channelId: solo.id });
  assert.equal(left.archived, true);
  const row = await srv.ctx.db.get('SELECT archived FROM channels WHERE id = ?', [solo.id]);
  assert.equal(row.archived, 1);
});

test('add / remove people: creator or admins remove; guests cannot add; removed person is told and loses private access', async () => {
  await sm.ok('channel:add', { channelId: ch.secreto, userIds: [ids.owner] });
  await fail(sg, 'channel:add', { channelId: ch.acme, userIds: [ids.other] }, /invitados/);
  await fail(sx, 'channel:remove', { channelId: ch.secreto, userId: ids.owner }, /creó el canal|administrador/);
  await fail(sm, 'channel:remove', { channelId: ch.secreto, userId: ids.member }, /Salir/);
  await fail(so, 'channel:remove', { channelId: ch.general, userId: ids.other });
  const kicked = sx.waitFor('channel:kicked', (p) => p.id === ch.secreto);
  const removed = sx.waitFor('channel:removed', (p) => p.id === ch.secreto);
  await sm.ok('channel:remove', { channelId: ch.secreto, userId: ids.other });
  await kicked; await removed;
  await fail(sx, 'history', { channelId: ch.secreto });
  await fail(sm, 'channel:remove', { channelId: ch.secreto, userId: ids.other }, /no está/);
  // add everyone to a public channel
  const r = await sm.ok('channel:add', { channelId: ch.plan, all: true });
  assert.ok(r.added.includes(ids.other) && r.added.includes(ids.owner));
  assert.ok(!r.added.includes(ids.guest), 'never adds guests with "everyone"');
  await fail(so, 'channel:add', { channelId: ch.secreto, all: true }, /públicos/);
  await fail(so, 'channel:add', { channelId: ch.plan, userIds: Array.from({ length: 501 }, (_, i) => `usr_${i}`) }, /500/);
});

test('rename, topic and description with system messages; permissions', async () => {
  await sx.ok('channel:update', { channelId: ch.plan, topic: 'Lanzamiento\nabril' });
  let v = (await sx.ok('channel:info', { channelId: ch.plan })).channel;
  assert.equal(v.topic, 'Lanzamiento abril', 'topic is one line');
  await fail(sx, 'channel:update', { channelId: ch.plan, name: 'otro-nombre' }, /renombrar/);
  const r = await sm.ok('channel:update', { channelId: ch.plan, name: 'Plan 2027' });
  assert.equal(r.channel.name, 'plan-2027');
  const same = await sm.ok('channel:update', { channelId: ch.plan, name: 'plan-2027' });
  assert.equal(same.unchanged, true);
  await fail(sm, 'channel:update', { channelId: ch.plan, name: 'secreto' }, /Ya existe/);
  const h = await sm.ok('history', { channelId: ch.plan });
  const sys = h.messages.filter((m) => m.system).map((m) => m.text);
  assert.ok(sys.some((t) => /renombró el canal de #plan-de-mercadeo-2026 a #plan-2027/.test(t)));
  assert.ok(sys.some((t) => /cambió el tema del canal/.test(t)));
  await fail(sg, 'channel:update', { channelId: ch.acme, topic: 'hola' }, /invitados/);
  await fail(sm, 'channel:update', { channelId: ch.general, name: 'todos' }, /renombrar|administrador/);
  v = (await sm.ok('channel:update', { channelId: ch.plan, description: '' })).channel;
  assert.equal(v.description, '');
});

test('posting permissions: admins only can set; non-admins cannot post but can reply in threads', async () => {
  await fail(sm, 'channel:update', { channelId: ch.plan, postingPolicy: 'admins' }, /administrador/);
  const top = await sm.ok('message:send', { channelId: ch.plan, text: 'antes del cambio' });
  await so.ok('channel:update', { channelId: ch.plan, postingPolicy: 'admins' });
  await fail(sm, 'message:send', { channelId: ch.plan, text: 'no debería' }, /administradores/);
  await sm.ok('message:send', { channelId: ch.plan, text: 'respuesta', parentId: top.message.id });
  await so.ok('message:send', { channelId: ch.plan, text: 'anuncio' });
  await so.ok('channel:update', { channelId: ch.plan, postingPolicy: 'all' });
  await sm.ok('message:send', { channelId: ch.plan, text: 'ya puedo' });
});

test('convert public -> private hides it from non-members (and previewers); private -> public only by admins', async () => {
  const c = await sm.ok('channel:create', { name: 'convertible', isPrivate: false });
  await sg.emitAck('history', { channelId: c.id }); // not visible to guests anyway
  await sx.ok('history', { channelId: c.id }); // previewing
  const gone = sx.waitFor('channel:removed', (p) => p.id === c.id);
  await sm.ok('channel:update', { channelId: c.id, isPrivate: true });
  await gone;
  await fail(sx, 'history', { channelId: c.id });
  await fail(sm, 'channel:update', { channelId: c.id, isPrivate: false }, /administrador/);
  await sm.ok('channel:add', { channelId: c.id, userIds: [ids.owner] });
  const back = sx.waitFor('channels', (list) => list.some((x) => x.id === c.id));
  await so.ok('channel:update', { channelId: c.id, isPrivate: false });
  await back;
  await fail(so, 'channel:update', { channelId: ch.general, isPrivate: true }, /no se puede/);
});

test('archive / unarchive: read-only while archived, hidden for non-members, cannot archive default', async () => {
  const c = await sm.ok('channel:create', { name: 'archivable', isPrivate: false });
  await fail(sx, 'channel:update', { channelId: c.id, archived: true }); // not a member
  await sx.ok('channel:join', { channelId: c.id });
  await fail(sx, 'channel:update', { channelId: c.id, archived: true }, /archivarlo/);
  await sm.ok('channel:update', { channelId: c.id, archived: true });
  await fail(sm, 'message:send', { channelId: c.id, text: 'x' });
  await fail(sm, 'channel:update', { channelId: c.id, topic: 'x' }, /archivado/);
  await fail(sm, 'bookmark:add', { channelId: c.id, url: 'https://a.co' }, /archivado/);
  const h = await sm.ok('history', { channelId: c.id });
  assert.match(h.messages.filter((m) => m.system).pop().text, /archivó el canal/);
  const arch = await sm.ok('channel:browse', { type: 'archived' });
  assert.ok(arch.channels.some((x) => x.id === c.id && x.archived));
  const normal = await sm.ok('channel:browse', {});
  assert.ok(!normal.channels.some((x) => x.id === c.id), 'archived channels only with the archived filter or a query');
  await sm.ok('channel:update', { channelId: c.id, archived: false });
  await sm.ok('message:send', { channelId: c.id, text: 'de vuelta' });
  await fail(so, 'channel:update', { channelId: ch.general, archived: true }, /no se puede archivar/);
});

test('delete: admins only, confirmation required, everything is gone and everyone is told', async () => {
  const c = await sm.ok('channel:create', { name: 'borrable', isPrivate: false, userIds: [ids.other] });
  const m = await sm.ok('message:send', { channelId: c.id, text: 'palabraunica borrable' });
  await sm.ok('bookmark:add', { channelId: c.id, url: 'https://ejemplo.com' });
  await fail(sm, 'channel:delete', { channelId: c.id, confirm: true }, /administradores/);
  await fail(so, 'channel:delete', { channelId: c.id }, /Confirma/);
  await fail(so, 'channel:delete', { channelId: ch.general, confirm: true }, /no se puede/);
  const told = sx.waitFor('channel:removed', (p) => p.id === c.id && p.deleted);
  await so.ok('channel:delete', { channelId: c.id, confirm: true });
  await told;
  const { db } = srv.ctx;
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM messages WHERE channel_id = ?', [c.id])).n, 0);
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM channel_bookmarks WHERE channel_id = ?', [c.id])).n, 0);
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM messages WHERE id = ?', [m.message.id])).n, 0);
  const s = await so.ok('search', { q: 'palabraunica' });
  assert.equal(s.results.length, 0);
  // name is free again
  const again = await sm.ok('channel:create', { name: 'borrable' });
  assert.ok(again.id);
});

test('groups: 3..100 people, add people later (max 100), optional name, leave; outsiders see nothing', async () => {
  const g = await sm.ok('dm:open', { userIds: [ids.other, ids.owner] });
  assert.equal(g.channel.type, 'group');
  ch.group = g.id;
  const renamed = await sx.ok('channel:update', { channelId: g.id, name: 'Equipo núcleo' });
  assert.equal(renamed.channel.name, 'Equipo núcleo');
  await fail(sg, 'channel:update', { channelId: g.id, name: 'hack' });
  // a guest only joins a group when they share a channel with every member (review finding #2)
  await fail(so, 'channel:add', { channelId: g.id, userIds: [ids.guest] });
  const shared = (await so.ok('channel:create', { name: 'proyecto-acme', isPrivate: true })).id;
  await so.ok('channel:add', { channelId: shared, userIds: [ids.member, ids.other, ids.guest] });
  const added = await so.ok('channel:add', { channelId: g.id, userIds: [ids.guest] });
  assert.deepEqual(added.added, [ids.guest]);
  const gv = (await sg.ok('channel:info', { channelId: g.id })).channel;
  assert.equal(gv.memberCount, 4);
  // a guest can't add people they cannot see
  await fail(sg, 'channel:add', { channelId: g.id, userIds: [ids.guest2] });
  // same people -> same conversation (key follows members)
  const same = await sm.ok('dm:open', { userIds: [ids.other, ids.owner, ids.guest] });
  assert.equal(same.id, g.id);
  // leave
  await sx.ok('channel:leave', { channelId: g.id });
  await fail(sx, 'history', { channelId: g.id });
  const h = await sm.ok('history', { channelId: g.id });
  assert.ok(h.messages.some((m) => m.system && /salió de la conversación/.test(m.text)));
  assert.ok(h.messages.some((m) => m.system && /agregó a Carla/.test(m.text)));
  // a 1:1 can't get people added (Slack: start a new conversation)
  const dm = await sm.ok('dm:open', { userIds: [ids.other] });
  await fail(sm, 'channel:add', { channelId: dm.id, userIds: [ids.owner] }, /conversación nueva/);
  await fail(sm, 'channel:leave', { channelId: dm.id }, /cerrar/);
  // guest2 can't see the group at all
  await fail(sg2, 'channel:info', { channelId: g.id });
  await fail(sg2, 'dm:open', { userIds: [ids.member] });
});

test('group cap: adding past 100 people is rejected', async () => {
  const { db, util, auth } = srv.ctx;
  const pw = auth.hashPw('clave-segura-9');
  const extra = [];
  await db.tx(async () => {
    for (let i = 0; i < 99; i++) {
      const id = util.newId('usr');
      await db.run("INSERT INTO users (id, email, name, role, pw_hash, created_at) VALUES (?, ?, ?, 'member', ?, ?)", [id, `g${i}@bizmerk.co`, `Gente ${i}`, pw, Date.now()]);
      extra.push(id);
    }
  });
  const g = await so.ok('dm:open', { userIds: extra.slice(0, 50) });
  assert.equal(g.channel.memberCount, 51);
  const ok = await so.ok('channel:add', { channelId: g.id, userIds: extra.slice(50, 99) });
  assert.equal(ok.added.length, 49);
  await fail(so, 'channel:add', { channelId: g.id, userIds: [ids.member] }, /100/);
  const info = await so.ok('channel:info', { channelId: g.id });
  assert.equal(info.channel.memberCount, 100);
});

test('group cap holds under concurrent adds (checked inside the transaction)', async () => {
  const { db, util, auth, conversations } = srv.ctx;
  const pw = auth.hashPw('clave-segura-9');
  const users = [];
  await db.tx(async () => {
    for (let i = 0; i < 139; i++) {
      const id = util.newId('usr');
      await db.run("INSERT INTO users (id, email, name, role, pw_hash, created_at) VALUES (?, ?, ?, 'member', ?, ?)", [id, `cc${i}@bizmerk.co`, `Concurrente ${i}`, pw, Date.now()]);
      users.push(id);
    }
  });
  const g = await so.ok('dm:open', { userIds: users.slice(0, 59) }); // 60 people incl. the owner
  const room = 100 - g.channel.memberCount; // 40
  // two batches of 40 at the same time: each fits alone, together they would make 140
  const both = await Promise.allSettled([
    conversations.addMembers(g.id, users.slice(59, 59 + room), { actorId: ids.owner }),
    conversations.addMembers(g.id, users.slice(59 + room, 59 + room * 2), { actorId: ids.owner }),
  ]);
  assert.equal(both.filter((x) => x.status === 'fulfilled').length, 1, 'exactly one batch fits');
  assert.match(both.find((x) => x.status === 'rejected').reason.message, /100/);
  assert.equal((await so.ok('channel:info', { channelId: g.id })).channel.memberCount, 100, 'never above 100');
});

test('close DM: hidden for me only, reopens on a new message or when I open it again', async () => {
  const dm = await sm.ok('dm:open', { userIds: [ids.other] });
  await sm.ok('dm:close', { channelId: dm.id });
  let v = (await sm.ok('channel:info', { channelId: dm.id })).channel;
  assert.equal(v.closed, true);
  assert.equal((await sx.ok('channel:info', { channelId: dm.id })).channel.closed, false);
  const reopened = sm.waitFor('channel:updated', (c) => c.id === dm.id && c.closed === false);
  await sx.ok('message:send', { channelId: dm.id, text: '¿sigues ahí?' });
  await reopened;
  await sm.ok('dm:close', { channelId: dm.id });
  v = (await sm.ok('dm:open', { userIds: [ids.other] })).channel;
  assert.equal(v.closed, false);
  await fail(sm, 'dm:close', { channelId: ch.general }, /directos/);
  await fail(sg, 'dm:close', { channelId: dm.id });
});

test('star, mute, sections (create/rename/collapse/sort/reorder/delete) — per person, synced to all devices', async () => {
  const sm2 = await sock(member); // second device
  const star = sm2.waitFor('channel:updated', (c) => c.id === ch.general && c.starred);
  await sm.ok('channel:prefs', { channelId: ch.general, starred: true, muted: true });
  await star;
  const mine = (await sm.ok('channel:info', { channelId: ch.general })).channel;
  assert.deepEqual([mine.starred, mine.muted], [true, true]);
  const theirs = (await sx.ok('channel:info', { channelId: ch.general })).channel;
  assert.deepEqual([theirs.starred, theirs.muted], [false, false], 'prefs are per person');
  await fail(sm, 'channel:prefs', { channelId: ch.acme, starred: true });
  await fail(sx, 'channel:prefs', { channelId: ch.plan2 || 'cnv_nope', muted: true });

  const pushed = sm2.waitFor('sidebar', (s) => s.sections.some((x) => x.name === 'Clientes'));
  const sec = await sm.ok('section:create', { name: 'Clientes', emoji: '🤝', channelId: ch.general });
  await pushed;
  let v = (await sm.ok('channel:info', { channelId: ch.general })).channel;
  assert.deepEqual([v.sectionId, v.starred], [sec.section.id, false], 'moving to a section unstars');
  const sec2 = await sm.ok('section:create', { name: 'Proyectos' });
  await sm.ok('section:update', { id: sec.section.id, name: 'Clientes VIP', collapsed: true, sort: 'recent' });
  await sm.ok('section:update', { id: 'channels', collapsed: true, sort: 'recent' });
  await fail(sm, 'section:update', { id: 'channels', name: 'x' }, /predeterminadas/);
  const ro = await sm.ok('section:reorder', { ids: [sec2.section.id, sec.section.id] });
  assert.deepEqual(ro.sidebar.sections.map((s) => s.name), ['Proyectos', 'Clientes VIP']);
  assert.equal(ro.sidebar.sections[1].collapsed, true);
  assert.equal(ro.sidebar.state.collapsed.channels, true);
  assert.equal(ro.sidebar.state.sort.channels, 'recent');
  // someone else can't touch my sections or move into them
  await fail(sx, 'section:update', { id: sec.section.id, name: 'hack' });
  await fail(sx, 'section:delete', { id: sec.section.id });
  await fail(sx, 'channel:prefs', { channelId: ch.general, sectionId: sec.section.id });
  await fail(sm, 'section:create', { name: '   ' });
  // move to starred and back to default
  v = (await sm.ok('channel:prefs', { channelId: ch.general, sectionId: 'starred' })).channel;
  assert.equal(v.starred, true);
  v = (await sm.ok('channel:prefs', { channelId: ch.general, sectionId: sec2.section.id })).channel;
  assert.equal(v.sectionId, sec2.section.id);
  await sm.ok('section:delete', { id: sec2.section.id });
  v = (await sm.ok('channel:info', { channelId: ch.general })).channel;
  assert.equal(v.sectionId, null, 'deleting a section sends its conversations home');
  const fresh = await sock(member);
  assert.deepEqual(fresh.bootstrap.sidebar.sections.map((s) => s.name), ['Clientes VIP']);
});

test('bookmarks: http(s)/mailto only, shared with the conversation, members only, guests only in their channels', async () => {
  await fail(sm, 'bookmark:add', { channelId: ch.plan, url: 'javascript:alert(1)' }, /enlace válido/);
  await fail(sm, 'bookmark:add', { channelId: ch.plan, url: 'data:text/html,hi' }, /enlace válido/);
  await fail(sm, 'bookmark:add', { channelId: ch.plan, url: 'nada' }, /enlace válido/);
  const seen = sx.waitFor('channel:updated', (c) => c.id === ch.plan && c.bookmarks.length === 1);
  const b = await sm.ok('bookmark:add', { channelId: ch.plan, url: 'www.bizmerk.com/docs', title: '' });
  assert.equal(b.bookmark.url, 'https://www.bizmerk.com/docs');
  assert.equal(b.bookmark.title, 'bizmerk.com');
  await seen;
  const e = await sx.ok('bookmark:edit', { id: b.bookmark.id, title: 'Documentación <b>' });
  assert.equal(e.bookmark.title, 'Documentación <b>', 'stored as text; the client escapes it');
  const b2 = await sm.ok('bookmark:add', { channelId: ch.plan, url: 'mailto:hola@bizmerk.com', title: 'Correo' });
  await sm.ok('bookmark:reorder', { channelId: ch.plan, ids: [b2.bookmark.id, b.bookmark.id] });
  const v = (await sm.ok('channel:info', { channelId: ch.plan })).channel;
  assert.deepEqual(v.bookmarks.map((x) => x.title), ['Correo', 'Documentación <b>']);
  // guests: their channel yes, others no — and they never see bookmarks of other channels
  await sg.ok('bookmark:add', { channelId: ch.acme, url: 'https://acme.com', title: 'ACME' });
  await fail(sg, 'bookmark:add', { channelId: ch.plan, url: 'https://x.com' });
  await fail(sg, 'bookmark:remove', { id: b.bookmark.id });
  await fail(sg2, 'bookmark:edit', { id: b.bookmark.id, title: 'x' });
  const gs = await sock(guest);
  assert.ok(gs.bootstrap.channels.every((c) => c.bookmarks.every((x) => x.channelId === c.id)));
  assert.ok(!gs.bootstrap.channels.some((c) => c.id === ch.plan));
  await sm.ok('bookmark:remove', { id: b2.bookmark.id });
  const after = (await sm.ok('channel:info', { channelId: ch.plan })).channel;
  assert.equal(after.bookmarks.length, 1);
});

test('guests get no socket events about channels they are not in', async () => {
  await sleep(300);
  const leaked = sg2.events.filter((e) => ['channel:updated', 'message:new', 'channel:removed', 'typing'].includes(e.ev))
    .filter((e) => (e.payload.id || e.payload.channelId) !== ch.beta);
  assert.deepEqual(leaked.map((e) => e.ev), []);
  const known = new Set([ch.acme, ch.group]);
  const g1 = sg.events.filter((e) => ['channel:updated', 'message:new'].includes(e.ev)).map((e) => e.payload.id || e.payload.channelId);
  assert.ok(g1.every((id) => known.has(id) || sg.events.some((x) => x.ev === 'channels')), `guest events: ${g1.join(',')}`);
  for (const e of sg.events.filter((x) => x.ev === 'channels')) {
    for (const c of e.payload) assert.ok(c.members.includes(ids.guest), 'guest channel lists only contain their conversations');
  }
});
