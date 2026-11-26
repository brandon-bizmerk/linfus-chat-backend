// THE guest privacy suite. A client (guest) must never learn anything about conversations it does not belong to:
// no history, threads, search hits, unread counts, files, DMs, people, presence, typing, canvases, lists, huddles,
// AI answers or socket events. Besides explicit checks, this suite
//   · instruments the Socket.IO adapter and verifies that EVERY broadcast only reaches sockets whose user may see the
//     conversations referenced in the payload (and that guests never receive people they cannot see or secret text);
//   · records every event a guest's socket receives and scans it for secrets;
//   · fuzzes EVERY registered socket event and every GET route with ids of forbidden conversations/objects.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep, Client } = require('../core/helpers');
const { inviteGuest } = require('./helpers');

const SECRETS = [
  'SECRETO-FIN-7788', 'SECRETO-HILO', 'SECRETO-EDIT', 'SECRETO-GENERAL', 'SECRETO-TEMA', 'SECRETO-DM', 'SECRETO-GRUPO',
  'SECRETO-GLOBEX', 'SECRETO-CANVAS', 'SECRETO-LISTA', 'SECRETO-ESTADO', 'SECRETO-CARGO', 'SECRETO-MENCION',
  'finanzas-secretas', 'anuncios-internos', 'otro-secreto', 'cliente-globex', 'presupuesto-secreto',
  'Olga Oculta', 'olga.oculta@', 'Bruno Beta', 'bruno@beta', 'Globex',
];
// What the second client (Globex) must never see: the first client and the team's private things.
const SECRETS_B = [
  ...SECRETS.filter((x) => !['SECRETO-GLOBEX', 'cliente-globex', 'Bruno Beta', 'bruno@beta', 'Globex'].includes(x)),
  'Carla Cliente', 'carla@acme', 'proyecto-acme', 'acme-publico',
];
// Search-like acks echo the query back ("query", "terms"): that is the guest's own input, not a leak.
const scrub = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter(([k]) => !['query', 'terms', 'q'].includes(k))) : v);
const findSecret = (v, list = SECRETS) => { const s = typeof v === 'string' ? v : JSON.stringify(scrub(v) ?? null); return list.find((x) => s.includes(x)) || null; };

let srv; const sockets = [];
let owner; let member; let outsider; let guestA; let guestB;
let so; let sm; let sa; let sb;
const ids = {}; const ch = {}; const obj = {};
const violations = [];
// Broadcast audits are async (access.* reads the database): the recipients are captured synchronously at broadcast
// time, the checks run right after; every assertion on `violations` first waits for the pending audits.
const pendingAudits = new Set();
const settleAudits = async () => { while (pendingAudits.size) await Promise.all([...pendingAudits]); };

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const quietAck = (s, ev, data, ms = 1500) => new Promise((resolve) => {
  const t = setTimeout(() => resolve({ timeout: true }), ms);
  s.emit(ev, data, (r) => { clearTimeout(t); resolve(r); });
});

