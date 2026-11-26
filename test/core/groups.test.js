// Group DMs up to 100 people (incl. yourself), DM reuse, and smooth realtime fan-out with 100 people online.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { startServer, connect, setupWorkspace, me, sleep } = require('./helpers');

let srv; let owner; let ownerId; const sockets = [];
const people = []; // {id, cookie}

test.before(async () => {
  srv = await startServer({ label: 'groups' });
  owner = await setupWorkspace(srv.base);
  ownerId = (await me(owner)).id;
  const { db, util, auth } = srv.ctx;
  const pw = auth.hashPw('clave-segura-9');
  await db.tx(async () => {
    for (let i = 0; i < 105; i++) {
      const id = util.newId('usr');
      const token = crypto.randomBytes(32).toString('hex');
      await db.run("INSERT INTO users (id, email, name, role, pw_hash, created_at) VALUES (?, ?, ?, 'member', ?, ?)", [id, `p${i}@bizmerk.co`, `Persona ${i}`, pw, Date.now()]);
      await db.run('INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at) VALUES (?, ?, ?, ?)', [util.sha256(token), id, Date.now(), Date.now()]);
      people.push({ id, cookie: `nexo_session=${token}` });
    }
  });
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('group DM with exactly 100 people is created; 101 is rejected; same people reuse it', async () => {
  const so = await connect(srv.base, owner.cookie);
  sockets.push(so);
  const ninetyNine = people.slice(0, 99).map((p) => p.id);
  const g = await so.ok('dm:open', { userIds: ninetyNine });
  assert.equal(g.channel.type, 'group');
  assert.equal(g.channel.memberCount, 100);
  const again = await so.ok('dm:open', { userIds: [...ninetyNine].reverse() });
  assert.equal(again.id, g.id, 'same set of people -> same conversation');
  const tooMany = await so.emitAck('dm:open', { userIds: people.slice(0, 100).map((p) => p.id) });
  assert.match(tooMany.error, /100/);
  const small = await so.ok('dm:open', { userIds: people.slice(0, 2).map((p) => p.id) });
  assert.equal(small.channel.type, 'group');
  assert.notEqual(small.id, g.id);
  const one = await so.ok('dm:open', { userIds: [people[0].id] });
  assert.equal(one.channel.type, 'dm');
  const self = await so.ok('dm:open', { userIds: [] });
  assert.equal(self.channel.type, 'dm');
  assert.deepEqual(self.channel.members, [ownerId]);
  assert.ok((await so.emitAck('dm:open', { userIds: ['usr_noexiste'] })).error);
  assert.ok((await so.emitAck('channel:add', { channelId: g.id, userIds: [people[100].id] })).error, 'cannot add people to a group DM');
  assert.ok((await so.emitAck('channel:leave', { channelId: one.id })).error, 'a 1:1 DM cannot be left, only closed');
});

test('100 people online in a group: every one gets the message fast, presence is batched, typing throttled', async () => {
  const so = sockets[0];
  const g = await so.ok('dm:open', { userIds: people.slice(0, 99).map((p) => p.id) });
  const clients = await Promise.all(people.slice(0, 99).map((p) => connect(srv.base, p.cookie)));
  sockets.push(...clients);
  const t0 = Date.now();
  const waits = clients.map((c) => c.waitFor('message:new', (m) => m.channelId === g.id && m.text === 'hola a los 100', 8000));
  await so.ok('message:send', { channelId: g.id, text: 'hola a los 100' });
  await Promise.all(waits);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 3000, `fan-out took ${elapsed}ms`);

  // presence arrives batched (one presence:batch carrying many users), not 99 separate bursts per client
  await sleep(2300);
  const batches = so.events.filter((e) => e.ev === 'presence:batch');
  const reported = new Set(batches.flatMap((b) => b.payload.map((c) => c.userId)));
  assert.ok(reported.size >= 99, `presence for ${reported.size}`);
  // one flush every 2 s: on a loaded machine the 99 connections may span a few flushes, but each batch carries many people
  assert.ok(batches.length <= 5 || reported.size / batches.length >= 10, `${batches.length} presence batches for ${reported.size} people`);

  // typing: 20 rapid keystrokes -> at most a couple of relays
  for (let i = 0; i < 20; i++) clients[0].emit('typing', { channelId: g.id });
  await sleep(400);
  const typ = clients[1].events.filter((e) => e.ev === 'typing' && e.payload.channelId === g.id);
  assert.ok(typ.length >= 1 && typ.length <= 2, `typing relays ${typ.length}`);

  // the group history is readable by every member, not by outsiders
  const outsider = await connect(srv.base, people[104].cookie);
  sockets.push(outsider);
  assert.ok((await outsider.emitAck('history', { channelId: g.id })).error);
  const h = await clients[50].ok('history', { channelId: g.id });
  assert.ok(h.messages.some((m) => m.text === 'hola a los 100'));
});
