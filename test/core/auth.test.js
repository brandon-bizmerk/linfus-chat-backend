// Accounts & sessions: setup, login, logout, CSRF origin guard, password change, reset links, local owner key,
// invites (single/unlimited, expiry, revoke) and the reset-password CLI.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { startServer, Client, connect, setupWorkspace, invitePerson, me, ROOT, LEGACY_SNAPSHOT, tempDir, rmDir } = require('./helpers');
const { databaseFor, dropDatabaseFor } = require('../pg');

let srv; let owner;
test.before(async () => { srv = await startServer({ label: 'auth' }); });
test.after(async () => { await srv.stop(); });

test('setup validates input and only runs once', async () => {
  const c = new Client(srv.base);
  assert.equal((await c.post('/api/setup', { workspace: 'X', name: 'A', email: 'a@b.co', password: 'corta' })).status, 400);
  assert.equal((await c.post('/api/setup', { workspace: 'X', name: 'A', email: 'no-es-correo', password: 'clave-segura-1' })).status, 400);
  owner = await setupWorkspace(srv.base);
  const again = await new Client(srv.base).post('/api/setup', { workspace: 'Y', name: 'B', email: 'b@b.co', password: 'clave-segura-1' });
  assert.equal(again.status, 400);
  assert.equal(again.body.code, 'already_setup');
  // the session token is stored hashed, never in clear
  const { db, util } = srv.ctx;
  assert.ok(await db.get('SELECT 1 AS x FROM sessions WHERE token_hash = ?', [util.sha256(owner.token)]));
  assert.ok(!(await db.get('SELECT 1 AS x FROM sessions WHERE token_hash = ?', [owner.token])));
  const row = await db.get('SELECT pw_hash FROM users WHERE email = ?', [owner.email]);
  assert.match(row.pw_hash, /^[0-9a-f]{32}:[0-9a-f]{128}$/, 'legacy-compatible scrypt "salt:hex" format');
});

test('login, state, logout; cookie flags', async () => {
  const c = new Client(srv.base);
  const bad = await c.post('/api/login', { email: owner.email, password: 'incorrecta' });
  assert.equal(bad.status, 401);
  assert.equal(bad.body.error, 'Correo o contraseña incorrectos');
  const ok = await c.post('/api/login', { email: owner.email.toUpperCase(), password: owner.password });
  assert.equal(ok.status, 200);
  const sc = ok.headers.getSetCookie().join(';');
  assert.match(sc, /HttpOnly/); assert.match(sc, /SameSite=Lax/);
  assert.equal((await me(c)).email, owner.email);
  const s = await connect(srv.base, c.cookie);
  const gone = new Promise((r) => s.once('disconnect', r));
  await c.post('/api/logout');
  await gone; // logging out closes that device's live connection
  assert.equal(await me(c), null);
  assert.equal((await c.get('/api/invites')).status, 401);
});

test('cross-site POSTs are rejected; same-origin and proxy host allowed', async () => {
  const evil = await owner.post('/api/invites', { role: 'member' }, { Origin: 'https://evil.example' });
  assert.equal(evil.status, 403);
  assert.equal(evil.body.code, 'bad_origin');
  const port = new URL(srv.base).port;
  assert.equal((await owner.post('/api/invites', { role: 'member' }, { Origin: `http://127.0.0.1:${port}` })).status, 200);
  const r = await fetch(`${srv.base}/api/state`);
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
});

