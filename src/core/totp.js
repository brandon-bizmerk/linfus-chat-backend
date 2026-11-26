// TOTP (RFC 6238: HMAC-SHA1, 30 s steps, 6 digits) — what Google Authenticator, Microsoft Authenticator, 1Password,
// Authy… use. Base32 secrets (RFC 4648). Verification accepts ±1 step of clock drift and returns the matched step so
// callers can refuse to reuse a code.
const crypto = require('crypto');

const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP = 30;

function base32Encode(buf) {
  let bits = 0; let value = 0; let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += ALPHA[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += ALPHA[(value << (5 - bits)) & 31];
  return out;
}
function base32Decode(str) {
  const s = String(str || '').toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0; let value = 0; const out = [];
  for (const ch of s) {
    const i = ALPHA.indexOf(ch);
    if (i < 0) throw new Error('bad base32');
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

const newSecret = () => base32Encode(crypto.randomBytes(20)); // 160 bits, as RFC 4226 recommends

function hotp(key, counter, digits = 6, algo = 'sha1') {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac(algo, key).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const bin = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}
const stepAt = (ms = Date.now()) => Math.floor(ms / 1000 / STEP);
const generate = (secret, ms = Date.now()) => hotp(base32Decode(secret), stepAt(ms));

/** Returns the matched time step, or null. window = accepted steps before/after now. */
function verify(secret, code, { ms = Date.now(), window = 1 } = {}) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  const key = base32Decode(secret);
  const now = stepAt(ms);
  for (let d = -window; d <= window; d++) {
    const cand = Buffer.from(hotp(key, now + d));
    if (crypto.timingSafeEqual(cand, Buffer.from(c))) return now + d;
  }
  return null;
}

const otpauthUri = ({ secret, account, issuer = 'Bizmerk' }) => `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=${STEP}`;

module.exports = { base32Encode, base32Decode, newSecret, hotp, generate, verify, stepAt, otpauthUri, STEP };
