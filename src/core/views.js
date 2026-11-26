// Wire formats sent to clients (publicUser, chView, msgView) + extension hooks so features can add fields.
//   views.extendUser(fn(viewer, userViews[], rows[]))  mutate/add per-viewer user fields
//   views.extendChannel(fn(user, chViews[], rows[]))  add per-user channel fields (starred, muted, sectionId…)
//   views.extendMessage(fn(msgViews[], rows[]))       add viewer-independent message fields (messages are broadcast)
//   views.extendBootstrap(fn(user, payload))         add keys to the socket bootstrap payload
// Hooks may be async: they are awaited one after another, in registration order. A hook that throws is logged and skipped.
// publicUser() is a pure formatter (synchronous); every function that reads the database is async.
const db = require('../db');
const access = require('./access');
const { parseJson } = require('./util');

const ext = { user: [], channel: [], message: [], bootstrap: [] };
async function runExt(list, ...a) {
  for (const fn of list) {
    try { await fn(...a); } catch (e) { console.error('[views] extension', e); }
  }
}

const inList = (ids) => JSON.stringify([...ids]);

// ---------- users ----------
function publicUser(u, viewer) {
  if (!u) return null;
  const self = viewer && viewer.id === u.id;
  const showEmail = !u.is_bot && (self || (viewer ? !access.isGuest(viewer) : false));
  const statusLive = u.status_expires_at && u.status_expires_at <= Date.now() ? null : u;
  return {
    id: u.id,
    name: u.name,
    displayName: u.display_name || '',
    email: showEmail ? u.email : '',
    title: u.title || '',
    pronouns: u.pronouns || '',
    tz: u.tz || '',
    role: u.role,
    company: u.company || '',
    orgId: u.org_id || null,
    isBot: !!u.is_bot,
    deactivated: !!u.deactivated,
    status: statusLive && (statusLive.status_emoji || statusLive.status_text)
      ? { emoji: u.status_emoji || '', text: u.status_text || '', expiresAt: u.status_expires_at || null } : null,
    avatarUrl: u.avatar_file_id ? `/files/${u.avatar_file_id}` : null,
    createdAt: u.created_at,
    ...(self ? { phone: u.phone || '', guestExpiresAt: u.guest_expires_at || null } : {}),
  };
}

async function userViews(viewer, rows) {
  const out = rows.map((u) => publicUser(u, viewer));
  await runExt(ext.user, viewer, out, rows);
  return out;
}

// All users the viewer may see, as views.
async function visibleUsers(viewer) {
  const rows = access.isGuest(viewer)
    ? await db.all(`SELECT ${access.USER_COLS} FROM users WHERE id IN (SELECT value FROM bz_each(?))`, [inList(await access.visibleUserIds(viewer))])
    : await db.all(`SELECT ${access.USER_COLS} FROM users`);
  return userViews(viewer, rows);
}

// ---------- channels ----------
const UNREAD_SQL = `SELECT cm.channel_id AS id, cm.last_read_at,
  (SELECT COUNT(*) FROM messages m WHERE m.channel_id = cm.channel_id AND m.created_at > cm.last_read_at AND m.deleted = 0 AND m.system = 0
     AND (m.user_id IS NULL OR m.user_id <> cm.user_id) AND (m.parent_id IS NULL OR m.also_in_channel = 1)) AS unread,
  (SELECT COUNT(DISTINCT mm.message_id) FROM message_mentions mm JOIN messages m ON m.id = mm.message_id
     WHERE mm.channel_id = cm.channel_id AND mm.created_at > cm.last_read_at AND mm.user_id IN (cm.user_id, '!here', '!channel', '!everyone')
       AND m.deleted = 0 AND (m.user_id IS NULL OR m.user_id <> cm.user_id) AND (m.parent_id IS NULL OR m.also_in_channel = 1)) AS mentions
  FROM channel_members cm WHERE cm.user_id = ? AND cm.channel_id IN (SELECT value FROM bz_each(?))`;