test('invites: single use, unlimited, never-expiring, listing and revoke', async () => {
  const single = await owner.post('/api/invites', { role: 'member', uses: 'single', expiresDays: 7 });
  const token = new URL(single.body.url).searchParams.get('invite');
  const info = await new Client(srv.base).get(`/api/invites/${token}`);
  assert.equal(info.body.role, 'member');
  assert.equal(info.body.workspace.name, 'Bizmerk');
  const a = new Client(srv.base);
  assert.equal((await a.post(`/api/invites/${token}/accept`, { name: 'Ana', email: 'ana@b.co', password: 'clave-segura-3' })).status, 200);
  assert.equal((await new Client(srv.base).post(`/api/invites/${token}/accept`, { name: 'Otro', email: 'otro@b.co', password: 'clave-segura-3' })).status, 404, 'single-use');
  const ana = await me(a);
  const so = await connect(srv.base, a.cookie);
  assert.deepEqual(so.bootstrap.channels.filter((c) => c.isMember).map((c) => c.name).sort(), ['general', 'random'], 'members join default channels');
  so.close();

  const shared = await owner.post('/api/invites', { role: 'member', uses: 'unlimited', expiresDays: 0 });
  const st = new URL(shared.body.url).searchParams.get('invite');
  for (const n of [1, 2]) assert.equal((await new Client(srv.base).post(`/api/invites/${st}/accept`, { name: `P${n}`, email: `p${n}@b.co`, password: 'clave-segura-3' })).status, 200);
  const list = await owner.get('/api/invites');
  const item = list.body.invites.find((i) => i.url === shared.body.url);
  assert.equal(item.uses, 2);
  assert.equal(item.expires, null);
  assert.equal((await a.get('/api/invites')).body.invites.length, 0, 'members only list their own links');
  assert.equal((await a.post(`/api/invites/${item.id}/revoke`)).status, 404, 'members cannot revoke others\' links');
  assert.equal((await owner.post(`/api/invites/${item.id}/revoke`)).status, 200);
  assert.equal((await new Client(srv.base).get(`/api/invites/${st}`)).status, 404);
  assert.equal((await new Client(srv.base).post(`/api/invites/${st}/accept`, { name: 'Z', email: 'z@b.co', password: 'clave-segura-3' })).status, 404);

  assert.equal((await a.post('/api/invites', { role: 'admin' })).status, 400, 'only admins invite admins');
  assert.equal((await owner.post('/api/invites', { role: 'guest', channelIds: [] })).status, 400, 'guests need channels');
  assert.equal((await owner.post('/api/invites', { role: 'member', expiresDays: 3 })).status, 400);
  const dupe = await owner.post('/api/invites', { role: 'member' });
  const dt = new URL(dupe.body.url).searchParams.get('invite');
  assert.equal((await new Client(srv.base).post(`/api/invites/${dt}/accept`, { name: 'Ana 2', email: 'ANA@b.co', password: 'clave-segura-3' })).status, 400, 'email already registered');
  // expired invite
  await srv.ctx.db.run('UPDATE invites SET expires_at = ? WHERE token_hash = ?', [Date.now() - 1000, srv.ctx.util.sha256(dt)]);
  assert.equal((await new Client(srv.base).get(`/api/invites/${dt}`)).status, 404);
  assert.ok(ana.id);
});

test('password change keeps this session and closes the others', async () => {
  const m = await invitePerson(owner, { name: 'Pepe', email: 'pepe@b.co', password: 'clave-vieja-1' });
  const other = new Client(srv.base);
  await other.post('/api/login', { email: 'pepe@b.co', password: 'clave-vieja-1' });
  assert.ok(await me(other));
  assert.equal((await m.post('/api/password', { current: 'mal', next: 'clave-nueva-1' })).status, 400);
  assert.equal((await m.post('/api/password', { current: 'clave-vieja-1', next: 'corta' })).status, 400);
  assert.equal((await m.post('/api/password', { current: 'clave-vieja-1', next: 'clave-nueva-1' })).status, 200);
  assert.ok(await me(m));
  assert.equal(await me(other), null);
  assert.equal((await new Client(srv.base).post('/api/login', { email: 'pepe@b.co', password: 'clave-nueva-1' })).status, 200);
});

