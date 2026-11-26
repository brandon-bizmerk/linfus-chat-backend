// Regression tests for the Claude review of threads (cloud/review-msgs).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');

let srv; const sockets = [];
let owner; let so;
const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };

test.before(async () => {
  srv = await startServer({ label: 'threads-review' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('a reply in a thread followed by 100 people does not run queries per follower', async () => {
  const { db, messages } = srv.ctx;
  const chId = (await so.ok('channel:create', { name: 'grupo-grande', isPrivate: true })).id;
  const pub = (await so.ok('channel:create', { name: 'publico-grande', isPrivate: false })).id;
  const now = Date.now();
  const users = [];
  for (let i = 0; i < 100; i++) {
    const id = `usr_tr${i}`;
    users.push(id);
    await db.run("INSERT INTO users (id, email, name, role, created_at) VALUES (?, ?, ?, 'member', ?)", [id, `tr${i}@b.co`, `Persona ${i}`, now]);
    await db.run('INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, ?)', [chId, id, now]);
  }
  const root = await messages.createMessage({ trusted: true }, { channelId: chId, userId: users[0], text: `plan ${users.map((u) => `<@${u}>`).join(' ')}` });
  await messages.createMessage({ trusted: true }, { channelId: chId, userId: users[1], text: 'primera', parentId: root.id });
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM thread_subscriptions WHERE root_id = ? AND following = 1', [root.id])).n, 100);

  // let the coalesced 'threads:summary' timers queued by the first reply (500 ms) run before counting
  await sleep(800);
  let threadQueries = 0;
  const orig = { all: db.all, get: db.get, run: db.run };
  for (const k of Object.keys(orig)) {
    // The coalesced 'threads:summary' (one per person, 500 ms later) is deferred work, not part of handling the reply;
    // with the async pipeline its timers can fire while createMessage is still running, so it is left out of the count.
    db[k] = (...a) => {
      const st = new Error().stack;
      if (/features[\\/]threads[\\/]/.test(st) && !/Timeout\._onTimeout|at summary \(/.test(st)) threadQueries++;
      return orig[k].apply(db, a);
    };
  }
  try {
    await messages.createMessage({ trusted: true }, { channelId: chId, userId: users[2], text: 'segunda', parentId: root.id });
  } finally { Object.assign(db, orig); }
  assert.ok(threadQueries < 40, `threads ran ${threadQueries} queries for one reply (N+1 per follower)`);

  // Same visibility as before: removed members and clients outside a public channel get nothing.
  const outsiderGuest = 'usr_trguest';
  await db.run("INSERT INTO users (id, email, name, role, created_at) VALUES (?, ?, 'Invitada', 'guest', ?)", [outsiderGuest, 'g@tr.co', now]);
  const proot = await messages.createMessage({ trusted: true }, { channelId: pub, userId: users[0], text: 'público' });
  await db.run('INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, ?)', [pub, users[0], now]);
  const ownerId = (await me(owner)).id;
  for (const uid of [ownerId, outsiderGuest]) {
    await db.run(`INSERT INTO thread_subscriptions (user_id, root_id, channel_id, following, reason, last_read_at, created_at, updated_at)
      VALUES (?, ?, ?, 1, 'manual', 0, ?, ?)`, [uid, proot.id, pub, now, now]);
  }
  so.events.length = 0;
  await messages.createMessage({ trusted: true }, { channelId: pub, userId: users[0], text: 'resp', parentId: proot.id });
  const ev = await so.waitFor('thread:unread', (p) => p.rootId === proot.id);
  assert.equal(ev.unread, 1, 'a non-member member following a public thread still gets its unread count');
  const rows = [];
  const origTo = srv.ctx.rt.toUser;
  srv.ctx.rt.toUser = (uid, e, p) => { if (e === 'thread:unread') rows.push(uid); return origTo(uid, e, p); };
  try { await messages.createMessage({ trusted: true }, { channelId: pub, userId: users[0], text: 'resp 2', parentId: proot.id }); } finally { srv.ctx.rt.toUser = origTo; }
  assert.ok(rows.includes(ownerId));
  assert.ok(!rows.includes(outsiderGuest), 'a client outside the public channel gets no thread events');
  void invitePerson;
});
