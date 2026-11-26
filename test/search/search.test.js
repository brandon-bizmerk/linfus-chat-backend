// Feature 04 — search: query language, ranking, tabs & counts, recent searches, people directory, and privacy
// (guests / members / outsiders never get results, counts or snippets from conversations they cannot see).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, Client } = require('../core/helpers');

let srv; const sockets = [];
let owner; let member; let outsider; let guest; let guest2;
let so; let sm; let sx; let sg; let sg2;
const ids = {}; const ch = {}; const msg = {};

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const post = (channelId, userId, text, extra = {}) => srv.ctx.messages.createMessage({ trusted: true }, { channelId, userId, text, ...extra });
const setAt = (id, at) => srv.ctx.db.run('UPDATE messages SET created_at = ? WHERE id = ?', [at, id]);
const search = (s, q, extra = {}) => s.ok('search', { q, tzOffset: 0, ...extra });
const idsOf = (r) => r.results.map((m) => m.id).sort();
const DAY = 864e5;
process.env.BIZMERK_SEARCH_RATE = '100000';

test.before(async () => {
  srv = await startServer({ label: 'search' });
  owner = await setupWorkspace(srv.base, { name: 'Paola Ríos' });
  so = await sock(owner);
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true, topic: 'Proyecto logístico ACME' })).id;
  ch.beta = (await so.ok('channel:create', { name: 'cliente-beta', isPrivate: true })).id;
  ch.ventas = (await so.ok('channel:create', { name: 'ventas', isPrivate: false, topic: 'Pipeline comercial' })).id;
  ch.secreto = (await so.ok('channel:create', { name: 'direccion-secreta', isPrivate: true })).id;
  member = await invitePerson(owner, { name: 'Mario Gómez', email: 'mario@bizmerk.co', channelIds: [ch.acme] });
  outsider = await invitePerson(owner, { name: 'Olga Núñez', email: 'olga@bizmerk.co' });
  guest = await invitePerson(owner, { role: 'guest', channelIds: [ch.acme], company: 'ACME', name: 'Carla Pérez', email: 'carla@acme.com' });
  guest2 = await invitePerson(owner, { role: 'guest', channelIds: [ch.beta], company: 'Beta SAS', name: 'Bruno Díaz', email: 'bruno@beta.com' });
  for (const [k, c] of Object.entries({ owner, member, outsider, guest, guest2 })) ids[k] = (await me(c)).id;
  sm = await sock(member); sx = await sock(outsider); sg = await sock(guest); sg2 = await sock(guest2);
  ch.dmOM = (await so.ok('dm:open', { userIds: [ids.member] })).id;
  ch.dmOX = (await so.ok('dm:open', { userIds: [ids.outsider] })).id;

  const now = Date.now();
  msg.g1 = (await post(ch.general, ids.owner, 'Reunión de presupuesto el lunes con todo el equipo')).id;
  msg.g2 = (await post(ch.general, ids.outsider, 'El presupuesto final está en https://docs.bizmerk.co/presupuesto')).id;
  msg.g3 = (await post(ch.general, ids.member, 'Borrador del presupuesto, no compartir todavía')).id;
  msg.v1 = (await post(ch.ventas, ids.owner, 'Cotización para Andrés: presupuesto aprobado')).id;
  msg.a1 = (await post(ch.acme, ids.guest, 'Hola equipo, ¿cómo va el presupuesto del proyecto ACME?')).id;
  msg.a2 = (await post(ch.acme, ids.owner, 'Respuesta del presupuesto en el hilo', { parentId: msg.a1 })).id;
  msg.b1 = (await post(ch.beta, ids.guest2, 'Presupuesto confidencial de Beta')).id;
  msg.s1 = (await post(ch.secreto, ids.owner, 'Presupuesto de dirección: salarios')).id;
  msg.dm1 = (await post(ch.dmOM, ids.member, 'Te paso el presupuesto por privado')).id;
  msg.dm2 = (await post(ch.dmOX, ids.owner, 'Olga, revisa el presupuesto cuando puedas')).id;
  msg.m1 = (await post(ch.general, ids.member, `<@${ids.owner}> mira el informe de ventas`)).id;
  msg.old = (await post(ch.general, ids.owner, 'Presupuesto histórico de 2024')).id;
  await setAt(msg.old, Date.UTC(2024, 0, 15, 12));
  await setAt(msg.g1, now - 3 * DAY);
  await so.ok('pin:toggle', { id: msg.g2 });
  await sx.ok('channel:join', { channelId: ch.general }).catch(() => {});
  await so.ok('reaction:toggle', { id: msg.g3, emoji: '👍' });

  const fd = new FormData();
  fd.append('channelId', ch.general);
  fd.append('files', new Blob([Buffer.from('a,b\n1,2')], { type: 'text/csv' }), 'Informe_Económico_2025.csv');
  const up = await owner.req('POST', '/api/upload', fd);
  assert.equal(up.status, 200, up.text);
  ids.fileG = up.body.files[0].id;
  msg.f1 = (await so.ok('message:send', { channelId: ch.general, text: 'Adjunto el informe', files: [ids.fileG] })).message.id;
  const fd2 = new FormData();
  fd2.append('channelId', ch.beta);
  fd2.append('files', new Blob([Buffer.from('x')], { type: 'text/plain' }), 'informe-beta-privado.txt');
  const up2 = await owner.req('POST', '/api/upload', fd2);
  ids.fileB = up2.body.files[0].id;
  await so.ok('message:send', { channelId: ch.beta, text: '', files: [ids.fileB] });
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('accent-insensitive full-text search, prefix matching and phrases', async () => {
  const r = await search(so, 'reunion');
  assert.deepEqual(idsOf(r), [msg.g1]);
  const r2 = await search(so, 'cotizacion andres');
  assert.deepEqual(idsOf(r2), [msg.v1]);
  const r3 = await search(so, 'presup'); // prefix
  assert.ok(r3.total >= 8);
  const r4 = await search(so, '"presupuesto aprobado"');
  assert.deepEqual(idsOf(r4), [msg.v1]);
  const r5 = await search(so, '"aprobado presupuesto"');
  assert.equal(r5.total, 0);
  assert.deepEqual(r.terms, ['reunion']);
});

