// Small at-rest encryption for server-side secrets (AES-256-GCM). The key lives in DATA_DIR/.secret-key (created on
// first use, mode 600) and never leaves this computer: copying the database alone does not reveal the secrets.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');

let cached = null;
function key() {
  const file = path.join(config.DATA_DIR, '.secret-key');
  if (cached && cached.file === file) return cached.key;
  let k = null;
  try { k = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex'); } catch { /* create below */ }
  if (!k || k.length !== 32) {
    k = crypto.randomBytes(32);
    fs.mkdirSync(config.DATA_DIR, { recursive: true });
    fs.writeFileSync(file, k.toString('hex'), { mode: 0o600 });
  }
  cached = { file, key: k };
  return k;
}
function seal(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return `v1:${iv.toString('hex')}:${c.getAuthTag().toString('hex')}:${enc.toString('hex')}`;
}
function open(value) {
  const [v, iv, tag, data] = String(value || '').split(':');
  if (v !== 'v1' || !iv || !tag || !data) return '';
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'hex'));
    d.setAuthTag(Buffer.from(tag, 'hex'));
    return Buffer.concat([d.update(Buffer.from(data, 'hex')), d.final()]).toString('utf8');
  } catch { return ''; }
}
module.exports = { seal, open };