// ---------- server-side instrumentation of every broadcast ----------
function instrument() {
  const { access } = srv.ctx;
  const nsp = srv.io.of('/');
  const adapter = nsp.adapter;
  const orig = adapter.broadcast.bind(adapter);
  adapter.broadcast = (packet, opts) => {
    try {
      const userIds = recipients(opts).map((s) => s.data.userId);
      const pr = audit(packet, userIds).catch((e) => { violations.push({ kind: 'instrument-error', error: String(e && e.stack) }); });
      pendingAudits.add(pr);
      void pr.finally(() => pendingAudits.delete(pr));
    } catch (e) { violations.push({ kind: 'instrument-error', error: String(e && e.stack) }); }
    return orig(packet, opts);
  };
  function recipients(opts) {
    const sids = new Set();
    if (opts.rooms && opts.rooms.size) { for (const r of opts.rooms) for (const sid of adapter.rooms.get(r) || []) sids.add(sid); } else for (const sid of adapter.sids.keys()) sids.add(sid);
    if (opts.except) for (const r of opts.except) for (const sid of adapter.rooms.get(r) || []) sids.delete(sid);
    return [...sids].map((sid) => nsp.sockets.get(sid)).filter(Boolean);
  }
  async function audit(packet, userIds) {
    const [ev, payload] = packet.data || [];
    const json = JSON.stringify(payload ?? null);
    const cnvIds = [...new Set(json.match(/cnv_[a-z0-9]+/g) || [])];
    const usrIds = [...new Set(json.match(/usr_[a-z0-9]+/g) || [])];
    for (const userId of userIds) {
      const u = await access.getUser(userId);
      if (!u) continue;
      if (ev !== 'channel:removed') {
        for (const c of cnvIds) {
          const row = await access.getChannel(c);
          if (row && !(await access.canSeeChannel(u, row))) violations.push({ kind: 'channel', ev, to: u.email, channel: row.name || row.type, payload: json.slice(0, 300) });
        }
      }
      if (access.isGuest(u)) {
        const secret = findSecret(json, u.email === 'bruno@beta.com' ? SECRETS_B : SECRETS);
        if (secret) violations.push({ kind: 'secret', ev, to: u.email, secret, payload: json.slice(0, 300) });
        const vis = new Set(await access.visibleUserIds(u));
        for (const x of usrIds) if (!vis.has(x)) violations.push({ kind: 'user', ev, to: u.email, user: (await access.getUser(x))?.email, payload: json.slice(0, 300) });
      }
    }
  }
}

