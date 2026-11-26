// THE single place for privacy rules. Guests (clients) only ever see the channels they belong to, the people in
// those channels, and the workspace's built-in bots. Members/admins see every public channel plus the private ones they belong to.
//
// PostgreSQL: every function that reads the database is async. ALWAYS `await` the boolean checks
// (isMember, canSeeChannel, canPost, canSeeUser, canDM, canSeeFile, canSeeTask, canAssignTask, guestDmAllowed):
// an un-awaited Promise is truthy and would grant access.
const db = require('../db');

// Every user column except the password hash — user objects handed around the app never carry it.
const USER_COLS = `id, email, name, display_name, title, pronouns, phone, tz, avatar_file_id, role, company, org_id, is_bot, bot_key,
  bot_owner_id, deactivated, status_emoji, status_text, status_expires_at, guest_expires_at, created_at`;

const isOwner = (u) => !!u && u.role === 'owner';
const isAdmin = (u) => !!u && (u.role === 'owner' || u.role === 'admin');
const isGuest = (u) => !!u && u.role === 'guest';
const isBot = (u) => !!u && !!u.is_bot;
const isActive = (u) => !!u && !u.deactivated && !(u.role === 'guest' && u.guest_expires_at && u.guest_expires_at <= Date.now());

async function getUser(id) {
  if (!id || typeof id !== 'string') return null;
  return (await db.get(`SELECT ${USER_COLS} FROM users WHERE id = ?`, [id])) || undefined;
}
const getUserByEmail = (email) => db.get(`SELECT ${USER_COLS} FROM users WHERE lower(email) = lower(?)`, [String(email || '').trim().toLowerCase()]);
async function getChannel(id) {
  if (!id || typeof id !== 'string') return null;
  return db.get('SELECT * FROM channels WHERE id = ?', [id]);
}
const asChannel = async (ch) => (typeof ch === 'string' ? getChannel(ch) : ch);
const uid = (u) => (typeof u === 'string' ? u : u && u.id);

async function isMember(user, channel) {
  const u = uid(user); const c = typeof channel === 'string' ? channel : channel && channel.id;
  if (!u || !c) return false;
  return !!(await db.get('SELECT 1 AS x FROM channel_members WHERE channel_id = ? AND user_id = ?', [c, u]));
}

// Can the user see this conversation at all (read history, files, search hits, preview)?
async function canSeeChannel(user, channel) {
  const ch = await asChannel(channel);
  if (!user || !ch) return false;
  if (await isMember(user, ch)) return true;
  return ch.type === 'public' && !isGuest(user) && !ch.archived;
}

// Can the user post a new message here? threadReply: replies are allowed in admin-only channels.
async function canPost(user, channel, { threadReply = false } = {}) {
  const ch = await asChannel(channel);
  if (!user || !ch || ch.archived || !(await isMember(user, ch))) return false;
  if (ch.posting_policy === 'admins' && !threadReply && !isAdmin(user) && !isBot(user)) return false;
  return true;
}

// SQL fragment restricting a channel id column to what `user` can see. Use inside WHERE: `${f.sql}` with f.params.
// (synchronous: it only builds SQL)
function visibleChannelsSql(user, column = 'channel_id') {
  if (isGuest(user)) {
    return { sql: `${column} IN (SELECT channel_id FROM channel_members WHERE user_id = ?)`, params: [user.id] };
  }
  return {
    sql: `(${column} IN (SELECT channel_id FROM channel_members WHERE user_id = ?) OR ${column} IN (SELECT id FROM channels WHERE type = 'public' AND archived = 0))`,
    params: [user.id],
  };
}

async function visibleChannelIds(user) {
  if (!user) return [];
  const f = visibleChannelsSql(user, 'id');
  return (await db.all(`SELECT id FROM channels WHERE ${f.sql}`, f.params)).map((r) => r.id);
}

async function memberChannelIds(user) {
  const u = uid(user);
  return u ? (await db.all('SELECT channel_id FROM channel_members WHERE user_id = ?', [u])).map((r) => r.channel_id) : [];
}

// Workspace apps a guest may always see: built-in bots (no owner — the AI assistant, search, system notices).
// Apps someone installed (bot_owner_id set) are only visible to guests who share a conversation with them.
const GUEST_BOT_SQL = 'is_bot = 1 AND bot_owner_id IS NULL';

