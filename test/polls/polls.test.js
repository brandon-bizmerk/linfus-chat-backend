// Votaciones: creation, voting rules, realtime, anonymity, results modes, close/reopen (manual + job),
// reminders and authz (guests, non-members, private channels).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');

let srv; const sockets = [];
let owner; let member; let outsider; let guest; let guest2;
let so; let sm; let sx; let sg; let sg2;
let ids = {};
const ch = {};

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const jobsNow = async () => {
  await srv.ctx.db.run("UPDATE jobs SET run_at = ? WHERE status = 'pending'", [Date.now() - 1]);
  await srv.ctx.jobs.tick();
};

test.before(async () => {
  srv = await startServer({ label: 'polls' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  ch.beta = (await so.ok('channel:create', { name: 'cliente-beta', isPrivate: true })).id;
  ch.ventas = (await so.ok('channel:create', { name: 'ventas', isPrivate: false })).id;
  member = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [ch.acme] });
  outsider = await invitePerson(owner, { name: 'Olga', email: 'olga@b.co' });
  guest = await invitePerson(owner, { role: 'guest', channelIds: [ch.acme], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  guest2 = await invitePerson(owner, { role: 'guest', channelIds: [ch.beta], company: 'Beta', name: 'Bruno', email: 'bruno@beta.com' });
  ids = { owner: (await me(owner)).id, member: (await me(member)).id, outsider: (await me(outsider)).id, guest: (await me(guest)).id, guest2: (await me(guest2)).id };
  sm = await sock(member); sx = await sock(outsider); sg = await sock(guest); sg2 = await sock(guest2);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

// poll:create with a retry when the per-user rate limit (10 per 10 s) kicks in during the test run.
async function createPoll(s, data) {
  for (let i = 0; i < 4; i++) {
    const r = await s.emitAck('poll:create', data);
    if (r && r.code === 'rate_limited') { await sleep(10500); continue; } // sliding window: wait it out
    if (r && r.error) throw new Error(r.error);
    return r;
  }
  throw new Error('rate limited');
}

const basePoll = (extra = {}) => ({
  channelId: ch.acme, question: '¿Qué día hacemos la reunión?',
  options: [{ label: 'Lunes', emoji: '🌙' }, { label: 'Martes' }, { label: 'Miércoles' }], ...extra,
});

test('validation: question, 2..20 options, duplicates, past dates', async () => {
  assert.match((await so.emitAck('poll:create', basePoll({ question: '' }))).error, /pregunta/);
  assert.match((await so.emitAck('poll:create', basePoll({ options: ['Solo una'] }))).error, /dos opciones/);
  assert.match((await so.emitAck('poll:create', basePoll({ options: ['A', 'a'] }))).error, /repetida/);
  const many = Array.from({ length: 21 }, (_, i) => `Opción ${i + 1}`);
  assert.match((await so.emitAck('poll:create', basePoll({ options: many }))).error, /Máximo 20/);
  assert.match((await so.emitAck('poll:create', basePoll({ closesAt: Date.now() - 1000 }))).error, /futuro/);
  assert.match((await so.emitAck('poll:create', basePoll({ options: [{ label: 'A', emoji: '<x>' }, 'B'] }))).error, /Emoji/);
});

test('creates a poll message with a poll block; realtime vote updates reach every member', async () => {
  const r = await createPoll(sm, basePoll());
  assert.equal(r.poll.question, '¿Qué día hacemos la reunión?');
  assert.equal(r.poll.options.length, 3);
  assert.equal(r.poll.options[0].emoji, '🌙');
  assert.deepEqual(r.message.blocks, [{ type: 'poll', pollId: r.poll.id }]);
  assert.equal(r.poll.messageId, r.message.id);
  await sg.waitFor('message:new', (m) => m.id === r.message.id);

  const opt = r.poll.options[1].id;
  const v = await sg.ok('poll:vote', { id: r.poll.id, optionId: opt });
  assert.deepEqual(v.poll.mine, [opt]);
  const upd = await so.waitFor('poll:updated', (p) => p.id === r.poll.id && p.totalVotes === 1);
  assert.equal(upd.options[1].count, 1);
  assert.deepEqual(upd.options[1].voters, [ids.guest]);
  assert.equal(upd.mine, undefined, 'broadcast has no per-user fields');

  // single choice: voting another option moves the vote
  const opt2 = r.poll.options[2].id;
  const v2 = await sg.ok('poll:vote', { id: r.poll.id, optionId: opt2 });
  assert.deepEqual(v2.poll.mine, [opt2]);
  assert.equal(v2.poll.totalVotes, 1);
  // same option again = remove
  const v3 = await sg.ok('poll:vote', { id: r.poll.id, optionId: opt2 });
  assert.deepEqual(v3.poll.mine, []);
  assert.equal(v3.poll.totalVotes, 0);
  // cambiar voto (clear)
  await sg.ok('poll:vote', { id: r.poll.id, optionId: opt });
  const c = await sg.ok('poll:clear', { id: r.poll.id });
  assert.deepEqual(c.poll.mine, []);
});

test('multi choice with max N', async () => {
  const r = await createPoll(so, basePoll({ multi: true, maxChoices: 2 }));
  assert.equal(r.poll.maxChoices, 2);
  const [a, b, c] = r.poll.options.map((o) => o.id);
  await sm.ok('poll:vote', { id: r.poll.id, optionId: a });
  await sm.ok('poll:vote', { id: r.poll.id, optionId: b });
  assert.match((await sm.emitAck('poll:vote', { id: r.poll.id, optionId: c })).error, /máximo 2/);
  const g = await sm.ok('polls:get', { ids: [r.poll.id] });
  assert.deepEqual(g.polls[0].mine.sort(), [a, b].sort());
  assert.equal(g.polls[0].voterCount, 1);
  assert.equal(g.polls[0].totalVotes, 2);
});

test('anonymous polls never send voter identities to anyone (not even the creator)', async () => {
  const r = await createPoll(so, basePoll({ anonymous: true }));
  const opt = r.poll.options[0].id;
  await sm.ok('poll:vote', { id: r.poll.id, optionId: opt });
  await sg.ok('poll:vote', { id: r.poll.id, optionId: opt });
  const upd = await so.waitFor('poll:updated', (p) => p.id === r.poll.id && p.totalVotes === 2);
  assert.equal(upd.options[0].voters, null);
  const g = await so.ok('polls:get', { ids: [r.poll.id] });
  assert.equal(g.polls[0].options[0].voters, null);
  assert.deepEqual(g.polls[0].mine, []);
  const mineG = await sg.ok('polls:get', { ids: [r.poll.id] });
  assert.deepEqual(mineG.polls[0].mine, [opt], 'voters still know their own vote');
  for (const e of [...so.events, ...sg.events, ...sm.events].filter((x) => x.ev === 'poll:updated' && x.payload.id === r.poll.id)) {
    assert.ok(!JSON.stringify(e.payload).includes(ids.member), 'no voter id in broadcast');
    assert.ok(!JSON.stringify(e.payload).includes(ids.guest), 'no voter id in broadcast');
  }
  const csv = await owner.get(`/api/polls/${r.poll.id}/export.csv`);
  assert.equal(csv.status, 200);
  assert.ok(!csv.text.includes('Mario') && !csv.text.includes('Carla'));
  assert.match(csv.text, /Lunes,2,100 %/);
});

test('results hidden until close ("closed" mode) and creator-only mode', async () => {
  const r = await createPoll(sm, basePoll({ resultsMode: 'closed' }));
  const opt = r.poll.options[0].id;
  const v = await sg.ok('poll:vote', { id: r.poll.id, optionId: opt });
  assert.equal(v.poll.resultsVisible, false);
  assert.equal(v.poll.options[0].count, null);
  assert.equal(v.poll.voterCount, 1);
  assert.equal((await guest.get(`/api/polls/${r.poll.id}/export.csv`)).status, 403);
  await sm.ok('poll:close', { id: r.poll.id });
  const after = await sg.ok('polls:get', { ids: [r.poll.id] });
  assert.equal(after.polls[0].closed, true);
  assert.equal(after.polls[0].options[0].count, 1);

  const r2 = await createPoll(sm, basePoll({ resultsMode: 'creator' }));
  await sg.ok('poll:vote', { id: r2.poll.id, optionId: r2.poll.options[1].id });
  const forGuest = (await sg.ok('polls:get', { ids: [r2.poll.id] })).polls[0];
  const forCreator = (await sm.ok('polls:get', { ids: [r2.poll.id] })).polls[0];
  assert.equal(forGuest.options[1].count, null);
  assert.equal(forCreator.options[1].count, 1);
  const creatorPush = await sm.waitFor('poll:updated', (p) => p.id === r2.poll.id && p.totalVotes === 1);
  assert.equal(creatorPush.resultsVisible, true);
  await sleep(100);
  assert.ok(!sg.events.some((e) => e.ev === 'poll:updated' && e.payload.id === r2.poll.id && e.payload.totalVotes !== null), 'guest never receives live counts');
});

test('close / reopen: only creator or admin; closed polls reject votes; bot notice posted in thread', async () => {
  const r = await createPoll(sm, basePoll());
  await sm.ok('poll:vote', { id: r.poll.id, optionId: r.poll.options[0].id });
  assert.match((await sg.emitAck('poll:close', { id: r.poll.id })).error, /Solo quien creó/);
  const closed = await so.ok('poll:close', { id: r.poll.id }); // owner = admin
  assert.equal(closed.poll.closed, true);
  assert.match((await sg.emitAck('poll:vote', { id: r.poll.id, optionId: r.poll.options[0].id })).error, /cerrada/);
  const notice = await sg.waitFor('message:new', (m) => m.parentId === r.message.id && /cerró la votación/.test(m.text));
  assert.match(notice.text, /Ganó \*Lunes\*/);
  const re = await sm.ok('poll:reopen', { id: r.poll.id });
  assert.equal(re.poll.closed, false);
  await sg.ok('poll:vote', { id: r.poll.id, optionId: r.poll.options[1].id });
});

test('auto-close via jobs at the closing time', async () => {
  const r = await createPoll(sm, basePoll({ closesAt: Date.now() + 3600e3 }));
  assert.ok(await srv.ctx.db.get('SELECT 1 AS x FROM jobs WHERE dedupe_key = ?', [`poll-close:${r.poll.id}`]));
  await srv.ctx.db.run('UPDATE polls SET closes_at = ? WHERE id = ?', [Date.now() - 1, r.poll.id]);
  await jobsNow();
  const p = await srv.ctx.db.get('SELECT closed_at FROM polls WHERE id = ?', [r.poll.id]);
  assert.ok(p.closed_at, 'closed by job');
  await sm.waitFor('message:new', (m) => m.parentId === r.message.id && /automáticamente/.test(m.text));
});

test('allow others to add options', async () => {
  const locked = await createPoll(sm, basePoll());
  assert.match((await sg.emitAck('poll:addOption', { id: locked.poll.id, label: 'Jueves' })).error, /no se pueden agregar/);
  const r = await createPoll(sm, basePoll({ allowAdd: true }));
  const a = await sg.ok('poll:addOption', { id: r.poll.id, label: 'Jueves', emoji: '🍕' });
  assert.equal(a.poll.options.length, 4);
  assert.equal(a.poll.options[3].addedBy, ids.guest);
  assert.match((await sg.emitAck('poll:addOption', { id: r.poll.id, label: 'jueves' })).error, /ya existe/);
});

test('authz: non-members and other guests cannot see or vote; public-channel polls are members-only too', async () => {
  const r = await createPoll(sm, basePoll());
  for (const s of [sx, sg2]) {
    const g = await s.ok('polls:get', { ids: [r.poll.id] });
    assert.deepEqual(g.polls, [], 'invisible poll skipped');
    assert.ok((await s.emitAck('poll:vote', { id: r.poll.id, optionId: r.poll.options[0].id })).error);
    assert.ok((await s.emitAck('poll:close', { id: r.poll.id })).error);
    assert.ok((await s.emitAck('poll:remind', { id: r.poll.id })).error);
  }
  assert.equal((await outsider.get(`/api/polls/${r.poll.id}/export.csv`)).status, 404);
  assert.equal((await guest2.get(`/api/polls/${r.poll.id}/export.csv`)).status, 404);
  assert.ok(!sx.events.some((e) => e.ev === 'poll:updated' && e.payload.id === r.poll.id));
  assert.ok(!sg2.events.some((e) => e.ev.startsWith('poll') && e.payload && e.payload.id === r.poll.id));
  // guest cannot create polls outside its channels
  assert.ok((await sg.emitAck('poll:create', basePoll({ channelId: ch.general }))).error);
  // public channel: a non-member previewing it does not get the poll (members-only) and cannot vote
  const pub = await createPoll(so, basePoll({ channelId: ch.ventas }));
  assert.deepEqual((await sx.ok('polls:get', { ids: [pub.poll.id] })).polls, [], 'previewers never get the poll');
  assert.ok((await sx.emitAck('poll:vote', { id: pub.poll.id, optionId: pub.poll.options[0].id })).error);
  await sx.ok('channel:join', { channelId: ch.ventas });
  const seen = await sx.ok('polls:get', { ids: [pub.poll.id] });
  assert.equal(seen.polls.length, 1, 'visible once a member');
  assert.equal(seen.polls[0].canVote, true);
  await sx.ok('channel:leave', { channelId: ch.ventas });
  assert.deepEqual((await sg.ok('polls:get', { ids: [pub.poll.id] })).polls, [], 'guest never sees public channel polls');
});

test('remind non-voters: DM from Bizmerk Bot with the poll card, cooldown, members only', async () => {
  const r = await createPoll(sm, basePoll());
  await sg.ok('poll:vote', { id: r.poll.id, optionId: r.poll.options[0].id });
  const rr = await sm.ok('poll:remind', { id: r.poll.id });
  const expected = (await srv.ctx.db.all("SELECT u.id FROM channel_members cm JOIN users u ON u.id = cm.user_id WHERE cm.channel_id = ? AND u.is_bot = 0 AND u.id NOT IN (?, ?)", [ch.acme, ids.member, ids.guest])).length;
  assert.equal(rr.count, expected);
  assert.match((await sm.emitAck('poll:remind', { id: r.poll.id })).error, /hace poco/);
  await jobsNow();
  const bot = await srv.ctx.db.get("SELECT id FROM users WHERE bot_key = 'bizmerk'");
  assert.ok(bot, 'Bizmerk Bot exists');
  const dms = await srv.ctx.db.all("SELECT m.channel_id, m.blocks FROM messages m WHERE m.user_id = ? AND m.blocks LIKE ?", [bot.id, `%${r.poll.id}%`]);
  const recipients = new Set();
  for (const d of dms) for (const x of await srv.ctx.db.all('SELECT user_id FROM channel_members WHERE channel_id = ?', [d.channel_id])) recipients.add(x.user_id);
  assert.ok(!recipients.has(ids.guest), 'voters are not reminded');
  assert.ok(!recipients.has(ids.outsider) && !recipients.has(ids.guest2), 'only channel members');
  // the reminded person can vote from the DM card (same poll, same authz)
});

test('deleting the poll message deletes the poll', async () => {
  const r = await createPoll(sm, basePoll());
  await sm.ok('message:delete', { id: r.message.id });
  await sleep(50);
  assert.equal(await srv.ctx.db.get('SELECT 1 AS x FROM polls WHERE id = ?', [r.poll.id]), undefined);
  assert.deepEqual((await sm.ok('polls:get', { ids: [r.poll.id] })).polls, []);
});

test('polls:list only returns what the user can see', async () => {
  const listG2 = await sg2.ok('polls:list', {});
  assert.ok(listG2.items.every((i) => i.kind !== 'poll' || i.channelId === ch.beta));
  const listG = await sg.ok('polls:list', {});
  assert.ok(listG.items.length > 0);
  assert.ok(listG.items.every((i) => i.kind !== 'poll' || i.channelId === ch.acme));
});

test('CSV export of a public poll lists voters (formula-safe)', async () => {
  const r = await createPoll(sm, basePoll({ options: ['=HYPERLINK("x")', 'Normal'] }));
  await sg.ok('poll:vote', { id: r.poll.id, optionId: r.poll.options[0].id });
  const csv = await member.get(`/api/polls/${r.poll.id}/export.csv`);
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-disposition'), /attachment; filename="votacion-/);
  assert.match(csv.text, /"'=HYPERLINK\(""x""\)"/);
  assert.match(csv.text, /Carla/);
  const asGuest = await guest.get(`/api/polls/${r.poll.id}/export.csv`);
  assert.equal(asGuest.status, 200);
  assert.ok(!asGuest.text.includes('mario@b.co'), 'guests never get emails');
});

test('named voters only include current members of the conversation', async () => {
  const r = await createPoll(so, basePoll());
  await sm.ok('poll:vote', { id: r.poll.id, optionId: r.poll.options[0].id });
  await so.ok('channel:leave', { channelId: ch.acme }).catch(() => {});
  const g = (await sg.ok('polls:get', { ids: [r.poll.id] })).polls[0];
  assert.equal(g.options[0].count, 1);
  assert.deepEqual(g.options[0].voters, [ids.member]);
});
