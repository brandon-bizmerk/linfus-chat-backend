// Huddles: start/join/leave lifecycle, the huddle message card, signaling relay, invitations & ringing, reconnect,
// limits (12 with video, 25 total) and privacy (only members of the conversation; guests only in their channels).
process.env.HUDDLE_GRACE_MS = '1200';
process.env.HUDDLE_RING_MS = '1500';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');

let srv; const sockets = [];
let owner; let member; let outsider; let guest; let guest2;
let so; let sm; let sx; let sg; let sg2;
let ids = {};
const ch = {};

const sock = async (c) => { const s = await connect(srv.base, c.cookie ?? c); sockets.push(s); return s; };
const noEvent = (s, ev, pred = () => true) => !s.events.some((e) => e.ev === ev && pred(e.payload));
const clear = (...ss) => ss.forEach((s) => { s.events.length = 0; });

test.before(async () => {
  srv = await startServer({ label: 'huddles' });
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

test('starting a huddle posts the "Huddle iniciado" card, notifies only members and returns ICE servers', async () => {
  clear(so, sm, sx, sg, sg2);
  const r = await so.ok('huddle:join', { channelId: ch.acme });
  assert.equal(r.created, true);
  assert.equal(r.huddle.channelId, ch.acme);
  assert.deepEqual(r.huddle.participants.map((p) => p.userId), [ids.owner]);
  assert.ok(r.nonce && r.huddle.participants[0].nonce === r.nonce);
  assert.ok(r.iceServers.some((s) => [].concat(s.urls).includes('stun:stun.l.google.com:19302')));
  assert.deepEqual(r.limits, { video: 12, participants: 25 });

  const card = await sm.waitFor('message:new', (m) => m.channelId === ch.acme && m.subtype === 'huddle');
  assert.equal(card.text, 'Huddle iniciado');
  assert.equal(card.userId, ids.owner);
  assert.equal(card.huddle.active, true);
  assert.equal(card.huddle.id, r.huddle.id);
  assert.equal(r.huddle.messageId, card.id);
  await sg.waitFor('huddle:update', (h) => h.channelId === ch.acme);
  await sm.waitFor('huddle:update', (h) => h.channelId === ch.acme);
  await sleep(150);
  assert.ok(noEvent(sx, 'huddle:update'), 'outsider (not in the private channel) learns nothing');
  assert.ok(noEvent(sg2, 'huddle:update'), 'other client guest learns nothing');
  assert.ok(noEvent(sx, 'message:new', (m) => m.channelId === ch.acme));

  // late connections get the live huddle in bootstrap (members only) and in the channel view
  const late = await sock(member);
  assert.equal(late.bootstrap.huddles.length, 1);
  assert.equal(late.bootstrap.channels.find((c) => c.id === ch.acme).huddle.id, r.huddle.id);
  const lateOut = await sock(outsider);
  assert.deepEqual(lateOut.bootstrap.huddles, []);
  late.close(); lateOut.close();

  // history shows the active card
  const hist = await sm.ok('history', { channelId: ch.acme });
  assert.equal(hist.messages.find((m) => m.id === card.id).huddle.active, true);
});

test('only members can join / get / invite; guests only in their own channels', async () => {
  for (const [s, c] of [[sx, ch.acme], [sg2, ch.acme], [sg, ch.general], [sg, ch.ventas], [sx, ch.beta]]) {
    const r = await s.emitAck('huddle:join', { channelId: c });
    assert.ok(r.error, 'join must be denied');
    assert.ok((await s.emitAck('huddle:get', { channelId: c })).error);
  }
  // public channel non-member (not a guest) still cannot join without joining the channel
  assert.ok((await sx.emitAck('huddle:join', { channelId: ch.ventas })).error);
  const list = await sg2.ok('huddle:list');
  assert.deepEqual(list.huddles, []);
  assert.ok((await sg2.emitAck('huddle:signal', { to: ids.owner, data: { candidate: null } })).error);
  assert.ok((await sg2.emitAck('huddle:reaction', { emoji: '🎉' })).error);
  assert.ok((await sx.emitAck('huddle:invite', { channelId: ch.acme, userIds: [ids.outsider] })).error);
  // guest in its own channel can join
  const r = await sg.ok('huddle:join', { channelId: ch.acme });
  assert.deepEqual(r.huddle.participants.map((p) => p.userId).sort(), [ids.owner, ids.guest].sort());
  const g = await sg.ok('huddle:get', { channelId: ch.acme });
  assert.equal(g.huddle.count, 2);
});

test('signaling is relayed only between participants of the same huddle, validated and nonce-checked', async () => {
  clear(so, sg, sm);
  const hv = (await so.ok('huddle:get', { channelId: ch.acme })).huddle;
  const gNonce = hv.participants.find((p) => p.userId === ids.guest).nonce;
  const oNonce = hv.participants.find((p) => p.userId === ids.owner).nonce;
  await so.ok('huddle:signal', { to: ids.guest, nonce: gNonce, data: { description: { type: 'offer', sdp: 'v=0\r\n' } } });
  const sig = await sg.waitFor('huddle:signal');
  assert.equal(sig.from, ids.owner);
  assert.equal(sig.fromNonce, oNonce);
  assert.equal(sig.channelId, ch.acme);
  assert.deepEqual(sig.data, { description: { type: 'offer', sdp: 'v=0\r\n' } });
  await sg.ok('huddle:signal', { to: ids.owner, data: { candidate: { candidate: 'candidate:1 1 udp 1 1.2.3.4 5 typ host', sdpMid: '0', sdpMLineIndex: 0, extra: 'x' } } });
  const c = await so.waitFor('huddle:signal');
  assert.deepEqual(Object.keys(c.data.candidate).sort(), ['candidate', 'sdpMLineIndex', 'sdpMid', 'usernameFragment']);
  // stale nonce is dropped silently
  const stale = await so.ok('huddle:signal', { to: ids.guest, nonce: 'viejo', data: { candidate: null } });
  assert.equal(stale.stale, true);
  // invalid payloads
  assert.ok((await so.emitAck('huddle:signal', { to: ids.guest, data: { description: { type: 'hack', sdp: 'x' } } })).error);
  assert.ok((await so.emitAck('huddle:signal', { to: ids.guest, data: { description: { type: 'offer', sdp: 'x'.repeat(70000) } } })).error);
  assert.ok((await so.emitAck('huddle:signal', { to: ids.guest, data: 'nope' })).error);
  // target not in the huddle (member of the channel but not joined)
  assert.ok((await so.emitAck('huddle:signal', { to: ids.member, data: { candidate: null } })).error);
  // member of the channel who has not joined cannot signal
  assert.ok((await sm.emitAck('huddle:signal', { to: ids.owner, data: { candidate: null } })).error);
  await sleep(100);
  assert.ok(noEvent(sm, 'huddle:signal'));
});

test('media state and floating reactions reach participants; reactions are validated', async () => {
  clear(so, sg, sm);
  const r = await sg.ok('huddle:state', { muted: true, video: true });
  const me2 = r.huddle.participants.find((p) => p.userId === ids.guest);
  assert.equal(me2.muted, true);
  assert.equal(me2.video, true);
  await sm.waitFor('huddle:update', (h) => h.participants.some((p) => p.userId === ids.guest && p.muted));
  await sg.ok('huddle:reaction', { emoji: '👏' });
  const re = await so.waitFor('huddle:reaction');
  assert.deepEqual([re.userId, re.emoji, re.channelId], [ids.guest, '👏', ch.acme]);
  await sleep(100);
  assert.ok(noEvent(sm, 'huddle:reaction'), 'channel members outside the huddle do not get reactions');
  assert.ok((await sg.emitAck('huddle:reaction', { emoji: '<script>' })).error);
  await sg.ok('huddle:state', { muted: false, video: false });
});

test('chat during the huddle goes to the thread under the huddle message', async () => {
  const hv = (await so.ok('huddle:get', { channelId: ch.acme })).huddle;
  const reply = await sg.ok('message:send', { channelId: ch.acme, parentId: hv.messageId, text: 'hola desde el huddle' });
  assert.equal((reply.message || reply).parentId || hv.messageId, hv.messageId);
  const t = await so.ok('thread', { parentId: hv.messageId });
  assert.ok(t.replies.some((m) => m.text === 'hola desde el huddle'));
});

test('invite rings members (not outsiders); decline notifies the inviter; ring times out', async () => {
  clear(so, sm, sx);
  assert.ok((await so.emitAck('huddle:invite', { channelId: ch.acme, userIds: [ids.outsider] })).error, 'cannot ring people outside the conversation');
  const inv = await so.ok('huddle:invite', { channelId: ch.acme, userIds: [ids.member, ids.outsider] });
  assert.deepEqual(inv.invited, [ids.member]);
  const ringEv = await sm.waitFor('huddle:ring');
  assert.equal(ringEv.channelId, ch.acme);
  assert.equal(ringEv.fromUserId, ids.owner);
  await sleep(50);
  assert.ok(noEvent(sx, 'huddle:ring'));
  await sm.ok('huddle:decline', { channelId: ch.acme });
  await sm.waitFor('huddle:ring:stop', (p) => p.reason === 'declined');
  const d = await so.waitFor('huddle:declined');
  assert.equal(d.userId, ids.member);
  // ring again and let it time out
  clear(sm);
  await so.ok('huddle:invite', { channelId: ch.acme, userIds: [ids.member] });
  await sm.waitFor('huddle:ring');
  await sm.waitFor('huddle:ring:stop', (p) => p.reason === 'timeout', 4000);
  // answering stops the ring on every device
  clear(sm);
  const sm2 = await sock(member);
  await so.ok('huddle:invite', { channelId: ch.acme, userIds: [ids.member] });
  await sm2.waitFor('huddle:ring');
  await sm.ok('huddle:join', { channelId: ch.acme });
  await sm2.waitFor('huddle:ring:stop', (p) => p.reason === 'answered');
  await sm.ok('huddle:leave');
  sm2.close();
});

test('dropped connection keeps the seat during the grace period and rejoin gets a new nonce', async () => {
  const sg3 = await sock(guest);
  await sg3.ok('huddle:join', { channelId: ch.acme }); // moves the guest to this device
  await sg.waitFor('huddle:moved', (p) => p.channelId === ch.acme);
  const before = (await so.ok('huddle:get', { channelId: ch.acme })).huddle.participants.find((p) => p.userId === ids.guest).nonce;
  clear(so);
  sg3.close();
  await so.waitFor('huddle:update', (h) => h.participants.some((p) => p.userId === ids.guest && p.reconnecting));
  const sg4 = await sock(guest);
  assert.equal(sg4.bootstrap.huddles[0].participants.find((p) => p.userId === ids.guest).reconnecting, true);
  const back = await sg4.ok('huddle:join', { channelId: ch.acme, rejoin: true });
  const mine = back.huddle.participants.find((p) => p.userId === ids.guest);
  assert.equal(mine.reconnecting, false);
  assert.notEqual(mine.nonce, before);
  // now drop and do not come back: removed after the grace period
  clear(so);
  sg4.close();
  await so.waitFor('huddle:update', (h) => !h.participants.some((p) => p.userId === ids.guest), 4000);
});

test('removed from the channel -> kicked from the huddle', async () => {
  await so.ok('channel:add', { channelId: ch.acme, userIds: [ids.outsider] });
  clear(sx);
  await sx.ok('huddle:join', { channelId: ch.acme });
  assert.ok((await sx.emitAck('channel:leave', { channelId: ch.acme })).ok);
  const k = await sx.waitFor('huddle:kicked');
  assert.equal(k.reason, 'removed');
  const hv = (await so.ok('huddle:get', { channelId: ch.acme })).huddle;
  assert.ok(!hv.participants.some((p) => p.userId === ids.outsider));
  assert.ok((await sx.emitAck('huddle:state', { muted: true })).error);
});

test('last person leaving ends the huddle and turns the card into "Huddle finalizado"', async () => {
  clear(so, sm);
  const hv = (await so.ok('huddle:get', { channelId: ch.acme })).huddle;
  await so.ok('huddle:leave');
  const ended = await sm.waitFor('huddle:ended', (p) => p.channelId === ch.acme);
  assert.equal(ended.id, hv.id);
  const upd = await sm.waitFor('message:updated', (m) => m.id === hv.messageId && m.huddle && !m.huddle.active);
  assert.match(upd.text, /^Huddle finalizado · menos de 1 min · 4 participantes$/);
  assert.ok(upd.huddle.participants.includes(ids.guest));
  assert.ok(upd.huddle.duration >= 0);
  assert.equal(upd.edited, false);
  assert.equal((await sm.ok('huddle:get', { channelId: ch.acme })).huddle, null);
  const row = await srv.ctx.db.get('SELECT * FROM huddles WHERE id = ?', [hv.id]);
  assert.ok(row.ended_at);
  assert.equal(row.peak, 3);
});

test('DM huddles ring the other person; one huddle at a time', async () => {
  const dm = await so.ok('dm:open', { userIds: [ids.member] });
  clear(sm);
  const r = await so.ok('huddle:join', { channelId: dm.id });
  assert.equal(r.created, true);
  const ringEv = await sm.waitFor('huddle:ring', (p) => p.channelId === dm.id);
  assert.equal(ringEv.fromUserId, ids.owner);
  await sm.ok('huddle:join', { channelId: dm.id });
  // owner starts another huddle elsewhere -> leaves the DM one automatically
  clear(sm);
  await so.ok('huddle:join', { channelId: ch.general });
  const upd = await sm.waitFor('huddle:update', (h) => h.channelId === dm.id && !h.participants.some((p) => p.userId === ids.owner));
  assert.equal(upd.count, 1);
  assert.equal(srv.ctx.huddles.userHuddle(ids.owner), ch.general);
  await sm.ok('huddle:leave');
  await so.ok('huddle:leave');
  assert.deepEqual(srv.ctx.huddles.list(), []);
});

test('archiving the channel ends its huddle', async () => {
  const c = (await so.ok('channel:create', { name: 'temporal', isPrivate: false })).id;
  await so.ok('huddle:join', { channelId: c });
  clear(so);
  await so.ok('channel:update', { channelId: c, archived: true });
  await so.waitFor('huddle:kicked', (p) => p.channelId === c && p.reason === 'archived');
  assert.equal(srv.ctx.huddles.get(c), null);
  assert.ok((await so.emitAck('huddle:join', { channelId: c })).error);
});

test('limits: video up to 12 people, audio-only up to 25, full beyond', async () => {
  const { db, util, auth } = srv.ctx;
  const pw = auth.hashPw('clave-segura-9');
  const people = [];
  await db.tx(async () => {
    for (let i = 0; i < 26; i++) {
      const id = util.newId('usr');
      const token = crypto.randomBytes(32).toString('hex');
      await db.run("INSERT INTO users (id, email, name, role, pw_hash, created_at) VALUES (?, ?, ?, 'member', ?, ?)", [id, `h${i}@bizmerk.co`, `Persona ${i}`, pw, Date.now()]);
      await db.run('INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at) VALUES (?, ?, ?, ?)', [util.sha256(token), id, Date.now(), Date.now()]);
      people.push({ id, cookie: `nexo_session=${token}` });
    }
  });
  const c = (await so.ok('channel:create', { name: 'todos-huddle', isPrivate: true })).id;
  await so.ok('channel:add', { channelId: c, userIds: people.map((p) => p.id) });
  const ss = await Promise.all(people.map((p) => sock(p.cookie)));
  for (let i = 0; i < 12; i++) await ss[i].ok('huddle:join', { channelId: c, video: true });
  let hv = (await so.ok('huddle:get', { channelId: c })).huddle;
  assert.equal(hv.count, 12);
  assert.equal(hv.videoAllowed, true);
  assert.ok(hv.participants.every((p) => p.video));
  await ss[12].ok('huddle:join', { channelId: c, video: true });
  hv = (await so.ok('huddle:get', { channelId: c })).huddle;
  assert.equal(hv.videoAllowed, false);
  assert.ok(hv.participants.every((p) => !p.video), 'video turns off for everyone in audio-only mode');
  const v = await ss[0].emitAck('huddle:state', { video: true });
  assert.equal(v.code, 'audio_only');
  assert.match(v.error, /12/);
  for (let i = 13; i < 25; i++) await ss[i].ok('huddle:join', { channelId: c });
  const full = await ss[25].emitAck('huddle:join', { channelId: c });
  assert.equal(full.code, 'huddle_full');
  assert.match(full.error, /25/);
  // back to 12 -> video allowed again
  for (let i = 12; i < 25; i++) await ss[i].ok('huddle:leave');
  hv = (await so.ok('huddle:get', { channelId: c })).huddle;
  assert.equal(hv.videoAllowed, true);
  await ss[0].ok('huddle:state', { video: true, screen: true });
  for (let i = 0; i < 12; i++) await ss[i].ok('huddle:leave');
  assert.equal(srv.ctx.huddles.get(c), null);
});

test('TURN settings: admins only, validated, secrets never returned, REST credentials for participants', async () => {
  assert.equal((await member.req('PUT', '/api/admin/huddles', { turnUrls: ['turn:x.co:3478'] })).status, 403);
  assert.equal((await guest.get('/api/admin/huddles')).status, 403);
  assert.equal((await owner.req('PUT', '/api/admin/huddles', { turnUrls: ['http://malo'] })).status, 400);
  const put = await owner.req('PUT', '/api/admin/huddles', { turnUrls: 'turn:turn.bizmerk.co:3478, turns:turn.bizmerk.co:5349', turnSecret: 'secreto-compartido', turnTtl: 3600 });
  assert.equal(put.status, 200, put.text);
  assert.equal(put.body.hasSecret, true);
  assert.ok(!JSON.stringify(put.body).includes('secreto-compartido'));
  const got = await owner.get('/api/admin/huddles');
  assert.deepEqual(got.body.turnUrls, ['turn:turn.bizmerk.co:3478', 'turns:turn.bizmerk.co:5349']);
  assert.ok(!got.text.includes('secreto-compartido'));
  assert.equal((await member.get('/api/huddles/ice')).status, 403, 'ICE/TURN credentials only while in a huddle');
  const r = await sm.ok('huddle:join', { channelId: ch.acme });
  const turn = r.iceServers.find((s) => [].concat(s.urls).some((u) => u.startsWith('turn:')));
  assert.ok(turn, 'turn server present');
  const [exp, uid] = turn.username.split(':');
  assert.equal(uid, ids.member);
  assert.ok(Number(exp) > Date.now() / 1000);
  assert.equal(turn.credential, crypto.createHmac('sha1', 'secreto-compartido').update(turn.username).digest('base64'));
  const ice = await member.get('/api/huddles/ice');
  assert.equal(ice.status, 200);
  await sm.ok('huddle:leave');
});
