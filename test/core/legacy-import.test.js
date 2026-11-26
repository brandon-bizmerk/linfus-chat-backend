// Legacy MVP import: the real snapshot (+ synthetic extras covering every legacy shape) is imported on first boot,
// counts match, sessions keep working, passwords keep working, db.json is never modified.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { startServer, Client, connect, LEGACY_SNAPSHOT } = require('./helpers');

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const legacyHash = (pw, salt = crypto.randomBytes(16).toString('hex')) => `${salt}:${crypto.scryptSync(pw, salt, 64).toString('hex')}`;

const snapshot = JSON.parse(fs.readFileSync(LEGACY_SNAPSHOT, 'utf8'));
const data = JSON.parse(JSON.stringify(snapshot));
const owner = data.users[0];
const T = 1790135635307;
const SESSION = 'a'.repeat(64);
// synthetic extras on top of the real snapshot
data.users.push(
  { id: 'usr_legacyana0000001', name: 'Ana', email: 'ana@legacy.co', pw: legacyHash('ana-clave-123'), role: 'member', title: 'Ventas', status: { emoji: '🌴', text: 'Fuera' }, createdAt: T },
  { id: 'usr_legacycli0000002', name: 'Cliente', email: 'cli@acme.co', pw: legacyHash('cli-clave-123'), role: 'guest', company: 'ACME', createdAt: T },
  { id: 'usr_legacyoff0000003', name: 'Inactivo', email: 'off@legacy.co', pw: legacyHash('off-clave-123'), role: 'member', deactivated: true, createdAt: T },
);
data.sessions[sha(SESSION)] = { userId: 'usr_legacyana0000001', at: T };
data.channels.push(
  { id: 'cnv_legacygroup00001', name: '', type: 'dm', members: [owner.id, 'usr_legacyana0000001', 'usr_legacycli0000002'], createdBy: owner.id, createdAt: T },
  { id: 'cnv_legacyacme000001', name: 'cliente-acme', type: 'private', topic: 'ACME', members: [owner.id, 'usr_legacycli0000002'], createdBy: owner.id, createdAt: T, archived: false },
);
data.messages.push(
  { id: 'msg_legacyparent0001', channelId: 'cnv_legacyacme000001', userId: owner.id, text: 'Hola ACME, propuesta adjunta', parentId: null, at: T + 10, reactions: { '👍': ['usr_legacycli0000002'], '🎉': [owner.id, 'usr_legacycli0000002'] }, files: [{ id: 'fil_legacyfile000001', name: 'propuesta.pdf', size: 5, mime: 'application/pdf' }], pinned: true },
  { id: 'msg_legacyreply00001', channelId: 'cnv_legacyacme000001', userId: 'usr_legacycli0000002', text: 'Gracias, la reviso', parentId: 'msg_legacyparent0001', alsoInChannel: false, at: T + 20, reactions: {}, files: [] },
  { id: 'msg_legacyedited0001', channelId: 'cnv_legacyacme000001', userId: owner.id, text: 'editado', parentId: null, at: T + 30, reactions: {}, files: [], edited: true },
  { id: 'msg_legacydeleted001', channelId: 'cnv_legacyacme000001', userId: owner.id, text: '', parentId: null, at: T + 40, reactions: {}, files: [], deleted: true },
  { id: 'msg_legacysystem0001', channelId: 'cnv_legacyacme000001', userId: null, system: true, text: 'Cliente se unió al canal', at: T + 5, reactions: {}, files: [] },
  { id: 'msg_legacygroup00001', channelId: 'cnv_legacygroup00001', userId: 'usr_legacyana0000001', text: 'grupo', at: T + 50, reactions: {}, files: [] },
);
data.files.push({ id: 'fil_legacyfile000001', channelId: 'cnv_legacyacme000001', name: 'propuesta.pdf', size: 5, mime: 'application/pdf', disk: 'abc123legacydisk', by: owner.id, at: T + 10 });
data.reads.usr_legacycli0000002 = { cnv_legacyacme000001: T + 15 };
data.invites.push({ tokenHash: sha('legacy-invite-token'), role: 'guest', channelIds: ['cnv_legacyacme000001'], company: 'ACME', by: owner.id, expires: null, used: false, at: T, maxUses: null, uses: 3, id: 'inv_legacyshared0001', url: 'http://x/?invite=legacy-invite-token' });

let srv; let dbJsonBefore;
test.before(async () => {
  srv = await startServer({
    label: 'legacy',
    before: (dir) => {
      fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify(data));
      fs.mkdirSync(path.join(dir, 'uploads'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'uploads', 'abc123legacydisk'), '%PDF-');
      dbJsonBefore = fs.readFileSync(path.join(dir, 'db.json'));
    },
  });
});
test.after(async () => { await srv.stop(); });

