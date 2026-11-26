// One-time import of the legacy MVP data (DATA_DIR/db.json) into PostgreSQL (async: await importLegacy(...)). Runs on start only when the database has
// no users yet and db.json exists. Everything is imported in a single transaction, keeping ids, password hashes and
// session hashes (so people stay logged in). db.json is never modified.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./index');

const newId = (p) => `${p}_${Date.now().toString(36)}${crypto.randomBytes(5).toString('hex')}`;
const num0 = (v, d = null) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : d);
// every numeric column is BIGINT in PostgreSQL (strict): whole numbers only
const num = (v, d = null) => { const n = num0(v, d); return n === null || n === undefined ? n : Math.trunc(n); };
// PostgreSQL text cannot hold NUL characters (SQLite could)
const str = (v, max = 100000) => String(v ?? '').replace(/\u0000/g, '').slice(0, max);

async function importLegacy(dataDir, { log = console.log } = {}) {
  const file = path.join(dataDir, 'db.json');
  if (!fs.existsSync(file)) return null;
  if ((await db.get('SELECT COUNT(*) AS n FROM users')).n > 0) return null;
  if (await db.getSetting('legacy_import')) return null;
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const now = Date.now();
  const counts = { users: 0, sessions: 0, channels: 0, members: 0, messages: 0, reactions: 0, files: 0, invites: 0, resets: 0 };

  await db.tx(async () => {
    if (data.workspace) await db.setSetting('workspace', { name: str(data.workspace.name || 'Bizmerk', 60) });

    const userIds = new Set();
    for (const u of data.users || []) {
      if (!u || !u.id || !u.email) continue;
      const st = u.status && typeof u.status === 'object' ? u.status : null;
      await db.run(`INSERT INTO users (id, email, name, title, role, company, deactivated, status_emoji, status_text, pw_hash, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      [u.id, str(u.email, 254).toLowerCase(), str(u.name || u.email, 80), str(u.title, 100),
        ['owner', 'admin', 'member', 'guest'].includes(u.role) ? u.role : 'member', str(u.company, 80), u.deactivated ? 1 : 0,
        st ? str(st.emoji, 16) : '', st ? str(st.text, 100) : '', u.pw || null, num(u.createdAt, now)]);
      userIds.add(u.id);
      counts.users++;
    }

    for (const [hash, s] of Object.entries(data.sessions || {})) {
      if (!s || !userIds.has(s.userId)) continue;
      await db.run('INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', [hash, s.userId, num(s.at, now), now]);
      counts.sessions++;
    }

    const msgs = (data.messages || []).filter((m) => m && m.id && m.channelId);
    const lastAt = new Map();
    for (const m of msgs) if (!m.parentId || m.alsoInChannel) lastAt.set(m.channelId, Math.max(lastAt.get(m.channelId) || 0, num(m.at, 0)));

    const channelIds = new Set();
    const usedNames = new Set();
    for (const c of data.channels || []) {
      if (!c || !c.id) continue;
      const members = [...new Set((c.members || []).filter((id) => userIds.has(id)))];
      let type = ['public', 'private', 'dm', 'group'].includes(c.type) ? c.type : 'public';
      if (type === 'dm' && members.length > 2) type = 'group';
      const dmLike = type === 'dm' || type === 'group';
      let name = dmLike ? '' : str(c.name, 80) || `canal-${c.id.slice(-6)}`;
      if (!dmLike) { while (usedNames.has(name)) name = `${name}-${c.id.slice(-4)}`; usedNames.add(name); }
      let dmKey = dmLike ? [...members].sort().join(',') : null;
      if (dmKey && await db.get('SELECT 1 AS x FROM channels WHERE dm_key = ?', [dmKey])) dmKey = null; // duplicate legacy DM: keep it, unkeyed
      await db.run(`INSERT INTO channels (id, name, type, topic, description, created_by, created_at, archived, is_default, last_message_at, dm_key)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [c.id, name, type, str(c.topic, 250), str(c.description, 1000), c.createdBy || null, num(c.createdAt, now), c.archived ? 1 : 0,
        c.isDefault ? 1 : 0, lastAt.get(c.id) || null, dmKey]);
      channelIds.add(c.id);
      counts.channels++;
      for (const uid of members) {
        const read = num(data.reads?.[uid]?.[c.id], 0);
        await db.run('INSERT INTO channel_members (channel_id, user_id, joined_at, last_read_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', [c.id, uid, num(c.createdAt, now), read]);
        counts.members++;
      }
    }

    const fileOwner = new Map();
    for (const m of msgs) {
      if (!channelIds.has(m.channelId)) continue;
      const files = Array.isArray(m.files) ? m.files.filter((f) => f && f.id).map((f) => ({ id: f.id, name: str(f.name, 200), size: num(f.size, 0), mime: str(f.mime || 'application/octet-stream', 100), width: null, height: null })) : [];
      files.forEach((f) => fileOwner.set(f.id, m.id));
      const at = num(m.at, now);
      await db.run(`INSERT INTO messages (id, channel_id, user_id, text, subtype, system, parent_id, also_in_channel, files, edited_at, deleted, pinned_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      [m.id, m.channelId, m.userId || null, m.deleted ? '' : str(m.text, 40000), m.system ? 'legacy_system' : null, m.system ? 1 : 0,
        m.parentId || null, m.parentId && m.alsoInChannel ? 1 : 0, files.length && !m.deleted ? JSON.stringify(files) : null,
        m.edited ? at : null, m.deleted ? 1 : 0, m.pinned ? at : null, at]);
      counts.messages++;
      if (!m.deleted && m.reactions && typeof m.reactions === 'object') {
        for (const [emoji, users] of Object.entries(m.reactions)) {
          for (const uid of Array.isArray(users) ? users : []) {
            await db.run('INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', [m.id, uid, str(emoji, 64), at]);
            counts.reactions++;
          }
        }
      }
    }
    // thread counters
    const parents = await db.all('SELECT DISTINCT parent_id AS id FROM messages WHERE parent_id IS NOT NULL');
    for (const { id } of parents) {
      const stats = await db.get('SELECT COUNT(*) AS n, MAX(created_at) AS last FROM messages WHERE parent_id = ? AND deleted = 0', [id]);
      const users = (await db.all('SELECT user_id, MAX(created_at) AS t FROM messages WHERE parent_id = ? AND deleted = 0 AND user_id IS NOT NULL GROUP BY user_id ORDER BY t, user_id', [id])).map((r) => r.user_id);
      await db.run('UPDATE messages SET reply_count = ?, last_reply_at = ?, reply_users = ? WHERE id = ?', [stats.n, stats.last || null, JSON.stringify(users), id]);
    }

    for (const f of data.files || []) {
      if (!f || !f.id || !f.disk) continue;
      await db.run(`INSERT INTO files (id, channel_id, message_id, user_id, kind, name, size, mime, disk, created_at)
        VALUES (?, ?, ?, ?, 'file', ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      [f.id, f.channelId || null, fileOwner.get(f.id) || null, f.by || null, str(f.name, 200), num(f.size, 0), str(f.mime || 'application/octet-stream', 100), path.basename(String(f.disk)), num(f.at, now)]);
      counts.files++;
    }

    for (const i of data.invites || []) {
      if (!i || !i.tokenHash) continue;
      const maxUses = i.maxUses === undefined ? 1 : i.maxUses; // older invites were single-use
      await db.run(`INSERT INTO invites (id, token_hash, role, channel_ids, company, created_by, created_at, expires_at, used, revoked, max_uses, uses, url)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      [i.id || newId('inv'), i.tokenHash, ['member', 'guest', 'admin'].includes(i.role) ? i.role : 'member', JSON.stringify(Array.isArray(i.channelIds) ? i.channelIds : []),
        str(i.company, 80), i.by || null, num(i.at, now), i.expires === null || i.expires === undefined ? null : num(i.expires, null),
        i.used ? 1 : 0, i.revoked ? 1 : 0, maxUses === null ? null : num(maxUses, 1), num(i.uses, 0), i.url || null]);
      counts.invites++;
    }

    for (const r of data.resets || []) {
      if (!r || !r.tokenHash || !userIds.has(r.userId)) continue;
      await db.run('INSERT INTO resets (token_hash, user_id, expires_at, used, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
        [r.tokenHash, r.userId, num(r.expires, 0), r.used ? 1 : 0, num(r.expires, now) - 24 * 36e5]);
      counts.resets++;
    }

    await db.setSetting('legacy_import', { at: now, from: 'db.json', counts });
  });
  if (log) log(`Datos anteriores importados: ${counts.users} personas, ${counts.channels} conversaciones, ${counts.messages} mensajes.`);
  return counts;
}

module.exports = { importLegacy };