test('exclusions with -word and -"phrase"', async () => {
  const all = await search(sx, 'presupuesto in:#general');
  assert.ok(idsOf(all).includes(msg.g3));
  const r = await search(sx, 'presupuesto in:#general -borrador');
  assert.ok(!idsOf(r).includes(msg.g3));
  assert.ok(idsOf(r).includes(msg.g2));
  const r2 = await search(sx, 'presupuesto in:#general -"no compartir"');
  assert.ok(!idsOf(r2).includes(msg.g3));
});

test('in:#canal, in:@persona, from:@persona, from:me, to:me', async () => {
  assert.deepEqual(idsOf(await search(so, 'presupuesto in:#ventas')), [msg.v1]);
  assert.deepEqual(idsOf(await search(so, 'presupuesto en:#ventas')), [msg.v1], 'Spanish alias en:');
  assert.deepEqual(idsOf(await search(so, 'presupuesto in:@mario')), [msg.dm1]);
  assert.deepEqual(idsOf(await search(so, 'presupuesto from:@olga')), [msg.g2]);
  assert.deepEqual(idsOf(await search(so, 'presupuesto de:@olgax')), [], 'unknown handle -> nothing');
  assert.deepEqual(idsOf(await search(so, 'presupuesto from:@olga_nunez')), [msg.g2], 'accent/space-insensitive full name');
  assert.deepEqual(idsOf(await search(sm, 'presupuesto from:me')), [msg.dm1, msg.g3].sort());
  const toMe = await search(so, 'to:me');
  assert.ok(idsOf(toMe).includes(msg.m1), 'mentions count as to:me');
  assert.ok(idsOf(toMe).includes(msg.dm1), 'DMs from others count as to:me');
  assert.ok(!idsOf(toMe).includes(msg.dm2), 'own DMs are not to:me');
  const inMissing = await search(so, 'presupuesto in:#no-existe');
  assert.equal(inMissing.total, 0);
  assert.equal(inMissing.counts.messages, 0);
});

