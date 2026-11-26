// TOTP against the RFC 6238 / RFC 4226 test vectors, drift window, base32 round trip.
const test = require('node:test');
const assert = require('node:assert/strict');
const totp = require('../../src/core/totp');

test('RFC 4226 HOTP vectors', () => {
  const key = Buffer.from('12345678901234567890');
  const want = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
  want.forEach((code, i) => assert.equal(totp.hotp(key, i), code));
});

test('RFC 6238 TOTP vectors (SHA1, 8 digits) and 6-digit generate/verify', () => {
  const key = Buffer.from('12345678901234567890');
  for (const [sec, code] of [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037']]) {
    assert.equal(totp.hotp(key, Math.floor(sec / 30), 8), code);
  }
  const secret = totp.base32Encode(key);
  assert.equal(secret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  const ms = 1111111109 * 1000;
  const code = totp.generate(secret, ms);
  assert.equal(code, '081804');
  assert.equal(totp.verify(secret, code, { ms }), totp.stepAt(ms));
  assert.equal(totp.verify(secret, code, { ms: ms + 30e3 }), totp.stepAt(ms), 'one step of drift accepted');
  assert.equal(totp.verify(secret, code, { ms: ms + 95e3 }), null, 'old codes rejected');
  assert.equal(totp.verify(secret, 'abc123', { ms }), null);
  assert.deepEqual(totp.base32Decode(totp.base32Encode(Buffer.from('hola mundo'))), Buffer.from('hola mundo'));
  assert.match(totp.newSecret(), /^[A-Z2-7]{32}$/);
  assert.match(totp.otpauthUri({ secret, account: 'ana@bizmerk.co' }), /^otpauth:\/\/totp\/Bizmerk:ana%40bizmerk\.co\?secret=GEZ/);
});
