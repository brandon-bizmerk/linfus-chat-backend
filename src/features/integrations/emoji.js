// Server-side emoji shortcodes for the Slack API ("thumbsup" <-> "👍"). Reactions are stored as normalized unicode
// (the web client's format), the API speaks Slack names. Data: the client's shortcode index, else emojibase iamcal.
const fs = require('fs');
const path = require('path');
const config = require('../../config');

let byName = null; let byChar = null;
const normalize = (s) => String(s || '').replace(/(\p{Emoji_Presentation})\ufe0f/gu, '$1');

function load() {
  if (byName) return;
  byName = new Map(); byChar = new Map();
  const add = (name, u) => {
    const ch = normalize(u);
    if (!byName.has(name)) byName.set(name, ch);
    if (!byChar.has(ch)) byChar.set(ch, name);
  };
  try {
    const m = JSON.parse(fs.readFileSync(path.join(config.PUBLIC_DIR, 'vendor', 'emoji', 'shortcodes.json'), 'utf8'));
    for (const [k, v] of Object.entries(m)) add(k.toLowerCase(), v);
  } catch { /* fall back below */ }
  try {
    const m = require('emojibase-data/en/shortcodes/iamcal.json');
    for (const [hex, names] of Object.entries(m)) {
      const u = hex.split('-').map((h) => String.fromCodePoint(parseInt(h, 16))).join('');
      for (const n of [].concat(names)) add(String(n).toLowerCase(), u);
    }
  } catch { /* optional */ }
  if (!byName.has('thumbsup') && byName.has('+1')) byName.set('thumbsup', byName.get('+1'));
}

// Slack reaction name ("thumbsup", ":tada:", "+1::skin-tone-2") -> stored emoji. Unknown names stay as ":name:".
function fromName(name) {
  load();
  let s = String(name || '').trim().replace(/^:|:$/g, '').toLowerCase();
  const tone = /::skin-tone-(\d)$/.exec(s);
  s = s.replace(/::skin-tone-\d$/, '');
  if (!s) return '';
  const u = byName.get(s);
  if (!u) {
    if (/\p{Extended_Pictographic}/u.test(s)) return normalize(s); // already a unicode emoji
    return /^[a-z0-9_+\-']{1,60}$/.test(s) ? `:${s}:` : '';
  }
  if (tone) {
    const mod = String.fromCodePoint(0x1f3fa + Number(tone[1])); // skin-tone-2 -> U+1F3FB
    const t = byName.get(`${s}::skin-tone-${tone[1]}`);
    return t || normalize(u + mod);
  }
  return u;
}

// Stored emoji -> Slack name (without colons).
function toName(emoji) {
  load();
  const e = String(emoji || '');
  if (/^:[^:\s]+:$/.test(e)) return e.slice(1, -1);
  return byChar.get(normalize(e)) || e;
}

module.exports = { fromName, toName, normalize };