test('has:link, has:pin, has:reaction, has::emoji:, has:file, is:thread', async () => {
  assert.deepEqual(idsOf(await search(so, 'presupuesto has:link')), [msg.g2]);
  assert.deepEqual(idsOf(await search(so, 'has:pin')), [msg.g2]);
  assert.deepEqual(idsOf(await search(so, 'tiene:fijado')), [msg.g2]);
  assert.deepEqual(idsOf(await search(so, 'has:reaction')), [msg.g3]);
  assert.deepEqual(idsOf(await search(so, 'has::thumbsup:')), [msg.g3]);
  assert.deepEqual(idsOf(await search(so, 'has:file')), [msg.f1, (await search(so, 'has:file in:#cliente-beta')).results[0].id].sort());
  assert.deepEqual(idsOf(await search(so, 'presupuesto is:thread')), [msg.a1, msg.a2].sort());
  const reply = (await search(so, 'respuesta hilo')).results[0];
  assert.equal(reply.parentId, msg.a1);
  assert.equal(reply.parent.id, msg.a1);
  assert.match(reply.parent.text, /presupuesto/);
  assert.equal(reply.channel.name, 'cliente-acme');
  const saved = await search(so, 'presupuesto is:saved');
  assert.ok(!saved.error);
  // Later (saved items) plugs its SQL; results are still privacy-scoped.
  srv.ctx.searchFeature.setSavedResolver(() => ({ sql: 'm.id IN (SELECT value FROM bz_each(?))', params: [JSON.stringify([msg.v1, msg.b1])] }));
  try {
    assert.deepEqual(idsOf(await search(so, 'presupuesto is:saved')), [msg.v1, msg.b1].sort());
    assert.deepEqual(idsOf(await search(sx, 'es:guardado')), [msg.v1], 'outsider cannot see beta even if resolver lists it');
  } finally { srv.ctx.searchFeature.setSavedResolver(null); }
});

test('date modifiers: before / after / on / during in the viewer time zone', async () => {
  assert.deepEqual(idsOf(await search(so, 'presupuesto before:2025-01-01')), [msg.old]);
  assert.deepEqual(idsOf(await search(so, 'presupuesto on:2024-01-15')), [msg.old]);
  assert.deepEqual(idsOf(await search(so, 'presupuesto during:2024')), [msg.old]);
  assert.deepEqual(idsOf(await search(so, 'presupuesto during:2024-01')), [msg.old]);
  assert.deepEqual(idsOf(await search(so, 'presupuesto durante:enero-2024')), [msg.old]);
  assert.ok(!idsOf(await search(so, 'presupuesto after:2024-01-15')).includes(msg.old), 'after: excludes that day');
  assert.ok(idsOf(await search(so, 'presupuesto after:2024-01-14')).includes(msg.old));
  // 2024-01-15 12:00 UTC is 2024-01-16 00:30 in UTC+12:30 -> not "on" the 15th there
  assert.deepEqual(idsOf(await search(so, 'presupuesto on:2024-01-15', { tzOffset: -750 })), []);
  const bad = await search(so, 'presupuesto before:mañana-quizas');
  assert.deepEqual(bad.invalid, ['before:mañana-quizas']);
  assert.ok(bad.total > 0, 'invalid date modifiers are ignored, not fatal');
});

test('relevance vs recent sort, pagination and hasMore', async () => {
  const rel = await search(so, 'presupuesto', { sort: 'relevance', limit: 3 });
  assert.equal(rel.results.length, 3);
  assert.equal(rel.hasMore, true);
  assert.ok(rel.total >= 9);
  const recent = await search(so, 'presupuesto', { sort: 'recent', limit: 50 });
  const ats = recent.results.map((m) => m.at);
  assert.deepEqual(ats, [...ats].sort((a, b) => b - a));
  assert.equal(recent.results.at(-1).id, msg.old, 'oldest last');
  const relAll = await search(so, 'presupuesto', { sort: 'relevance', limit: 50 });
  assert.notEqual(relAll.results[0].id, msg.old, 'recency boost keeps old messages from topping relevance');
  const p2 = await search(so, 'presupuesto', { sort: 'recent', limit: 3, offset: 3 });
  assert.deepEqual(p2.results.map((m) => m.id), recent.results.slice(3, 6).map((m) => m.id));
});

