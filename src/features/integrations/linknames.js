// Slack's link_names: turn plain "@name", "@here/@channel/@everyone" and "#channel" in API/webhook text into mention
// tokens. People are matched among the conversation's members (display name, name or email handle, up to 4 words);
// channels among the public/private channels the sender can see. Ambiguous or unknown names stay as plain text.
const db = require('../../db');
const access = require('../../core/access');

const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
const TRAIL = /[.,;:!?)]+$/;

async function linkNames(sender, channel, text) {
  const s = String(text || '');
  if (!s.includes('@') && !s.includes('#')) return s;
  const people = await db.all(`SELECT u.id, u.name, u.display_name, u.email FROM channel_members cm JOIN users u ON u.id = cm.user_id
    WHERE cm.channel_id = ? AND u.deactivated = 0`, [channel.id]);
  const keys = (u) => [norm(u.display_name), norm(u.name), norm(String(u.email || '').split('@')[0])].filter(Boolean);
  const vis = access.visibleChannelsSql(sender, 'id');
  const channelByName = (name) => db.get(`SELECT id FROM channels WHERE type IN ('public', 'private') AND lower(name) = ? AND ${vis.sql}`, [name, ...vis.params]);

  // work on the parts outside existing <…> tokens and code spans
  const parts = s.split(/(<[^>]*>|`[^`]*`)/);
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (i % 2) { out.push(part); continue; }
    const words = part.split(/(\s+)/);
    for (let w = 0; w < words.length; w += 2) {
      const word = words[w];
      if (word.length < 2) continue;
      if (word[0] === '#') {
        const name = word.slice(1).replace(TRAIL, '').toLowerCase();
        const ch = name ? await channelByName(name) : null;
        if (ch) words[w] = `<#${ch.id}>${word.slice(1 + name.length)}`;
        continue;
      }
      if (word[0] !== '@') continue;
      const bare = word.slice(1).replace(TRAIL, '');
      if (['here', 'channel', 'everyone'].includes(bare.toLowerCase())) { words[w] = `<!${bare.toLowerCase()}>${word.slice(1 + bare.length)}`; continue; }
      // longest match first: "@Ana María Pérez" spans up to 4 words
      for (let n = Math.min(4, Math.floor((words.length - w + 1) / 2)); n >= 1; n--) {
        const span = words.slice(w, w + n * 2 - 1).join('');
        const cand = norm(span.slice(1).replace(TRAIL, ''));
        const hits = people.filter((u) => keys(u).includes(cand));
        if (hits.length !== 1) continue;
        const tail = span.slice(1).match(TRAIL);
        words.splice(w, n * 2 - 1, `<@${hits[0].id}>${tail ? tail[0] : ''}`);
        break;
      }
    }
    out.push(words.join(''));
  }
  return out.join('');
}

module.exports = { linkNames };
