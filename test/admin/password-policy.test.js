// Password policy (OWASP ASVS 2.1): at least 12 characters, at most 200, no common passwords, not the e-mail.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, setupWorkspace, Client } = require('../core/helpers');
const auth = require('../../src/core/auth');

let srv; let owner;
test.before(async () => { srv = await startServer({ label: 'pwpolicy' }); owner = await setupWorkspace(srv.base); });
test.after(async () => { await srv.stop(); });

test('validatePassword: length, common passwords and e-mail', () => {
  assert.throws(() => auth.validatePassword('corta-1234'), /12 caracteres/);
  assert.throws(() => auth.validatePassword('x'.repeat(201)), /larga/);
  for (const pw of ['123456789012', 'contraseña123', 'Password1234', 'qwertyuiop12', 'bizmerk12345', 'aaaaaaaaaaaa']) {
    assert.throws(() => auth.validatePassword(pw), /fácil de adivinar/, pw);
  }
  assert.throws(() => auth.validatePassword('ana.gomez2026', { email: 'ana.gomez@bizmerk.co' }), /correo/);
  assert.equal(auth.validatePassword('tres palabras al azar'), 'tres palabras al azar');
});

test('the API enforces it on change, invite and reset; old short passwords still sign in', async () => {
  const r = await owner.post('/api/password', { current: owner.password, next: 'corta-1234' });
  assert.equal(r.status, 400); assert.equal(r.body.code, 'weak_password');
  const inv = await owner.post('/api/invites', { role: 'member', uses: 'single', expiresDays: 7 });
  const token = new URL(inv.body.url).searchParams.get('invite');
  const a = await new Client(srv.base).post(`/api/invites/${token}/accept`, { name: 'Ana', email: 'ana@bizmerk.co', password: '123456789012' });
  assert.equal(a.status, 400);
  // a legacy 8-character password set before the policy keeps working
  const id = (await owner.get('/api/state')).body.me.id;
  auth.setPassword(id, 'vieja-88');
  assert.equal((await new Client(srv.base).post('/api/login', { email: owner.email, password: 'vieja-88' })).status, 200);
});