test('files tab: accent-insensitive file names, counts, privacy', async () => {
  const r = await search(so, 'economico', { tab: 'files' });
  assert.deepEqual(r.results.map((f) => f.id), [ids.fileG]);
  assert.equal(r.results[0].channel.name, 'general');
  assert.equal(r.results[0].messageId, msg.f1);
  const r2 = await search(so, 'informe', { tab: 'files' });
  assert.equal(r2.total, 2);
  assert.equal(r2.counts.files, 2);
  const byType = await search(so, 'informe', { tab: 'files', fileType: 'spreadsheets' });
  assert.deepEqual(byType.results.map((f) => f.id), [ids.fileG]);
  const gx = await search(sg, 'informe', { tab: 'files' });
  assert.equal(gx.total, 0);
  assert.equal(gx.counts.files, 0);
  const g2 = await search(sg2, 'informe', { tab: 'files' });
  assert.deepEqual(g2.results.map((f) => f.id), [ids.fileB]);
  const ox = await search(sx, 'informe', { tab: 'files' });
  assert.deepEqual(ox.results.map((f) => f.id), [ids.fileG]);
});

test('channels tab: name/topic match, never private channels the viewer is not in', async () => {
  const r = await search(so, 'cliente', { tab: 'channels' });
  assert.deepEqual(r.results.map((c) => c.name).sort(), ['cliente-acme', 'cliente-beta']);
  const topic = await search(so, 'logistico', { tab: 'channels' });
  assert.deepEqual(topic.results.map((c) => c.name), ['cliente-acme']);
  assert.equal((await search(sx, 'cliente', { tab: 'channels' })).total, 0);
  assert.equal((await search(sx, 'secreta', { tab: 'channels' })).counts.channels, 0);
  assert.deepEqual((await search(sx, 'ventas', { tab: 'channels' })).results.map((c) => c.name), ['ventas']);
  const g = await search(sg, 'cliente', { tab: 'channels' });
  assert.deepEqual(g.results.map((c) => c.name), ['cliente-acme']);
  assert.equal((await search(sg, 'ventas', { tab: 'channels' })).total, 0, 'guests do not see public channels they are not in');
});

test('people tab: accent-insensitive, guests only see people they share channels with', async () => {
  const r = await search(so, 'nunez', { tab: 'people' });
  assert.deepEqual(r.results.map((u) => u.id), [ids.outsider]);
  assert.equal((await search(sg, 'olga', { tab: 'people' })).total, 0);
  assert.equal((await search(sg, 'olga', { tab: 'people' })).counts.people, 0);
  assert.equal((await search(sg, 'bruno', { tab: 'people' })).total, 0, 'guests of other clients are invisible');
  const mario = await search(sg, 'mario', { tab: 'people' });
  assert.deepEqual(mario.results.map((u) => u.id), [ids.member]);
  assert.equal(mario.results[0].email, '', 'guests never see emails');
  assert.equal((await search(sg, 'bizmerk.co', { tab: 'people' })).total, 0, 'guests cannot search by email');
  assert.equal((await search(so, 'bizmerk.co', { tab: 'people' })).total >= 2, true);
});

test('guest privacy: results, counts, modifiers and name resolution never leak', async () => {
  const r = await search(sg, 'presupuesto');
  assert.deepEqual(idsOf(r), [msg.a1, msg.a2].sort());
  assert.equal(r.total, 2);
  assert.deepEqual(r.counts, { messages: 2, files: 0, channels: 0, people: 0 });
  for (const q of ['presupuesto in:#general', 'presupuesto in:#cliente-beta', 'presupuesto in:#direccion-secreta', `presupuesto in:<#${ch.beta}>`,
    'presupuesto from:@olga', 'presupuesto from:@bruno', `presupuesto from:<@${ids.outsider}>`, 'presupuesto in:@olga', 'to:@olga', 'has:pin', 'has:reaction']) {
    const x = await search(sg, q);
    assert.equal(x.total, 0, q);
    assert.equal(x.counts.messages, 0, q);
    assert.equal(x.counts.files, 0, q);
  }
  assert.equal((await search(sg, 'presupuesto', { channelId: ch.general })).total, 0);
  assert.equal((await search(sg, 'presupuesto', { from: ids.outsider })).total, 0);
  const g2 = await search(sg2, 'presupuesto');
  assert.deepEqual(idsOf(g2), [msg.b1]);
  const x = await search(sx, 'presupuesto');
  for (const m of x.results) assert.ok([ch.general, ch.ventas, ch.dmOX].includes(m.channelId), `outsider saw ${m.channelId}`);
  assert.ok(!idsOf(x).includes(msg.s1) && !idsOf(x).includes(msg.dm1) && !idsOf(x).includes(msg.b1));
  const own = await search(so, 'presupuesto', { limit: 100 });
  assert.ok(idsOf(own).includes(msg.b1), 'owner is a member of beta');
});