async function channelViews(user, rows) {
  if (!rows.length) return [];
  const ids = rows.map((c) => c.id);
  const members = new Map(ids.map((id) => [id, []]));
  for (const r of await db.all('SELECT channel_id, user_id FROM channel_members WHERE channel_id IN (SELECT value FROM bz_each(?)) ORDER BY joined_at, user_id', [inList(ids)])) {
    members.get(r.channel_id)?.push(r.user_id);
  }
  const reads = new Map((await db.all(UNREAD_SQL, [user.id, inList(ids)])).map((r) => [r.id, r]));
  const out = rows.map((c) => {
    const r = reads.get(c.id);
    const m = members.get(c.id) || [];
    const isDmLike = c.type === 'dm' || c.type === 'group';
    return {
      id: c.id,
      name: c.name,
      type: c.type,
      topic: c.topic || '',
      description: c.description || '',
      members: m,
      memberCount: m.length,
      isMember: !!r,
      archived: !!c.archived,
      isDefault: !!c.is_default,
      createdBy: c.created_by,
      createdAt: c.created_at,
      postingPolicy: c.posting_policy || 'all',
      unread: r ? r.unread : 0,
      mentions: r ? (isDmLike ? r.unread : r.mentions) : 0,
      lastReadAt: r ? r.last_read_at : 0,
      lastMessageAt: c.last_message_at || null,
    };
  });
  await runExt(ext.channel, user, out, rows);
  return out;
}
const chView = async (user, ch) => (ch ? (await channelViews(user, [ch]))[0] : null);

// Every conversation the user can see, as views.
async function visibleChannels(user) {
  const f = access.visibleChannelsSql(user, 'id');
  return channelViews(user, await db.all(`SELECT * FROM channels WHERE ${f.sql} ORDER BY created_at, id`, f.params));
}

// ---------- messages ----------
async function messageViews(rows) {
  if (!rows.length) return [];
  const ids = rows.map((m) => m.id);
  const reacts = new Map();
  // reactions has no insertion-order column: ctid (physical position) breaks created_at ties like SQLite's rowid did
  for (const r of await db.all('SELECT message_id, user_id, emoji FROM reactions WHERE message_id IN (SELECT value FROM bz_each(?)) ORDER BY created_at, ctid', [inList(ids)])) {
    let m = reacts.get(r.message_id);
    if (!m) { m = {}; reacts.set(r.message_id, m); }
    (m[r.emoji] = m[r.emoji] || []).push(r.user_id);
  }
  const out = rows.map((m) => {
    const deleted = !!m.deleted;
    return {
      id: m.id,
      channelId: m.channel_id,
      userId: m.user_id,
      text: deleted ? '' : m.text,
      subtype: m.subtype || null,
      system: !!m.system,
      parentId: m.parent_id || null,
      alsoInChannel: !!m.also_in_channel,
      at: m.created_at,
      editedAt: m.edited_at || null,
      edited: !!m.edited_at,
      deleted,
      pinned: !!m.pinned_at,
      pinnedBy: m.pinned_by || null,
      reactions: deleted ? {} : (reacts.get(m.id) || {}),
      files: deleted ? [] : parseJson(m.files, []),
      blocks: deleted ? null : parseJson(m.blocks, null),
      replyCount: m.reply_count || 0,
      replyUsers: parseJson(m.reply_users, []).slice(-5),
      lastReplyAt: m.last_reply_at || null,
    };
  });
  await runExt(ext.message, out, rows);
  return out;
}
const msgView = async (row) => (row ? (await messageViews([row]))[0] : null);
async function getMessage(id) {
  if (!id || typeof id !== 'string') return null;
  return db.get('SELECT * FROM messages WHERE id = ?', [id]);
}

module.exports = {
  publicUser, userViews, visibleUsers, chView, channelViews, visibleChannels, msgView, messageViews, getMessage,
  extendUser: (fn) => ext.user.push(fn),
  extendChannel: (fn) => ext.channel.push(fn),
  extendMessage: (fn) => ext.message.push(fn),
  extendBootstrap: (fn) => ext.bootstrap.push(fn),
  runBootstrap: (user, payload) => runExt(ext.bootstrap, user, payload),
};
