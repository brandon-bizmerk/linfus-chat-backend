// Feature 01 — messages: send pipeline extras, read state, drafts, sent, forwards, prefs and privacy (guests).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');

let srv; const sockets = [];
let owner; let member; let outsider; let guest; let guest2;
let so; let sm; let sx; let sg; let sg2;
const ids = {}; const ch = {};

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const cid = () => `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

test.before(async () => {
  srv = await startServer({ label: 'feat-messages' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  ch.beta = (await so.ok('channel:create', { name: 'cliente-beta', isPrivate: true })).id;
  ch.interno = (await so.ok('channel:create', { name: 'interno', isPrivate: true })).id;
  ch.ventas = (await so.ok('channel:create', { name: 'ventas', isPrivate: false })).id;
  member = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [ch.acme, ch.interno] });
  outsider = await invitePerson(owner, { name: 'Olga', email: 'olga@b.co' });
  guest = await invitePerson(owner, { role: 'guest', channelIds: [ch.acme], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  guest2 = await invitePerson(owner, { role: 'guest', channelIds: [ch.beta], company: 'Beta', name: 'Bruno', email: 'bruno@beta.com' });
  Object.assign(ids, { owner: (await me(owner)).id, member: (await me(member)).id, outsider: (await me(outsider)).id, guest: (await me(guest)).id, guest2: (await me(guest2)).id });
  sm = await sock(member); sx = await sock(outsider); sg = await sock(guest); sg2 = await sock(guest2);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('bootstrap carries drafts and composer preferences', () => {
  assert.ok(Array.isArray(so.bootstrap.drafts));
  assert.equal(so.bootstrap.messagePrefs.enterSends, true);
  assert.equal(sg.bootstrap.messagePrefs.showFormattingBar, true);
});

test('concurrent retries with the same clientId create exactly one message', async () => {
  const clientId = cid();
  const sends = await Promise.all([1, 2, 3, 4].map(() => so.ok('message:send', { channelId: ch.general, text: 'reintento simultáneo', clientId })));
  const idsSeen = new Set(sends.map((r) => r.message.id));
  assert.equal(idsSeen.size, 1, 'one message for all retries');
  assert.equal(sends.filter((r) => r.duplicate).length, 3);
  const { n } = await srv.ctx.db.get("SELECT count(*) AS n FROM messages WHERE channel_id = ? AND text = 'reintento simultáneo'", [ch.general]);
  assert.equal(n, 1);
});

test('optimistic send is idempotent by clientId', async () => {
  const clientId = cid();
  const a = await so.ok('message:send', { channelId: ch.general, text: 'hola una vez', clientId });
  const b = await so.ok('message:send', { channelId: ch.general, text: 'hola una vez', clientId });
  assert.equal(a.clientId, clientId);
  assert.equal(b.message.id, a.message.id);
  assert.equal(b.duplicate, true);
  const h = await so.ok('history', { channelId: ch.general });
  assert.equal(h.messages.filter((m) => m.text === 'hola una vez').length, 1);
  // a clientId never lets someone else read a message
  const r = await sx.ok('message:send', { channelId: ch.general, text: 'otro', clientId }).catch((e) => e);
  assert.ok(!(r instanceof Error) && r.message.text === 'otro', 'clientIds are per user');
});

test('40.000 character limit and empty messages', async () => {
  const big = 'a'.repeat(40010);
  const r = await so.ok('message:send', { channelId: ch.general, text: big });
  assert.equal(r.message.text.length, 40000);
  assert.ok((await so.emitAck('message:send', { channelId: ch.general, text: '   ' })).error);
});

test('@channel / @here asks for confirmation in channels with more than 6 members', async () => {
  // general has 4 non-guest members -> no confirmation
  await so.ok('message:send', { channelId: ch.general, text: 'aviso <!here>' });
  // ventas with 7 people -> confirmation required
  const extra = [];
  for (let i = 0; i < 4; i++) extra.push((await me(await invitePerson(owner, { name: `Persona ${i}`, email: `p${i}@b.co` }))).id);
  await so.ok('channel:add', { channelId: ch.ventas, userIds: [ids.member, ids.outsider, ...extra] });
  const r = await so.emitAck('message:send', { channelId: ch.ventas, text: 'atención <!channel>' });
  assert.equal(r.code, 'broadcast_confirmation_required');
  assert.equal(r.memberCount, 7);
  assert.match(r.error, /7 personas/);
  const ok = await so.ok('message:send', { channelId: ch.ventas, text: 'atención <!channel>', confirmBroadcast: true });
  assert.ok(ok.message.id);
  // DMs never ask
  const dm = await so.ok('dm:open', { userIds: [ids.member] });
  await so.ok('message:send', { channelId: dm.id, text: '<!here> hola' });
});

test('unread and mention counts, mark read and mark unread from a message', async () => {
  const m1 = (await so.ok('message:send', { channelId: ch.acme, text: 'primero' })).message;
  await so.ok('message:send', { channelId: ch.acme, text: `hola <@${ids.guest}>` });
  const upd = (await sg.ok('channel:info', { channelId: ch.acme })).channel;
  assert.ok(upd.unread >= 2);
  assert.ok(upd.mentions >= 1);
  await sg.ok('read', { channelId: ch.acme });
  const read = await sg.waitFor('channel:updated', (c) => c.id === ch.acme && c.unread === 0);
  assert.equal(read.mentions, 0);
  const r = await sg.ok('message:markUnread', { id: m1.id });
  assert.equal(r.channel.unread, 2);
  assert.equal(r.lastReadAt, m1.at - 1);
  // guests cannot mark unread in conversations they are not in
  const inGeneral = (await so.ok('message:send', { channelId: ch.general, text: 'x' })).message;
  assert.ok((await sg.emitAck('message:markUnread', { id: inGeneral.id })).error);
});

test('message:get resolves permalinks only for people who can see the conversation', async () => {
  const m = (await so.ok('message:send', { channelId: ch.interno, text: 'secreto interno' })).message;
  const r = await sm.ok('message:get', { id: m.id });
  assert.equal(r.message.text, 'secreto interno');
  assert.equal(r.channelId, ch.interno);
  for (const s of [sx, sg, sg2]) {
    const e = await s.emitAck('message:get', { id: m.id });
    assert.ok(e.error && !JSON.stringify(e).includes('secreto'), 'no leak');
  }
  const reply = (await sm.ok('message:send', { channelId: ch.interno, text: 'respuesta', parentId: m.id })).message;
  const rr = await so.ok('message:get', { id: reply.id });
  assert.equal(rr.rootId, m.id);
});

test('typing goes only to the other members of the conversation', async () => {
  sg.events.length = 0; sg2.events.length = 0; sm.events.length = 0;
  await sg.ok('typing', { channelId: ch.acme });
  await sm.waitFor('typing', (t) => t.channelId === ch.acme && t.userId === ids.guest);
  await sleep(200);
  assert.ok(!sg.events.some((e) => e.ev === 'typing'), 'never to yourself');
  assert.ok(!sg2.events.some((e) => e.ev === 'typing'), 'never outside');
  assert.equal((await sg.emitAck('typing', { channelId: ch.general })).ok, false);
});

test('drafts: saved per conversation and thread, synced to other devices, cleared on send, private', async () => {
  const so2 = await sock(owner);
  const root = (await so.ok('message:send', { channelId: ch.acme, text: 'raíz' })).message;
  await so.ok('draft:set', { channelId: ch.acme, text: 'borrador para acme' });
  const sync = await so2.waitFor('draft:updated', (d) => d.channelId === ch.acme);
  assert.equal(sync.text, 'borrador para acme');
  assert.ok(!so.events.some((e) => e.ev === 'draft:updated' && e.payload.text === 'borrador para acme'), 'not echoed to the typing device');
  await so.ok('draft:set', { channelId: ch.acme, parentId: root.id, text: 'respuesta a medias' });
  let list = (await so.ok('draft:list')).drafts;
  assert.equal(list.length, 2);
  assert.equal(list.find((d) => d.parentId === root.id).text, 'respuesta a medias');
  // bootstrap of a new device includes them
  const so3 = await sock(owner);
  assert.equal(so3.bootstrap.drafts.length, 2);
  // sending in the conversation clears only that draft
  await so.ok('message:send', { channelId: ch.acme, text: 'enviado' });
  await so2.waitFor('draft:updated', (d) => d.channelId === ch.acme && !d.parentId && d.text === '');
  list = (await so.ok('draft:list')).drafts;
  assert.deepEqual(list.map((d) => d.parentId), [root.id]);
  // empty text deletes
  await so.ok('draft:set', { channelId: ch.acme, parentId: root.id, text: '' });
  assert.equal((await so.ok('draft:list')).drafts.length, 0);
  // privacy: no drafts in conversations you are not in; drafts vanish when you leave
  assert.ok((await sg.emitAck('draft:set', { channelId: ch.general, text: 'x' })).error);
  assert.ok((await sg.emitAck('draft:set', { channelId: ch.beta, text: 'x' })).error);
  assert.ok((await sx.emitAck('draft:set', { channelId: ch.acme, text: 'x' })).error);
  assert.ok((await sg.emitAck('draft:set', { channelId: ch.acme, parentId: 'msg_nope', text: 'x' })).error);
  await sm.ok('draft:set', { channelId: ch.interno, text: 'nota' });
  assert.equal((await sm.ok('draft:list')).drafts.length, 1);
  await so.ok('channel:remove', { channelId: ch.interno, userId: ids.member });
  await sleep(100);
  assert.equal((await sm.ok('draft:list')).drafts.length, 0);
  await so.ok('channel:add', { channelId: ch.interno, userIds: [ids.member] });
  so2.close(); so3.close();
});

test('sent list only returns own messages in conversations still readable', async () => {
  await sm.ok('message:send', { channelId: ch.acme, text: 'enviado por mario 1' });
  await sm.ok('message:send', { channelId: ch.acme, text: 'enviado por mario 2' });
  const r = await sm.ok('messages:sent', { limit: 1 });
  assert.equal(r.messages.length, 1);
  assert.equal(r.messages[0].text, 'enviado por mario 2');
  assert.equal(r.hasMore, true);
  const next = await sm.ok('messages:sent', { before: r.messages[0].at, limit: 50 });
  assert.ok(next.messages.every((m) => m.userId === ids.member));
  assert.ok(next.messages.some((m) => m.text === 'enviado por mario 1'));
  // removed from the channel -> those messages disappear from "Enviados"
  const gsent = await sg.ok('message:send', { channelId: ch.acme, text: 'de carla' });
  assert.equal((await sg.ok('messages:sent')).messages[0].id, gsent.message.id);
  await so.ok('channel:remove', { channelId: ch.acme, userId: ids.guest });
  await sleep(100);
  assert.equal((await sg.ok('messages:sent')).messages.length, 0);
  await so.ok('channel:add', { channelId: ch.acme, userIds: [ids.guest] });
});

test('forwarding: card content for recipients, link only with access, policy against leaking to guests', async () => {
  const pub = (await so.ok('message:send', { channelId: ch.general, text: 'anuncio público' })).message;
  // member forwards a public message into the client channel -> guest sees content but no channel link
  const fw = await sm.ok('message:forward', { id: pub.id, channelId: ch.acme, text: 'miren esto' });
  assert.equal(fw.message.forwardOf, pub.id);
  assert.equal(fw.message.text, 'miren esto');
  assert.ok(!fw.message.blocks, 'placeholder block hidden');
  const got = await sg.waitFor('message:updated', (m) => m.id === fw.message.id && m.forwardOf === pub.id);
  assert.equal(got.forwardOf, pub.id);
  const g = (await sg.ok('forward:resolve', { ids: [fw.message.id] })).items[fw.message.id];
  assert.equal(g.access, 'none');
  assert.equal(g.channel, null);
  assert.equal(g.source.text, 'anuncio público');
  assert.equal(g.author.id, ids.owner);
  const m = (await sm.ok('forward:resolve', { ids: [fw.message.id] })).items[fw.message.id];
  assert.equal(m.access, 'member');
  assert.equal(m.channel.id, ch.general);
  // other guests cannot resolve it (they can't see the forwarding message)
  assert.equal((await sg2.ok('forward:resolve', { ids: [fw.message.id] })).items[fw.message.id], null);
  // private -> channel with external guests: blocked
  const priv = (await so.ok('message:send', { channelId: ch.interno, text: 'solo internos' })).message;
  const blocked = await sm.emitAck('message:forward', { id: priv.id, channelId: ch.acme });
  assert.equal(blocked.code, 'forward_not_allowed');
  // private -> internal public channel: allowed; outsider sees content without the source name
  await so.ok('channel:join', { channelId: ch.ventas }).catch(() => {});
  const fw2 = await so.ok('message:forward', { id: priv.id, channelId: ch.ventas, text: '', confirmBroadcast: true });
  const x = (await sx.ok('forward:resolve', { ids: [fw2.message.id] })).items[fw2.message.id];
  assert.equal(x.access, 'none');
  assert.equal(x.from, 'private');
  assert.equal(x.channel, null);
  assert.equal(x.source.text, 'solo internos');
  // guest cannot forward something it can't read, nor into conversations it isn't in
  assert.ok((await sg.emitAck('message:forward', { id: priv.id, channelId: ch.acme })).error);
  const inAcme = (await so.ok('message:send', { channelId: ch.acme, text: 'para carla' })).message;
  assert.ok((await sg.emitAck('message:forward', { id: inAcme.id, channelId: ch.general })).error);
  // a forged "forward" block grants nothing
  const forged = await sg.ok('message:send', { channelId: ch.acme, text: 'truco', blocks: [{ type: 'forward', messageId: priv.id }] });
  assert.equal((await sg.ok('forward:resolve', { ids: [forged.message.id] })).items[forged.message.id], null);
  // deleted original -> card says deleted
  await so.ok('message:delete', { id: pub.id });
  const d = (await sg.ok('forward:resolve', { ids: [fw.message.id] })).items[fw.message.id];
  assert.equal(d.deleted, true);
  assert.equal(d.source, null);
  // system messages cannot be forwarded
  const sys = (await so.ok('history', { channelId: ch.acme })).messages.find((mm) => mm.system);
  if (sys) assert.ok((await so.emitAck('message:forward', { id: sys.id, channelId: ch.general })).error);
});

test('composer preferences are validated and synced', async () => {
  const r = await so.ok('messages:prefs', { prefs: { enterSends: false, bogus: 1, linkPreviews: 'no' } });
  assert.equal(r.prefs.enterSends, false);
  assert.equal(r.prefs.linkPreviews, true);
  assert.ok(!('bogus' in r.prefs));
  assert.equal((await so.ok('messages:prefs')).prefs.enterSends, false);
  const again = await sock(owner);
  assert.equal(again.bootstrap.messagePrefs.enterSends, false);
  again.close();
});

test('edit / delete authz', async () => {
  const m = (await sm.ok('message:send', { channelId: ch.acme, text: 'de mario' })).message;
  assert.ok((await sg.emitAck('message:edit', { id: m.id, text: 'hackeado' })).error);
  assert.ok((await sg.emitAck('message:delete', { id: m.id })).error);
  const e = await sm.ok('message:edit', { id: m.id, text: 'de mario (corregido)' });
  assert.equal(e.message.edited, true);
  await so.ok('message:delete', { id: m.id }); // admins can delete
  const h = await sm.ok('history', { channelId: ch.acme });
  assert.ok(!h.messages.some((x) => x.id === m.id));
});