// People the user may see (profiles, presence, DMs). Non-guests see everyone.
async function visibleUserIds(user) {
  if (!user) return [];
  if (!isGuest(user)) return (await db.all('SELECT id FROM users')).map((r) => r.id);
  return (await db.all(`SELECT DISTINCT cm2.user_id AS id FROM channel_members cm1
      JOIN channel_members cm2 ON cm2.channel_id = cm1.channel_id WHERE cm1.user_id = ?
    UNION SELECT id FROM users WHERE ${GUEST_BOT_SQL}
    UNION SELECT ?::text`, [user.id, user.id])).map((r) => r.id);
}

async function canSeeUser(user, targetId) {
  if (!user || !targetId || typeof targetId !== 'string') return false;
  if (!isGuest(user) || user.id === targetId) return !!(await db.get('SELECT 1 AS x FROM users WHERE id = ?', [targetId]));
  return !!(await db.get(`SELECT 1 AS x FROM users t WHERE t.id = ? AND ((t.is_bot = 1 AND t.bot_owner_id IS NULL) OR EXISTS (
      SELECT 1 FROM channel_members a JOIN channel_members b ON b.channel_id = a.channel_id WHERE a.user_id = ? AND b.user_id = t.id))`,
  [targetId, user.id]));
}

// Mentions: of these user ids, the ones `author` may mention (and so notify). The same reach as canSeeUser — a guest
// typing a raw <@usr_x> token for someone outside their channels mentions nobody. No author (system) keeps them all.
async function mentionableUserIds(author, ids) {
  const list = JSON.stringify([...new Set((ids || []).filter((x) => typeof x === 'string'))]);
  if (list === '[]') return [];
  const want = new Set(JSON.parse(list));
  if (!author || !isGuest(author)) return (await db.all('SELECT id FROM users WHERE id IN (SELECT value FROM bz_each(?))', [list])).map((r) => r.id).filter((id) => want.has(id));
  return (await db.all(`SELECT t.id FROM users t WHERE t.id IN (SELECT value FROM bz_each(?)) AND (t.id = ? OR (t.is_bot = 1 AND t.bot_owner_id IS NULL)
      OR EXISTS (SELECT 1 FROM channel_members a JOIN channel_members b ON b.channel_id = a.channel_id WHERE a.user_id = ? AND b.user_id = t.id))`,
  [list, author.id, author.id])).map((r) => r.id);
}
// User groups (<!subteam^…>) can only be mentioned by non-guests. (synchronous)
const canMentionGroups = (author) => !author || !isGuest(author);

// People who share a public/private channel (never a DM) with this user, the user included.
async function channelPeerIds(user) {
  const u = uid(user);
  if (!u) return new Set();
  return new Set([u, ...(await db.all(`SELECT DISTINCT b.user_id AS id FROM channel_members a
    JOIN channels c ON c.id = a.channel_id AND c.type IN ('public', 'private')
    JOIN channel_members b ON b.channel_id = a.channel_id WHERE a.user_id = ?`, [u])).map((r) => r.id)]);
}

// Slack's guest DM rule: among these people (a DM / group DM), every guest must share a public/private channel with
// every other human. One aggregate query, whatever the group size.
async function guestDmAllowed(userIds) {
  const list = JSON.stringify([...new Set((userIds || []).filter(Boolean))]);
  return !(await db.get(`WITH p AS (SELECT id, role FROM users WHERE is_bot = 0 AND id IN (SELECT value FROM bz_each(?)))
    SELECT 1 AS x FROM p g JOIN p o ON o.id <> g.id WHERE g.role = 'guest' AND NOT EXISTS (
      SELECT 1 FROM channel_members a JOIN channels c ON c.id = a.channel_id AND c.type IN ('public', 'private')
      JOIN channel_members b ON b.channel_id = a.channel_id AND b.user_id = o.id WHERE a.user_id = g.id) LIMIT 1`, [list]));
}

// May `user` open a DM / group DM with these people? All must be visible and active. Guests only reach people they
// share a channel with (an old DM or group never grants new DMs) and the apps they can see.
async function canDM(user, targetIds) {
  if (!user || !Array.isArray(targetIds)) return false;
  const guest = isGuest(user);
  const visible = guest ? await channelPeerIds(user) : new Set(await visibleUserIds(user));
  for (const id of targetIds) {
    if (id === user.id) continue;
    const t = await getUser(id);
    if (!t || !isActive(t)) return false;
    if (!visible.has(id) && !(guest && t.is_bot && (await canSeeUser(user, id)))) return false;
  }
  return true;
}