test('admin reset link: one use, revokes every session, logs in with the new password', async () => {
  const m = await invitePerson(owner, { name: 'Lola', email: 'lola@b.co' });
  const lolaId = (await me(m)).id;
  assert.equal((await m.post('/api/admin/reset-link', { userId: lolaId })).status, 403);
  const r = await owner.post('/api/admin/reset-link', { userId: lolaId });
  const token = new URL(r.body.url).searchParams.get('reset');
  const view = await new Client(srv.base).get(`/api/reset/${token}`);
  assert.equal(view.body.email, 'lola@b.co');
  const c = new Client(srv.base);
  assert.equal((await c.post(`/api/reset/${token}`, { password: 'corta' })).status, 400);
  assert.equal((await c.post(`/api/reset/${token}`, { password: 'otra-frase-segura-123' })).status, 200);
  assert.equal((await me(c)).id, lolaId);
  assert.equal(await me(m), null, 'old sessions revoked');
  assert.equal((await new Client(srv.base).get(`/api/reset/${token}`)).status, 404, 'one use');
  // newer link invalidates the previous one
  const l1 = new URL((await owner.post('/api/admin/reset-link', { userId: lolaId })).body.url).searchParams.get('reset');
  const l2 = new URL((await owner.post('/api/admin/reset-link', { userId: lolaId })).body.url).searchParams.get('reset');
  assert.equal((await new Client(srv.base).get(`/api/reset/${l1}`)).status, 404);
  assert.equal((await new Client(srv.base).get(`/api/reset/${l2}`)).status, 200);
});

test('local owner key endpoint and reset-password CLI (server running)', async () => {
  const key = fs.readFileSync(path.join(srv.dataDir, '.local-admin-key'), 'utf8');
  const call = (k) => fetch(`${srv.base}/api/local/reset-link`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Local-Admin-Key': k }, body: JSON.stringify({ email: owner.email }) });
  assert.equal((await call('mala')).status, 404);
  const ok = await call(key);
  assert.equal(ok.status, 200);
  assert.match((await ok.json()).url, /\?reset=[0-9a-f]{48}$/);
  const out = await new Promise((resolve, reject) => {
    require('child_process').execFile(process.execPath, ['reset-password.js', owner.email], { cwd: ROOT, env: { ...process.env, DATA_DIR: srv.dataDir, PORT: String(new URL(srv.base).port) } },
      (e, stdout, stderr) => (e ? reject(new Error(stderr || e.message)) : resolve(stdout)));
  });
  const token = /\?reset=([0-9a-f]{48})/.exec(out)[1];
  assert.equal((await new Client(srv.base).get(`/api/reset/${token}`)).status, 200);
});

test('reset-password CLI offline: imports legacy data if needed and writes the reset into the database', async () => {
  const dir = tempDir('offline');
  const databaseUrl = await databaseFor(dir); // Bizmerk stopped, its PostgreSQL configured with DATABASE_URL
  const env = { ...process.env, DATA_DIR: dir, PORT: '1', DATABASE_URL: databaseUrl };
  try {
    fs.copyFileSync(LEGACY_SNAPSHOT, path.join(dir, 'db.json'));
    const legacy = JSON.parse(fs.readFileSync(path.join(dir, 'db.json'), 'utf8'));
    const email = legacy.users[0].email;
    const out = execFileSync(process.execPath, ['reset-password.js', email], { cwd: ROOT, env, encoding: 'utf8' });
    assert.match(out, /no está corriendo/);
    const token = /\?reset=([0-9a-f]{48})/.exec(out)[1];
    const { Client: PgClient } = require('pg');
    const d = new PgClient({ connectionString: databaseUrl });
    await d.connect();
    const row = (await d.query('SELECT * FROM resets WHERE token_hash = $1', [srv.ctx.util.sha256(token)])).rows[0];
    assert.ok(Number((await d.query('SELECT COUNT(*) AS n FROM users WHERE is_bot = 0')).rows[0].n) > 0, 'legacy data imported first');
    await d.end();
    assert.ok(row && row.user_id === legacy.users[0].id && !Number(row.used));
    let failed = false;
    try { execFileSync(process.execPath, ['reset-password.js', 'nadie@x.co'], { cwd: ROOT, env, stdio: 'pipe' }); } catch { failed = true; }
    assert.ok(failed);
  } finally { await dropDatabaseFor(dir); rmDir(dir); }
});

test('login is rate limited per IP', async () => {
  const c = new Client(srv.base);
  let last;
  for (let i = 0; i < 12; i++) last = await c.post('/api/login', { email: `x${i}@b.co`, password: 'nada-nada' });
  assert.equal(last.status, 429);
});