test('every legacy record is imported with the same ids and counts', async () => {
  const { db } = srv.ctx;
  const n = async (sql) => (await db.get(sql)).n;
  assert.equal((await n('SELECT COUNT(*) AS n FROM users WHERE is_bot = 0')), data.users.length); // features add their own bots
  assert.equal((await n('SELECT COUNT(*) AS n FROM channels')), data.channels.length);
  assert.equal((await n('SELECT COUNT(*) AS n FROM messages')), data.messages.length);
  assert.equal((await n('SELECT COUNT(*) AS n FROM sessions')), Object.keys(data.sessions).length);
  assert.equal((await n('SELECT COUNT(*) AS n FROM invites')), data.invites.length);
  assert.equal((await n('SELECT COUNT(*) AS n FROM resets')), data.resets.length);
  assert.equal((await n('SELECT COUNT(*) AS n FROM files')), data.files.length);
  assert.equal((await n('SELECT COUNT(*) AS n FROM channel_members')), data.channels.reduce((s, c) => s + c.members.length, 0));
  assert.equal((await n('SELECT COUNT(*) AS n FROM reactions')), 3);
  for (const u of data.users) assert.equal((await db.get('SELECT pw_hash FROM users WHERE id = ?', [u.id])).pw_hash, u.pw);
  for (const c of snapshot.channels) assert.ok((await db.get('SELECT 1 AS x FROM channels WHERE id = ?', [c.id])));
  for (const h of Object.keys(snapshot.sessions)) assert.ok((await db.get('SELECT 1 AS x FROM sessions WHERE token_hash = ?', [h])), 'real sessions kept');
  assert.equal((await db.getSetting('workspace')).name, snapshot.workspace.name);
  assert.ok((await db.getSetting('legacy_import')).at);
  // shapes
  assert.equal((await db.get("SELECT type FROM channels WHERE id = 'cnv_legacygroup00001'")).type, 'group', 'legacy multi-person dm -> group');
  const dm = snapshot.channels.find((c) => c.type === 'dm');
  assert.equal((await db.get('SELECT type FROM channels WHERE id = ?', [dm.id])).type, 'dm');
  const p = (await db.get("SELECT * FROM messages WHERE id = 'msg_legacyparent0001'"));
  assert.equal(p.reply_count, 1);
  assert.ok(p.pinned_at);
  assert.equal((await db.get("SELECT message_id FROM files WHERE id = 'fil_legacyfile000001'")).message_id, p.id);
  assert.ok((await db.get("SELECT edited_at FROM messages WHERE id = 'msg_legacyedited0001'")).edited_at);
  assert.equal((await db.get("SELECT deleted FROM messages WHERE id = 'msg_legacydeleted001'")).deleted, 1);
  assert.equal((await db.get("SELECT system FROM messages WHERE id = 'msg_legacysystem0001'")).system, 1);
  assert.equal((await db.get("SELECT last_read_at FROM channel_members WHERE user_id = 'usr_legacycli0000002' AND channel_id = 'cnv_legacyacme000001'")).last_read_at, T + 15);
  for (const [cid, ts] of Object.entries(snapshot.reads[owner.id])) {
    const r = (await db.get('SELECT last_read_at FROM channel_members WHERE user_id = ? AND channel_id = ?', [owner.id, cid]));
    if (r) assert.equal(r.last_read_at, ts);
  }
  const inv = snapshot.invites.find((i) => !i.id);
  if (inv) assert.ok((await db.get('SELECT id FROM invites WHERE token_hash = ?', [inv.tokenHash])).id.startsWith('inv_'), 'old invites without id get one');
  const shared = (await db.get("SELECT * FROM invites WHERE id = 'inv_legacyshared0001'"));
  assert.equal(shared.max_uses, null); assert.equal(shared.expires_at, null); assert.equal(shared.uses, 3);
  assert.equal((await db.get("SELECT status_text FROM users WHERE id = 'usr_legacyana0000001'")).status_text, 'Fuera');
  assert.equal((await db.get("SELECT deactivated FROM users WHERE id = 'usr_legacyoff0000003'")).deactivated, 1);
  // search index covers imported messages
  assert.equal((await srv.ctx.search.query(await srv.ctx.access.getUser(owner.id), 'propuesta')).total, 1);
});

test('db.json is left untouched', () => {
  assert.deepEqual(fs.readFileSync(path.join(srv.dataDir, 'db.json')), dbJsonBefore);
});

test('a legacy session token still authenticates (HTTP + socket) and legacy passwords still log in', async () => {
  const c = new Client(srv.base);
  c.cookie = `nexo_session=${SESSION}`;
  const st = await c.get('/api/state');
  assert.equal(st.body.me.id, 'usr_legacyana0000001');
  const s = await connect(srv.base, c.cookie);
  assert.equal(s.bootstrap.me.email, 'ana@legacy.co');
  assert.ok(s.bootstrap.channels.some((ch) => ch.id === 'cnv_legacygroup00001' && ch.type === 'group'));
  s.close();
  const g = new Client(srv.base);
  assert.equal((await g.post('/api/login', { email: 'cli@acme.co', password: 'cli-clave-123' })).status, 200);
  const gs = await connect(srv.base, g.cookie);
  assert.deepEqual(gs.bootstrap.channels.map((ch) => ch.id).sort(), ['cnv_legacyacme000001', 'cnv_legacygroup00001'].sort());
  const h = await gs.ok('history', { channelId: 'cnv_legacyacme000001' });
  const parent = h.messages.find((m) => m.id === 'msg_legacyparent0001');
  assert.deepEqual(parent.reactions['🎉'], [owner.id, 'usr_legacycli0000002']);
  assert.equal(parent.files[0].name, 'propuesta.pdf');
  assert.ok(!h.messages.some((m) => m.id === 'msg_legacydeleted001'));
  const f = await g.get('/files/fil_legacyfile000001');
  assert.equal(f.status, 200);
  assert.equal(f.text, '%PDF-');
  gs.close();
  assert.equal((await new Client(srv.base).post('/api/login', { email: 'off@legacy.co', password: 'off-clave-123' })).status, 401);
  const inv = await new Client(srv.base).get('/api/invites/legacy-invite-token');
  assert.equal(inv.body.role, 'guest');
});

test('import runs only once: a restart does not duplicate anything', async () => {
  const dir = srv.dataDir;
  const before = (await srv.ctx.db.get('SELECT COUNT(*) AS n FROM messages')).n;
  await srv.stop({ keep: true }); // same data directory and PostgreSQL database
  srv = await startServer({ dataDir: dir });
  assert.equal((await srv.ctx.db.get('SELECT COUNT(*) AS n FROM messages')).n, before);
});
