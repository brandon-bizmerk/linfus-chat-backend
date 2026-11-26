// Two-step verification (TOTP): setup, login challenge, no code reuse, recovery codes, reset links, admin requirement.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, setupWorkspace, invitePerson, me, Client } = require('../core/helpers');
const totp = require('../../src/core/totp');

let srv; let owner; let ownerId;
test.before(async () => {
  srv = await startServer({ label: 'twofactor' });
  owner = await setupWorkspace(srv.base);
  ownerId = (await me(owner)).id;
});
test.after(async () => { await srv.stop(); });

const login = (body) => new Client(srv.base).post('/api/login', body);
// a code for a step after `after` (tests run faster than 30 s, so use the next steps explicitly)
const codeAt = (secret, step) => totp.hotp(totp.base32Decode(secret), step);

test('the owner cannot require 2FA without having it', async () => {
  const r = await owner.post('/api/admin/security', { require2faAdmins: true });
  assert.equal(r.status, 400); assert.equal(r.body.code, 'owner_needs_2fa');
});

test('setup needs the password; enabling needs a valid code; secret is stored encrypted', async () => {
  assert.equal((await owner.post('/api/account/2fa/setup', { password: 'mala' })).status, 401);
  const s = await owner.post('/api/account/2fa/setup', { password: owner.password });
  assert.equal(s.status, 200, s.text);
  assert.match(s.body.secret, /^[A-Z2-7]{32}$/);
  assert.match(s.body.uri, /^otpauth:\/\/totp\/Bizmerk:/);
  const row = await srv.ctx.db.get('SELECT * FROM user_2fa WHERE user_id = ?', [ownerId]);
  assert.ok(!row.secret_enc.includes(s.body.secret), 'not stored in clear');
  assert.equal((await owner.post('/api/account/2fa/enable', { code: '000000' })).status, 401);
  const en = await owner.post('/api/account/2fa/enable', { code: totp.generate(s.body.secret) });
  assert.equal(en.status, 200, en.text);
  assert.equal(en.body.recoveryCodes.length, 10);
  owner.secret = s.body.secret; owner.recovery = en.body.recoveryCodes;
  assert.equal((await owner.get('/api/account/2fa')).body.enabled, true);
  assert.equal((await owner.get('/api/state')).body.me.id, ownerId, 'the current session stays open');
});

test('login asks for the code; wrong, reused and old codes fail; a recovery code works once', async () => {
  const pw = { email: owner.email, password: owner.password };
  const r1 = await login(pw);
  assert.equal(r1.status, 401); assert.equal(r1.body.code, 'code_required');
  assert.ok(!r1.headers.get('set-cookie'), 'no session with the password alone');
  assert.equal((await login({ ...pw, code: '123456' })).body.code, 'bad_code');
  const step = totp.stepAt() + 1; // next step: valid inside the ±1 window and newer than the one used to enable
  const ok = await login({ ...pw, code: codeAt(owner.secret, step) });
  assert.equal(ok.status, 200, ok.text);
  assert.equal((await login({ ...pw, code: codeAt(owner.secret, step) })).body.code, 'bad_code', 'a code is never accepted twice');
  assert.equal((await login({ ...pw, code: codeAt(owner.secret, step - 1) })).body.code, 'bad_code', 'nor an older one');
  assert.equal((await login({ ...pw, code: owner.recovery[0] })).status, 200);
  assert.equal((await login({ ...pw, code: owner.recovery[0] })).body.code, 'bad_code', 'recovery codes are single use');
  assert.equal((await owner.get('/api/account/2fa')).body.recoveryLeft, 9);
});

test('a password reset link never signs in by itself when 2FA is on', async () => {
  const { db, util } = srv.ctx;
  const token = 'a'.repeat(48);
  await db.run('INSERT INTO resets (token_hash, user_id, expires_at, used, created_at) VALUES (?, ?, ?, 0, ?)', [util.sha256(token), ownerId, Date.now() + 36e5, Date.now()]);
  const c = new Client(srv.base);
  const r = await c.post(`/api/reset/${token}`, { password: 'otra-clave-larga-77' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.needLogin, true);
  assert.ok(!(await c.get('/api/state')).body.me, 'no session after the reset');
  owner.password = 'otra-clave-larga-77';
  // the reset closed every session: sign the owner back in with password + a fresh code
  let back = await owner.post('/api/login', { email: owner.email, password: owner.password, code: codeAt(owner.secret, totp.stepAt() + 2) });
  if (back.status !== 200) back = await owner.post('/api/login', { email: owner.email, password: owner.password, code: owner.recovery[1] });
  assert.equal(back.status, 200, back.text);
});

test('workspace rule: admins must use 2FA (owner needs it first); admin tools wait until they turn it on', async () => {
  const adm = await invitePerson(owner, { role: 'admin', name: 'Admin Dos', email: 'admin2@bizmerk.co' }).catch(async () => {
    const c = await invitePerson(owner, { name: 'Admin Dos', email: 'admin2@bizmerk.co' });
    return c;
  });
  const admId = (await me(adm)).id;
  if ((await srv.ctx.access.getUser(admId)).role !== 'admin') await srv.ctx.db.run("UPDATE users SET role = 'admin' WHERE id = ?", [admId]);
  assert.equal((await adm.get('/api/admin/members')).status, 200, 'before the rule');
  assert.equal((await adm.post('/api/admin/security', { require2faAdmins: true })).status, 403, 'only the owner');
  const on = await owner.post('/api/admin/security', { require2faAdmins: true });
  assert.equal(on.status, 200, on.text);
  const blocked = await adm.get('/api/admin/members');
  assert.equal(blocked.status, 403); assert.equal(blocked.body.code, '2fa_required');
  assert.equal((await adm.get('/api/account/2fa')).body.required, true);
  // the admin turns it on -> tools come back; turning it off is refused while the rule is on
  const s = await adm.post('/api/account/2fa/setup', { password: adm.password });
  assert.equal((await adm.post('/api/account/2fa/enable', { code: totp.generate(s.body.secret) })).status, 200);
  assert.equal((await adm.get('/api/admin/members')).status, 200);
  assert.equal((await adm.post('/api/account/2fa/disable', { password: adm.password, code: codeAt(s.body.secret, totp.stepAt() + 1) })).status, 403);
  // members are not affected by the rule
  const mem = await invitePerson(owner, { name: 'Miembro Normal', email: 'normal@bizmerk.co' });
  assert.equal((await mem.get('/api/account/2fa')).body.required, false);
  assert.equal((await owner.post('/api/admin/security', { require2faAdmins: false })).status, 200);
});