test.before(async () => {
  srv = await startServer({ label: 'guest-privacy' });
  instrument();
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ids.owner = so.bootstrap.me.id;
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.fin = (await so.ok('channel:create', { name: 'finanzas-secretas', isPrivate: true })).id;
  ch.anuncios = (await so.ok('channel:create', { name: 'anuncios-internos', isPrivate: false })).id;
  ch.acme = (await so.ok('channel:create', { name: 'proyecto-acme', isPrivate: true })).id;
  ch.acmePub = (await so.ok('channel:create', { name: 'acme-publico', isPrivate: false })).id;
  ch.globex = (await so.ok('channel:create', { name: 'cliente-globex', isPrivate: true })).id;
  member = await invitePerson(owner, { name: 'Mario Miembro', email: 'mario@bizmerk.co', channelIds: [ch.fin, ch.acme, ch.acmePub] });
  outsider = await invitePerson(owner, { name: 'Olga Oculta', email: 'olga.oculta@bizmerk.co' });
  guestA = await inviteGuest(owner, { channelIds: [ch.acme, ch.acmePub], company: 'ACME', name: 'Carla Cliente', email: 'carla@acme.com' });
  guestB = await inviteGuest(owner, { channelIds: [ch.globex], company: 'Globex', name: 'Bruno Beta', email: 'bruno@beta.com' });
  ids.member = (await me(member)).id; ids.outsider = (await me(outsider)).id; ids.guestA = guestA.id; ids.guestB = guestB.id;
  sm = await sock(member);
  sa = await sock(guestA);
  sb = await sock(guestB);

  // ---------- noise: everything the team does in places the guest must not see ----------
  const m1 = (await so.ok('message:send', { channelId: ch.fin, text: 'SECRETO-FIN-7788 presupuesto Q4' })).message;
  obj.finMsg = m1.id;
  const reply = (await sm.ok('message:send', { channelId: ch.fin, text: 'SECRETO-HILO respuesta', parentId: m1.id })).message;
  obj.finReply = reply.id;
  await sm.ok('message:edit', { id: reply.id, text: 'SECRETO-EDIT respuesta editada' });
  await so.ok('reaction:toggle', { id: m1.id, emoji: '👍' });
  await so.ok('pin:toggle', { id: m1.id });
  const del = (await so.ok('message:send', { channelId: ch.fin, text: 'SECRETO-FIN-7788 borrar' })).message;
  await so.ok('message:delete', { id: del.id });
  await so.ok('message:send', { channelId: ch.fin, text: `<@${ids.guestA}> SECRETO-MENCION no deberías ver esto` });
  await so.ok('message:send', { channelId: ch.general, text: 'SECRETO-GENERAL anuncio interno' });
  await so.ok('message:send', { channelId: ch.anuncios, text: 'SECRETO-GENERAL solo equipo' });
  so.emit('typing', { channelId: ch.fin }); so.emit('typing', { channelId: ch.general });
  await so.ok('channel:update', { channelId: ch.fin, topic: 'SECRETO-TEMA' });
  await so.ok('channel:create', { name: 'otro-secreto', isPrivate: true, userIds: [ids.member] });
  const fd = new FormData();
  fd.append('channelId', ch.fin);
  fd.append('files', new Blob([Buffer.from('SECRETO-FIN-7788 contenido')], { type: 'text/plain' }), 'presupuesto-secreto.txt');
  const up = await owner.req('POST', '/api/upload', fd);
  assert.equal(up.status, 200, up.text);
  obj.finFile = up.body.files[0].id;
  obj.finFileMsg = (await so.ok('message:send', { channelId: ch.fin, text: 'archivo', files: [obj.finFile] })).message.id;
  const sx = await sock(outsider);
  await quietAck(sx, 'status', { status: { emoji: ':palm_tree:', text: 'SECRETO-ESTADO' } });
  await quietAck(sx, 'profile', { title: 'SECRETO-CARGO' });
  const dm = await so.ok('dm:open', { userIds: [ids.outsider] });
  ch.dm = dm.id;
  obj.dmMsg = (await so.ok('message:send', { channelId: dm.id, text: 'SECRETO-DM hola Olga' })).message.id;
  const grp = await so.ok('dm:open', { userIds: [ids.outsider, ids.member] });
  ch.group = grp.id;
  await so.ok('message:send', { channelId: grp.id, text: 'SECRETO-GRUPO' });
  obj.globexMsg = (await sb.ok('message:send', { channelId: ch.globex, text: 'SECRETO-GLOBEX pedido' })).message.id;
  // other features, when present: canvases, lists, huddles
  const cv = await quietAck(so, 'canvas:create', { title: 'SECRETO-CANVAS' });
  obj.canvas = cv && cv.canvas && cv.canvas.id;
  const ccv = await quietAck(so, 'canvas:channel', { channelId: ch.fin, create: true });
  obj.chCanvas = ccv && ccv.canvas && ccv.canvas.id;
  const ls = await quietAck(so, 'list:create', { channelId: ch.fin, title: 'SECRETO-LISTA', name: 'SECRETO-LISTA' });
  obj.list = ls && ((ls.list && ls.list.id) || ls.id);
  const hj = await quietAck(so, 'huddle:join', { channelId: ch.fin });
  obj.huddle = hj && ((hj.huddle && hj.huddle.id) || hj.id);
  const globexOrg = (await so.ok('orgs:list')).orgs.find((o) => o.name === 'Globex');
  obj.globexOrg = globexOrg.id;
  await so.ok('orgs:update', { id: globexOrg.id, domain: 'globex.com' });
  sx.close();
  await sleep(2600); // presence batches + debounced user lists
  await quietAck(so, 'huddle:leave', {});
  await settleAudits();
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('bootstrap: only the guest\'s channels, the people in them, their org and no secrets', () => {
  const b = sa.bootstrap;
  assert.deepEqual(b.channels.map((c) => c.id).sort(), [ch.acme, ch.acmePub].sort());
  assert.deepEqual(b.users.filter((u) => !u.isBot).map((u) => u.id).sort(), [ids.owner, ids.member, ids.guestA].sort());
  assert.ok(b.users.every((u) => u.id === ids.guestA || !u.email), 'guests never see emails of others');
  assert.ok(!b.online.includes(ids.outsider) && !b.online.includes(ids.guestB));
  assert.deepEqual((b.orgs || []).map((o) => o.name), ['ACME']);
  assert.equal(findSecret(b), null, `bootstrap leaks ${findSecret(b)}`);
});

test('the guest\'s socket never received a secret, a foreign channel or an invisible person', async () => {
  const leak = sa.events.find((e) => findSecret(e.payload));
  assert.equal(leak, undefined, `guest received ${leak && leak.ev}: ${leak && JSON.stringify(leak.payload).slice(0, 300)}`);
  const allowed = new Set([ch.acme, ch.acmePub]);
  for (const e of sa.events) {
    for (const c of JSON.stringify(e.payload ?? null).match(/cnv_[a-z0-9]+/g) || []) {
      if (e.ev !== 'channel:removed') assert.ok(allowed.has(c) || (await srv.ctx.access.isMember(ids.guestA, c)), `event ${e.ev} mentions channel ${c}`);
    }
  }
  assert.ok(!sa.events.some((e) => e.ev === 'typing'), 'no typing from foreign channels');
  const pres = sa.events.filter((e) => e.ev === 'presence:batch' || e.ev === 'presence').flatMap((e) => [].concat(e.payload));
  assert.ok(!pres.some((p) => p && (p.userId === ids.outsider || p.userId === ids.guestB)), 'no presence of invisible people');
  const mentions = sa.events.filter((e) => JSON.stringify(e.payload ?? '').includes('SECRETO-MENCION'));
  assert.equal(mentions.length, 0, 'being @mentioned in a channel you are not in must not notify you');
});

test('every server broadcast so far reached only authorized sockets', async () => {
  await settleAudits();
  assert.deepEqual(violations, []);
});

test('reading: history, threads, pins, message lookup and search are scoped to the guest\'s channels', async () => {
  for (const c of [ch.fin, ch.general, ch.anuncios, ch.globex, ch.dm, ch.group]) {
    const r = await sa.emitAck('history', { channelId: c });
    assert.ok(r.error, `history ${c}`);
    const r2 = await sa.emitAck('history', { channelId: c, around: obj.finMsg });
    assert.ok(r2.error);
  }
  for (const id of [obj.finMsg, obj.finReply, obj.dmMsg, obj.globexMsg]) {
    const r = await sa.emitAck('thread', { parentId: id });
    assert.ok(r.error, 'thread');
    const g = await quietAck(sa, 'message:get', { id });
    assert.ok(g.timeout || g.error || findSecret(g) === null, 'message:get');
  }
  const pins = await quietAck(sa, 'pins:list', { channelId: ch.fin });
  assert.ok(pins.timeout || pins.error || findSecret(pins) === null);
  for (const q of ['SECRETO', 'presupuesto', 'Olga', 'Globex', 'finanzas']) {
    const r = await sa.emitAck('search', { q });
    assert.equal(findSecret(r), null, `search "${q}" leaks`);
    assert.ok(!r.results || r.results.every((m) => [ch.acme, ch.acmePub].includes(m.channelId)));
  }
  const withChannel = await sa.emitAck('search', { q: 'SECRETO', channelId: ch.fin });
  assert.ok(!withChannel.results || withChannel.results.length === 0);
  const http = await guestA.get('/api/search?q=SECRETO');
  assert.equal(findSecret(http.body), null);
});

test('unread counts and channel lists never include foreign conversations', async () => {
  await so.ok('message:send', { channelId: ch.fin, text: 'otra más' });
  await sleep(150);
  const unreads = await quietAck(sa, 'unreads:list', {});
  assert.equal(findSecret(unreads), null);
  const lists = sa.events.filter((e) => e.ev === 'channels').map((e) => e.payload);
  for (const l of lists) assert.ok(l.every((c) => [ch.acme, ch.acmePub].includes(c.id)));
  const upd = sa.events.filter((e) => e.ev === 'channel:updated').map((e) => e.payload.id);
  assert.ok(upd.every((id) => [ch.acme, ch.acmePub].includes(id)));
  const browse = await quietAck(sa, 'channel:browse', {});
  assert.equal(findSecret(browse), null, 'channel browser');
  const info = await quietAck(sa, 'channel:info', { channelId: ch.fin });
  assert.ok(info.timeout || info.error || findSecret(info) === null);
});

test('files: no download, preview, listing or upload outside the guest\'s channels', async () => {
  for (const url of [`/files/${obj.finFile}`, `/files/${obj.finFile}?dl=1`, `/api/files/${obj.finFile}`, `/api/files/${obj.finFile}/content`]) {
    const r = await guestA.get(url);
    assert.ok([401, 403, 404].includes(r.status), `${url} -> ${r.status}`);
    assert.equal(findSecret(r.text), null);
  }
  const list = await guestA.get('/api/files');
  assert.equal(findSecret(list.text), null, 'file browser');
  const fd = new FormData();
  fd.append('files', new Blob([Buffer.from('x')]), 'x.txt');
  assert.equal((await guestA.req('POST', `/api/upload?channelId=${ch.fin}`, fd)).status, 403);
  assert.ok((await sa.emitAck('message:send', { channelId: ch.acme, text: 'robo', files: [obj.finFile] })).error, 'cannot attach a foreign file');
  const share = await guestA.post(`/api/files/${obj.finFile}/share`, { channelId: ch.acme });
  assert.ok(share.status >= 400, 'cannot re-share a foreign file');
});

test('DMs: only with people the guest shares a channel with', async () => {
  for (const target of [[ids.outsider], [ids.guestB], [ids.member, ids.outsider]]) {
    const r = await sa.emitAck('dm:open', { userIds: target });
    assert.ok(r.error, `dm:open ${target}`);
  }
  assert.ok((await sa.emitAck('message:send', { channelId: ch.dm, text: 'hola' })).error);
  const ok = await sa.ok('dm:open', { userIds: [ids.member] });
  assert.ok(ok.id);
  const profile = await guestA.get(`/api/users/${ids.outsider}/profile`);
  assert.ok(profile.status >= 400 && findSecret(profile.text) === null, 'profile of an invisible person');
  const people = await guestA.get('/api/people?q=Olga');
  assert.equal(findSecret(people.text), null, 'people directory');
  const pl = await quietAck(sa, 'people:list', { q: '' });
  assert.equal(findSecret(pl), null, 'people:list');
});

test('canvases, lists, huddles, user groups and AI never expose foreign content', async () => {
  const probes = [
    ['canvas:list', {}], ['canvas:open', { id: obj.canvas }], ['canvas:open', { id: obj.chCanvas }], ['canvas:channel', { channelId: ch.fin }],
    ['canvas:versions', { id: obj.chCanvas }], ['canvas:shares', { id: obj.canvas }],
    ['list:list', {}], ['list:open', { id: obj.list }], ['list:comments', { id: obj.list }],
    ['huddle:list', {}], ['huddle:get', { channelId: ch.fin }], ['huddle:join', { channelId: ch.fin }],
    ['ai:search', { q: 'SECRETO presupuesto' }], ['ai:summarize', { kind: 'channel', channelId: ch.fin, range: '7d' }],
    ['ai:summarize', { kind: 'thread', messageId: obj.finMsg }], ['workflow:list', {}], ['commands:list', {}],
  ];
  for (const [ev, d] of probes) {
    const r = await quietAck(sa, ev, d, 4000);
    assert.equal(findSecret(r), null, `${ev} leaks ${findSecret(r)}`);
  }
  const groups = await guestA.get('/api/usergroups');
  assert.ok(groups.status >= 400 || !(groups.body && groups.body.groups && groups.body.groups.length), 'guests do not see user groups');
  if (obj.canvas) assert.ok((await guestA.get(`/api/canvases/${obj.canvas}/export.md`)).status >= 400);
});

test('fuzz: every socket event with forbidden ids returns nothing secret and changes nothing', async () => {
  const { db, access } = srv.ctx;
  const before = {
    fin: (await db.get('SELECT COUNT(*) AS n FROM messages WHERE channel_id = ?', [ch.fin])).n,
    reactions: (await db.get('SELECT COUNT(*) AS n FROM reactions WHERE user_id = ?', [ids.guestA])).n,
  };
  const serverSock = [...srv.io.sockets.sockets.values()].find((s) => s.data.userId === ids.guestA);
  const skip = new Set(['disconnect', 'disconnecting', 'error', 'profile', 'status', 'prefs:reset', 'prefs:set', 'search:recent:clear', 'threads:read-all', 'huddle:signal', 'huddle:leave', 'canvas:presence']);
  const events = serverSock.eventNames().filter((e) => typeof e === 'string' && !skip.has(e));
  assert.ok(events.length > 20, `registered events: ${events.length}`);
  const variants = [
    { channelId: ch.fin, id: obj.finMsg, messageId: obj.finMsg, parentId: obj.finMsg, fileId: obj.finFile, canvasId: obj.canvas, listId: obj.list, userId: ids.outsider, userIds: [ids.outsider], q: 'SECRETO', query: 'SECRETO', text: 'x', emoji: '👍', title: 'x', kind: 'channel', range: '7d', orgId: obj.globexOrg },
    { channelId: ch.general, id: ch.general, q: 'SECRETO-GENERAL', userId: ids.guestB, userIds: [ids.guestB] },
    { channelId: ch.dm, id: obj.dmMsg, messageId: obj.dmMsg, parentId: obj.dmMsg },
    { channelId: ch.globex, id: obj.globexMsg, messageId: obj.globexMsg, orgId: obj.globexOrg },
    { id: obj.chCanvas, canvasId: obj.chCanvas, channelId: ch.fin },
    { id: obj.list, listId: obj.list, channelId: ch.fin },
    { id: obj.finFile, fileId: obj.finFile, channelId: ch.fin },
    { id: ids.outsider, userId: ids.outsider },
    { id: obj.huddle, huddleId: obj.huddle, channelId: ch.fin },
  ];
  const leaks = [];
  for (const v of variants) {
    const s = await sock(guestA); // fresh socket per round keeps us under the per-socket flood limit
    await Promise.all(events.map(async (ev) => {
      const r = await quietAck(s, ev, v, 3000);
      const secret = findSecret(r);
      if (secret) leaks.push(`${ev} ${JSON.stringify(v).slice(0, 80)} -> ${secret}: ${JSON.stringify(r).slice(0, 200)}`);
    }));
    const pushed = s.events.find((e) => findSecret(e.payload));
    if (pushed) leaks.push(`pushed ${pushed.ev}: ${JSON.stringify(pushed.payload).slice(0, 200)}`);
    s.close();
    await sleep(50);
  }
  assert.deepEqual(leaks, []);
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM messages WHERE channel_id = ?', [ch.fin])).n, before.fin, 'no message written in a foreign channel');
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM reactions WHERE user_id = ?', [ids.guestA])).n, before.reactions);
  for (const c of [ch.fin, ch.general, ch.anuncios, ch.globex, ch.dm, ch.group]) assert.ok(!(await access.isMember(ids.guestA, c)), `guest joined ${c}`);
  assert.equal((await db.get("SELECT COUNT(*) AS n FROM channels c JOIN channel_members m ON m.channel_id = c.id WHERE m.user_id = ? AND c.type IN ('dm','group') AND c.dm_key LIKE ?", [ids.guestA, `%${ids.outsider}%`])).n, 0);
  assert.equal((await db.get("SELECT COUNT(*) AS n FROM channels WHERE created_by = ? AND type IN ('public','private')", [ids.guestA])).n, 0);
});

test('fuzz: every GET route with forbidden ids returns nothing secret to the guest', async () => {
  const routes = srv.app.router.stack.filter((l) => l.route && l.route.methods.get).map((l) => l.route.path).filter((p) => typeof p === 'string' && p !== '/sw.js');
  assert.ok(routes.length > 5);
  const values = [ch.fin, ch.general, ch.dm, ch.globex, obj.finMsg, obj.finFile, obj.canvas, obj.list, ids.outsider, ids.guestB, obj.globexOrg].filter(Boolean);
  const leaks = [];
  for (const p of routes) {
    const urls = p.includes(':') ? values.map((v) => p.replace(/:[a-zA-Z_]+/g, v)) : [p];
    for (const u of urls) {
      const q = `${u}${u.includes('?') ? '&' : '?'}channelId=${ch.fin}&q=SECRETO&userId=${ids.outsider}`;
      const r = await guestA.get(q);
      const secret = findSecret(r.text);
      if (secret) leaks.push(`${q} -> ${r.status} ${secret}`);
    }
  }
  assert.deepEqual(leaks, []);
});

test('revoking a client removes it from the rooms: later messages, typing and edits no longer reach it', async () => {
  const org = (await so.ok('orgs:list')).orgs.find((o) => o.name === 'ACME');
  await so.ok('guests:channel:share', { channelId: ch.acme, orgId: org.id });
  await sa.waitFor('message:new', (p) => p.channelId === ch.acme && /compartió/.test(p.text));
  const before = sa.events.length;
  await so.ok('guests:channel:revoke', { channelId: ch.acme, orgId: org.id });
  await sa.waitFor('channel:removed', (p) => p.id === ch.acme);
  const serverSocks = [...srv.io.sockets.sockets.values()].filter((s) => s.data.userId === ids.guestA);
  assert.ok(serverSocks.length && serverSocks.every((s) => !s.rooms.has(`c:${ch.acme}`)), 'left the room');
  await so.ok('message:send', { channelId: ch.acme, text: 'después de revocar SECRETO-FIN-7788' });
  so.emit('typing', { channelId: ch.acme });
  await sleep(300);
  const after = sa.events.slice(before);
  assert.ok(!after.some((e) => e.ev === 'message:new' && e.payload.channelId === ch.acme));
  assert.ok(!after.some((e) => e.ev === 'typing'));
  assert.ok((await sa.emitAck('history', { channelId: ch.acme })).error);
  // the guest's people list is refreshed and still limited to people it shares a channel with
  const users = await sa.waitFor('users', () => true);
  assert.ok(users.every((u) => u.isBot || [ids.owner, ids.member, ids.guestA].includes(u.id)));
  await settleAudits();
  assert.deepEqual(violations, []);
});

test('an expired guest is disconnected and every door is closed', async () => {
  const g = await inviteGuest(owner, { channelIds: [ch.acmePub], company: 'ACME', name: 'Eva Expira', email: 'eva@acme.com' });
  const s = await sock(g);
  await so.ok('guests:update', { userId: g.id, expiresAt: Date.now() + 1200 });
  await sleep(1400);
  await srv.ctx.db.run('UPDATE jobs SET run_at = 0 WHERE dedupe_key = ?', [`guest-expire:${g.id}`]);
  await srv.ctx.jobs.tick();
  await sleep(200);
  assert.equal(s.connected, false);
  assert.equal((await g.get('/api/state')).body.me, null);
  assert.equal((await g.get('/api/search?q=hola')).status, 401);
  await assert.rejects(() => connect(srv.base, g.cookie));
  const c = new Client(srv.base);
  assert.equal((await c.post('/api/login', { email: 'eva@acme.com', password: 'clave-cliente-1' })).status, 401);
});
