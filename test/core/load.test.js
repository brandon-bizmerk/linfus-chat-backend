// Load: 100 people online in a 100-member channel AND a 100-person group. Bursts of messages + typing + presence.
// Every member gets every message exactly once, latencies stay low, and nothing reaches people outside the
// conversation (a member who is not in it, a client/guest of another channel). Numbers go to the test diagnostics.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { startServer, connect, setupWorkspace, invitePerson, sleep } = require('./helpers');

const N = 100; // people in the channel and in the group (owner included)
let srv; let owner; let so; const sockets = [];
const people = []; // {id, cookie}

test.before(async () => {
  srv = await startServer({ label: 'load' });
  owner = await setupWorkspace(srv.base);
  so = await connect(srv.base, owner.cookie); sockets.push(so);
  const { db, util, auth } = srv.ctx;
  const pw = auth.hashPw('clave-segura-9');
  await db.tx(async () => {
    for (let i = 0; i < N; i++) { // N-1 for the conversations + 1 outsider
      const id = util.newId('usr');
      const token = crypto.randomBytes(32).toString('hex');
      await db.run("INSERT INTO users (id, email, name, role, pw_hash, created_at) VALUES (?, ?, ?, 'member', ?, ?)", [id, `carga${i}@bizmerk.co`, `Carga ${i}`, pw, Date.now()]);
      await db.run('INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at) VALUES (?, ?, ?, ?)', [util.sha256(token), id, Date.now(), Date.now()]);
      people.push({ id, cookie: `nexo_session=${token}` });
    }
  });
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

const pct = (arr, p) => { const a = [...arr].sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))]; };

