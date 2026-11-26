// Core building blocks: mention tokens, full-text (tsquery) sanitizing, jobs (retry / dedupe), bots, message pipeline rules.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('./helpers');

let srv; let owner; let ownerId;
test.before(async () => {
  srv = await startServer({ label: 'units' });
  owner = await setupWorkspace(srv.base);
  ownerId = (await me(owner)).id;
});
test.after(async () => { await srv.stop(); });

test('mention tokens', async () => {
  const { mentions } = srv.ctx;
  const p = mentions.parse('Hola <@usr_abc123> y <@usr_abc123|Ana>, mira <#cnv_x1> <!here> <!channel> <!subteam^grp_9z> <@evil"x> <!nope>');
  assert.deepEqual(p.users, ['usr_abc123']);
  assert.deepEqual(p.channels, ['cnv_x1']);
  assert.equal(p.here, true); assert.equal(p.channel, true); assert.equal(p.everyone, false);
  assert.deepEqual(p.groups, ['grp_9z']);
  mentions.registerGroupResolver((g) => (g === 'grp_9z' ? ['usr_g1', 'usr_g2'] : []));
  assert.deepEqual((await mentions.targetUserIds(p)).sort(), ['usr_abc123', 'usr_g1', 'usr_g2']);
  assert.equal(mentions.toPlain('<@usr_abc123> en <#cnv_x1>', { userName: () => 'Ana', channelName: () => 'ventas' }), '@Ana en #ventas');
});

test('full-text query sanitizing never throws on hostile input', async () => {
  const { search, access } = srv.ctx;
  assert.equal(search.toMatch('hola "frase exacta" mundo'), 'hola:* & (frase <-> exacta) & mundo:*');
  assert.equal(search.toMatch('" OR * NEAR( ) AND -x:y | !z <-> (w)'), 'OR:* & NEAR:* & AND:* & x:* & y:* & z:* & w:*', 'tsquery operators never reach the query');
  const u = await access.getUser(ownerId);
  for (const q of ['"', '*', 'a" OR "b', 'NEAR(a b)', '()', '\u0000', 'x'.repeat(5000), 'título:canción']) {
    await assert.doesNotReject(() => search.query(u, q));
  }
});

test('jobs run when due, retry on failure and dedupe by key', async () => {
  const { jobs, db } = srv.ctx;
  const seen = [];
  let fails = 1;
  jobs.define('test.echo', (p) => { seen.push(p.n); });
  jobs.define('test.flaky', () => { if (fails-- > 0) throw new Error('fallo temporal'); seen.push('flaky-ok'); });
  await jobs.schedule('test.echo', Date.now(), { n: 1 });
  await jobs.schedule('test.echo', Date.now() + 60e3, { n: 2 }, { dedupeKey: 'k' });
  await jobs.schedule('test.echo', Date.now(), { n: 3 }, { dedupeKey: 'k' }); // replaces n:2
  await jobs.schedule('test.flaky', Date.now(), {});
  await jobs.tick();
  assert.deepEqual(seen.sort(), [1, 3]);
  const flaky = await db.get("SELECT * FROM jobs WHERE type = 'test.flaky'");
  assert.equal(flaky.status, 'pending'); assert.equal(flaky.attempts, 1); assert.ok(flaky.run_at > Date.now());
  await db.run("UPDATE jobs SET run_at = 0 WHERE type = 'test.flaky'");
  await jobs.tick();
  assert.ok(seen.includes('flaky-ok'));
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM jobs')).n, 0);
  const id = await jobs.schedule('test.echo', Date.now() + 1e6, { n: 4 }, { dedupeKey: 'cancel-me' });
  assert.ok(id);
  assert.equal(await jobs.cancel('cancel-me'), true);
});

test('bots post through the message pipeline and are visible to guests in that channel', async () => {
  const { bots, access, conversations } = srv.ctx;
  const bot = await bots.ensure('buscador', { name: 'Buscador', title: 'Encuentra cosas' });
  assert.equal((await bots.ensure('buscador', { name: 'Buscador' })).id, bot.id, 'idempotent');
  assert.equal((await access.getUser(bot.id)).is_bot, 1);
  const ch = await conversations.createChannel({ name: 'bot-test', type: 'private', createdBy: ownerId });
  const guest = await invitePerson(owner, { role: 'guest', channelIds: [ch.id], name: 'G', email: 'g@x.co' });
  const sg = await connect(srv.base, guest.cookie);
  assert.ok(sg.bootstrap.users.some((u) => u.id === bot.id && u.isBot && u.email === ''));
  const view = await bots.post(bot.id, ch.id, { text: 'Encontré 3 resultados' });
  const got = await sg.waitFor('message:new', (m) => m.id === view.id);
  assert.equal(got.subtype, 'bot_message');
  assert.equal((await new (require('./helpers').Client)(srv.base).post('/api/login', { email: `buscador@bots.bizmerk.invalid`, password: 'x'.repeat(10) })).status, 401, 'bots cannot log in');
  sg.close();
});

test('pipeline rules: empty, too long, posting policy, archived, files from elsewhere, bus events', async () => {
  const { messages, access, conversations, db, bus } = srv.ctx;
  const user = await access.getUser(ownerId);
  const ch = await conversations.createChannel({ name: 'reglas', type: 'public', createdBy: ownerId });
  await assert.rejects(() => messages.createMessage({ user }, { channelId: ch.id, text: '   ' }), /vacío/);
  const long = await messages.createMessage({ user }, { channelId: ch.id, text: 'x'.repeat(50000) });
  assert.equal(long.text.length, 40000);
  const member = await invitePerson(owner, { name: 'Mem', email: 'mem@x.co' });
  const mem = await access.getUserByEmail('mem@x.co');
  await conversations.addMembers(ch, [mem.id]);
  await db.run("UPDATE channels SET posting_policy = 'admins' WHERE id = ?", [ch.id]);
  await assert.rejects(() => messages.createMessage({ user: mem }, { channelId: ch.id, text: 'hola' }), /administradores/);
  assert.ok(await messages.createMessage({ user: mem }, { channelId: ch.id, text: 'respuesta', parentId: long.id }), 'thread replies allowed');
  assert.ok(await messages.createMessage({ user }, { channelId: ch.id, text: 'admin puede' }));
  await db.run('UPDATE channels SET archived = 1 WHERE id = ?', [ch.id]);
  await assert.rejects(() => messages.createMessage({ user }, { channelId: ch.id, text: 'x' }), /archivado/);
  await assert.rejects(() => messages.createMessage({ user }, { channelId: ch.id, text: 'x', files: ['fil_no'] }));
  await db.run('UPDATE channels SET archived = 0 WHERE id = ?', [ch.id]);
  let evt = null;
  const off = bus.on('message.created', (p) => { evt = p; }); // await-ok: bus.on only registers a listener
  await messages.createMessage({ user }, { channelId: ch.id, text: `hola <@${mem.id}> <!here>` });
  off();
  assert.deepEqual(evt.mentions.users, [mem.id]);
  assert.equal(evt.mentions.here, true);
  assert.equal(evt.channel.id, ch.id);
  const s = await connect(srv.base, member.cookie);
  const view = s.bootstrap.channels.find((c) => c.id === ch.id);
  assert.ok(view.mentions >= 1, 'mention badge counts');
  s.close();
  await sleep(10);
});