// Files: attachments follow their conversation; avatars follow the owner's visibility; features add rules per kind.
// A rule is fn(user, file) -> boolean | Promise<boolean>; it is awaited.
const fileRules = new Map();
function registerFileRule(kind, fn) { fileRules.set(kind, fn); }
async function canSeeFile(user, file) {
  if (!user || !file) return false;
  const rule = fileRules.get(file.kind);
  if (rule) {
    try { return !!(await rule(user, file)); } catch (e) { console.error('[access] file rule', e); return false; }
  }
  if (file.kind === 'avatar') return canSeeUser(user, file.user_id);
  if (file.channel_id) return canSeeChannel(user, file.channel_id);
  return file.user_id === user.id;
}

// Users whose sockets should receive events about a channel (members, plus every non-guest for public channels).
async function channelAudienceIds(channel) {
  const ch = await asChannel(channel);
  if (!ch) return [];
  if (ch.type === 'public' && !ch.archived) {
    return (await db.all(`SELECT id FROM users WHERE deactivated = 0 AND (role <> 'guest' OR id IN (SELECT user_id FROM channel_members WHERE channel_id = ?))`, [ch.id])).map((r) => r.id);
  }
  return (await db.all('SELECT user_id FROM channel_members WHERE channel_id = ?', [ch.id])).map((r) => r.user_id);
}

// ---------- tasks ----------
// A task linked to a conversation follows that conversation. Without one, tasks synced from ClickUp are internal
// (every non-guest) and personal tasks belong to their creator and assignees. Guests only ever see the tasks of the
// conversations they belong to — never internal or personal ones, even when assigned.
// SQL fragment over a tasks table alias (default `t`): `${f.sql}` with f.params. (synchronous: it only builds SQL)
function visibleTasksSql(user, alias = 't') {
  if (!user) return { sql: 'FALSE', params: [] };
  if (isGuest(user)) return { sql: `${alias}.channel_id IN (SELECT channel_id FROM channel_members WHERE user_id = ?)`, params: [user.id] };
  const ch = visibleChannelsSql(user, `${alias}.channel_id`);
  return {
    sql: `((${alias}.channel_id IS NOT NULL AND ${ch.sql}) OR (${alias}.channel_id IS NULL AND (${alias}.source <> 'native'
      OR ${alias}.creator_id = ? OR EXISTS (SELECT 1 FROM task_assignees ta WHERE ta.task_id = ${alias}.id AND ta.user_id = ?))))`,
    params: [...ch.params, user.id, user.id],
  };
}

async function canSeeTask(user, task) {
  if (!user || !task) return false;
  if (task.channel_id) return canSeeChannel(user, task.channel_id);
  if (isGuest(user)) return false;
  if (task.source && task.source !== 'native') return true;
  if (task.creator_id === user.id) return true;
  return !!(await db.get('SELECT 1 AS x FROM task_assignees WHERE task_id = ? AND user_id = ?', [task.id, user.id]));
}

// May `actor` assign `assigneeId` to a task linked to `channel` (null = personal / internal task)? Assignees are
// active people who can see the task. Guests never assign anyone but themselves, and a guest can only be assigned
// to tasks of a conversation they belong to.
async function canAssignTask(actor, assigneeId, channel) {
  const t = await getUser(assigneeId);
  if (!actor || !t || !isActive(t) || t.is_bot) return false;
  if (t.id !== actor.id && isGuest(actor)) return false;
  if (!channel) return !isGuest(t);
  return canSeeChannel(t, channel);
}

module.exports = {
  USER_COLS, isOwner, isAdmin, isGuest, isBot, isActive, getUser, getUserByEmail, getChannel, isMember, canSeeChannel, canPost,
  visibleChannelsSql, visibleChannelIds, memberChannelIds, visibleUserIds, canSeeUser, mentionableUserIds, canMentionGroups, channelPeerIds, guestDmAllowed, canDM, registerFileRule, canSeeFile,
  channelAudienceIds, visibleTasksSql, canSeeTask, canAssignTask,
};