test('deleted messages disappear; edits are re-indexed', async () => {
  const m = (await so.ok('message:send', { channelId: ch.general, text: 'zanahoria temporal' })).message;
  assert.equal((await search(so, 'zanahoria')).total, 1);
  await so.ok('message:edit', { id: m.id, text: 'berenjena definitiva' });
  assert.equal((await search(so, 'zanahoria')).total, 0);
  assert.equal((await search(so, 'berenjena')).total, 1);
  await so.ok('message:delete', { id: m.id });
  assert.equal((await search(so, 'berenjena')).total, 0);
});

test('recent searches are recorded per person, deduplicated, removable', async () => {
  await search(sm, 'presupuesto', { record: true });
  await search(sm, 'informe from:@olga', { record: true });
  await search(sm, 'presupuesto', { record: true });
  await search(sm, 'no se guarda');
  const r = await sm.ok('search:recent', {});
  assert.deepEqual(r.items.map((i) => i.query), ['presupuesto', 'informe from:@olga']);
  assert.deepEqual((await sg.ok('search:recent', {})).items, []);
  const r2 = await sm.ok('search:recent:remove', { query: 'presupuesto' });
  assert.deepEqual(r2.items.map((i) => i.query), ['informe from:@olga']);
  await sm.ok('search:recent:clear', {});
  assert.deepEqual((await sm.ok('search:recent', {})).items, []);
});

test('people directory: filters and facets only from visible people', async () => {
  const all = await so.ok('people:list', {});
  assert.ok(all.results.length >= 5);
  assert.ok(all.results.every((u) => !u.isBot && !u.deactivated));
  assert.deepEqual(all.facets.companies.map((c) => c.name).sort(), ['ACME', 'Beta SAS']);
  const guests = await so.ok('people:list', { accountType: 'guest' });
  assert.deepEqual(guests.results.map((u) => u.id).sort(), [ids.guest, ids.guest2].sort());
  const acme = await so.ok('people:list', { company: 'acme' });
  assert.deepEqual(acme.results.map((u) => u.id), [ids.guest]);
  const admins = await so.ok('people:list', { accountType: 'admin' });
  assert.deepEqual(admins.results.map((u) => u.id), [ids.owner]);
  const gv = await sg.ok('people:list', {});
  assert.deepEqual(gv.results.map((u) => u.id).sort(), [ids.owner, ids.member, ids.guest].sort());
  assert.deepEqual(gv.facets.companies.map((c) => c.name), ['ACME'], 'guest never learns other client companies');
  assert.equal(gv.facets.counts.all, 3);
  const q = await so.ok('people:list', { q: 'gomez' });
  assert.deepEqual(q.results.map((u) => u.id), [ids.member]);
});

test('HTTP mirrors require a session and apply the same privacy', async () => {
  const anon = new Client(srv.base);
  assert.equal((await anon.get('/api/search?q=presupuesto')).status, 401);
  assert.equal((await anon.get('/api/people')).status, 401);
  const r = await guest.get('/api/search?q=presupuesto');
  assert.equal(r.status, 200);
  assert.equal(r.body.total, 2);
  const p = await guest.get('/api/people?q=olga');
  assert.equal(p.body.total, 0);
});

test('bad input never crashes: FTS syntax characters, huge queries, junk', async () => {
  for (const q of ['"', '***', 'AND OR NOT', 'a"b', '(()', '-', '-"', 'in:', 'from:', `${'x'.repeat(2000)}`, 'NEAR(a b)', 'col:x', '^x']) {
    const r = await so.emitAck('search', { q });
    assert.ok(!r.error, `${q} -> ${r.error}`);
  }
  const r = await so.emitAck('search', { q: 'presupuesto', tab: 'nope', sort: 'nope', limit: 'x', offset: -5 });
  assert.ok(!r.error);
  assert.equal(r.tab, 'messages');
});