test(`${N} online in a ${N}-member channel and a ${N}-person group: complete, fast, private`, { timeout: 120e3 }, async (t) => {
  const inside = people.slice(0, N - 1);
  const outsiderP = people[N - 1];
  // conversations
  const ch = await so.ok('channel:create', { name: 'carga-100', isPrivate: false });
  await so.ok('channel:add', { channelId: ch.id, userIds: inside.map((p) => p.id) });
  const g = await so.ok('dm:open', { userIds: inside.map((p) => p.id) });
  assert.equal((await srv.ctx.db.get('SELECT COUNT(*) AS n FROM channel_members WHERE channel_id = ?', [ch.id])).n, N);
  assert.equal((await srv.ctx.db.get('SELECT COUNT(*) AS n FROM channel_members WHERE channel_id = ?', [g.id])).n, N);
  // a client (guest) in another private channel, and a member who is in neither conversation
  const priv = await so.ok('channel:create', { name: 'cliente-carga', isPrivate: true });
  const guest = await invitePerson(owner, { role: 'guest', channelIds: [priv.id], company: 'ACME', name: 'Cliente Carga', email: 'cliente@carga.co' });

  const t0 = Date.now();
  const members = await Promise.all(inside.map((p) => connect(srv.base, p.cookie)));
  sockets.push(...members);
  const outsider = await connect(srv.base, outsiderP.cookie); sockets.push(outsider);
  const sg = await connect(srv.base, guest.cookie); sockets.push(sg);
  t.diagnostic(`connect ${members.length + 2} sockets: ${Date.now() - t0} ms`);

  // receivers: count each message per receiver + latency
  const all = [so, ...members];
  const seen = all.map(() => new Map());
  const lat = [];
  all.forEach((s, i) => s.on('message:new', (m) => {
    const k = /^carga (\d+) (\d+)$/.exec(m.text || '');
    if (!k) return;
    seen[i].set(m.id, (seen[i].get(m.id) || 0) + 1);
    lat.push(Date.now() - Number(k[2]));
  }));

  // burst: 20 senders x 5 messages, alternating channel / group, with typing before each
  const senders = members.slice(0, 20);
  const ids = [];
  const loopLag = []; let last = Date.now();
  const lagTimer = setInterval(() => { const now = Date.now(); loopLag.push(now - last - 20); last = now; }, 20);
  const tb = Date.now();
  await Promise.all(senders.map(async (s, si) => {
    for (let k = 0; k < 5; k++) {
      const target = (si + k) % 2 ? ch.id : g.id;
      s.emit('typing', { channelId: target });
      const r = await s.ok('message:send', { channelId: target, text: `carga ${si * 5 + k} ${Date.now()}` });
      ids.push((r.message || r).id);
    }
  }));
  const total = ids.length;
  // wait until every receiver has every message (or time out)
  const deadline = Date.now() + 30e3;
  while (Date.now() < deadline && seen.some((m) => m.size < total)) await sleep(50);
  clearInterval(lagTimer);
  const burstMs = Date.now() - tb;

  const missing = seen.reduce((n, m) => n + (total - m.size), 0);
  const dupes = seen.reduce((n, m) => n + [...m.values()].filter((c) => c > 1).length, 0);
  t.diagnostic(`messages: ${total} sent, ${total * all.length} deliveries expected, missing ${missing}, duplicated ${dupes}, burst ${burstMs} ms`);
  t.diagnostic(`latency ms: p50 ${pct(lat, 50)} p95 ${pct(lat, 95)} p99 ${pct(lat, 99)} max ${Math.max(...lat)}`);
  t.diagnostic(`event loop lag ms: p95 ${pct(loopLag, 95)} max ${Math.max(...loopLag)}`);
  assert.equal(missing, 0, 'every member got every message');
  assert.equal(dupes, 0, 'exactly once');
  assert.ok(pct(lat, 95) < 2000, `p95 ${pct(lat, 95)} ms`);
  assert.ok(Math.max(...loopLag) < 1000, `event loop stall ${Math.max(...loopLag)} ms`);

  // typing relays reached members, throttled to one per sender/conversation per 2 s window (the burst can take
  // longer than one window on a busy machine, so the bound follows the measured burst duration)
  await sleep(300);
  const typ = members[50].events.filter((e) => e.ev === 'typing' && [ch.id, g.id].includes(e.payload.channelId));
  const perPair = new Map();
  for (const e of typ) { const k = `${e.payload.userId}|${e.payload.channelId}`; perPair.set(k, (perPair.get(k) || 0) + 1); }
  const maxPerPair = 1 + Math.floor(burstMs / 2000);
  t.diagnostic(`typing relays: ${typ.length} (max ${Math.max(0, ...perPair.values())} per sender/conversation, allowed ${maxPerPair})`);
  assert.ok(typ.length >= 1, 'typing relays reached members');
  assert.ok(typ.length <= senders.length * 5, `typing relays ${typ.length}`);
  assert.ok(Math.max(0, ...perPair.values()) <= maxPerPair, `throttle: ${JSON.stringify([...perPair.values()])} > ${maxPerPair}`);

  // privacy: neither the outsider member nor the client got anything from these conversations
  for (const [who, s] of [['outsider', outsider], ['guest', sg]]) {
    const leaked = s.events.filter((e) => {
      const p = e.payload || {};
      return [ch.id, g.id].includes(p.channelId) || [ch.id, g.id].includes(p.id) || (p.message && [ch.id, g.id].includes(p.message.channelId));
    });
    assert.deepEqual(leaked.map((e) => e.ev), [], `${who} received events of the conversations`);
  }
  // the client only hears presence of people it can see (its channel peers + built-in bots)
  await sleep(2300);
  const visible = new Set(await srv.ctx.access.visibleUserIds(await srv.ctx.access.getUserByEmail('cliente@carga.co')));
  const heard = sg.events.filter((e) => e.ev === 'presence:batch').flatMap((e) => e.payload.map((x) => x.userId));
  const leakedPresence = heard.filter((id) => !visible.has(id));
  assert.deepEqual(leakedPresence, [], 'presence only for people the client can see');
  // unread counts: a member who did not read sees all channel/group messages as unread, the outsider sees none
  const boot = await connect(srv.base, inside[60].cookie); sockets.push(boot); // #60 never sent nor read anything
  const unread = (id) => (boot.bootstrap.channels.find((c) => c.id === id) || {}).unread || 0;
  assert.equal(unread(ch.id) + unread(g.id), total, 'unread counts');
  assert.ok(!outsider.bootstrap.channels.some((c) => c.id === g.id), 'the group is not in the outsider sidebar');
});
