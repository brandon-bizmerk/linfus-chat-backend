// Shared conversation operations used by several features (channels, invites/setup, bots, AI…):
// channel creation, membership changes (with system messages, rooms and realtime fan-out) and DM find-or-create.
// nameTaken / createChannel / addMembers / removeMember / openDm are async (await them).
const db = require('../db');
const access = require('./access');
const bus = require('./bus');
const rt = require('./realtime');
const messages = require('./messages');
const { newId, AppError, uniq } = require('./util');

const MAX_GROUP = 100; // people in a group DM, including yourself
const err = (msg, code, status = 400) => new AppError(msg, { status, code });

// Slack-style channel names: lowercase, no spaces, letters (incl. Spanish accents), numbers, - and _.
function normalizeName(name) {
  return String(name || '').toLowerCase().trim()
    .replace(/[^a-z0-9ñáéíóúü_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}
const nameTaken = async (name, exceptId = null) => !!(await db.get("SELECT 1 AS x FROM channels WHERE name = ? AND type IN ('public','private') AND id IS DISTINCT FROM ?", [name, exceptId]));
const displayName = (u) => (u && (u.display_name || u.name)) || 'Alguien';

/**
 * createChannel({name, type:'public'|'private', topic, description, createdBy, isDefault, memberIds, postingPolicy, silent})
 * Resolves to the channel row. Emits 'channel.created' and realtime updates.
 */
async function createChannel({ name, type = 'public', topic = '', description = '', createdBy = null, isDefault = false, memberIds = [], postingPolicy = 'all', silent = false }) {
  const clean = normalizeName(name);
  if (!clean) throw err('Escribe un nombre válido para el canal', 'bad_name');
  if (!['public', 'private'].includes(type)) throw err('Tipo de canal inválido', 'bad_type');
  const id = newId('cnv');
  const now = Date.now();
  const members = uniq([createdBy, ...memberIds].filter(Boolean));
  await db.tx(async () => {
    // checked inside the (serialised) transaction so two concurrent creations cannot both take the name
    if (await nameTaken(clean)) throw err('Ya existe un canal con ese nombre', 'name_taken');
    await db.run(`INSERT INTO channels (id, name, type, topic, description, created_by, created_at, is_default, posting_policy)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, clean, type, String(topic || '').replace(/\u0000/g, '').slice(0, 250), String(description || '').replace(/\u0000/g, '').slice(0, 1000), createdBy, now, isDefault ? 1 : 0, postingPolicy === 'admins' ? 'admins' : 'all']);
    for (const uid of members) await db.run('INSERT INTO channel_members (channel_id, user_id, joined_at, last_read_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', [id, uid, now, now]);
  });
  const ch = await access.getChannel(id);
  rt.joinChannel(members, id);
  if (!silent && createdBy) {
    await messages.systemMessage(ch, `${displayName(await access.getUser(createdBy))} creó el canal`, { actorId: createdBy, subtype: 'channel_create' });
  }
  await rt.emitChannel(ch, { fullFor: members });
  await bus.emit('channel.created', { channel: ch, actorId: createdBy });
  return ch;
}

// Features add membership rules (e.g. single-channel guests): addGuard(fn(channel, userIds, {actorId, dm})) throws an AppError
// to reject (may be async; guards are awaited one after another). openDm runs them too before creating a DM / group DM,
// with channel = {id: null, type}.
const addGuards = [];
function addGuard(fn) { addGuards.push(fn); }

const guestIdsOf = async (channelId) => (await db.all("SELECT cm.user_id FROM channel_members cm JOIN users u ON u.id = cm.user_id WHERE cm.channel_id = ? AND u.role = 'guest'", [channelId])).map((r) => r.user_id);

/**
 * Add people to a channel. Resolves to the ids actually added. Posts "X se unió al canal" / "X agregó a Y".
 * opts: {actorId, silent}
 */
async function addMembers(channel, userIds, { actorId = null, silent = false } = {}) {
  const ch = typeof channel === 'string' ? await access.getChannel(channel) : channel;
  if (!ch) throw err('Esa conversación no existe', 'not_found', 404);
  const want = uniq([].concat(userIds || []).filter((x) => typeof x === 'string' && x));
  for (const g of addGuards) await g(ch, want, { actorId });
  const now = Date.now();
  const added = [];
  await db.tx(async () => {
    // group cap, checked under the write lock so two concurrent adds can never exceed it
    if (ch.type === 'group') {
      const { n } = await db.get('SELECT count(*) AS n FROM channel_members WHERE channel_id = ?', [ch.id]);
      const have = new Set((await db.all('SELECT user_id FROM channel_members WHERE channel_id = ? AND user_id IN (SELECT value FROM bz_each(?))', [ch.id, JSON.stringify(want)])).map((r) => r.user_id));
      if (n + want.filter((id) => !have.has(id)).length > MAX_GROUP) throw err(`Un grupo puede tener máximo ${MAX_GROUP} personas`, 'too_many', 400);
    }
    for (const uid of want) {
      const u = await access.getUser(uid);
      if (!u || u.deactivated) continue;
      const r = await db.run('INSERT INTO channel_members (channel_id, user_id, joined_at, last_read_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', [ch.id, uid, now, now]);
      if (r.changes) added.push(u);
    }
  });
  if (!added.length) return [];
  const ids = added.map((u) => u.id);
  rt.joinChannel(ids, ch.id);
  if (!silent && ch.type !== 'dm' && ch.type !== 'group') {
    const actor = actorId ? await access.getUser(actorId) : null;
    for (const u of added) {
      const text = actor && actor.id !== u.id ? `${displayName(actor)} agregó a ${displayName(u)}` : `${displayName(u)} se unió al canal`;
      await messages.systemMessage(ch, text, { actorId: u.id, subtype: actor && actor.id !== u.id ? 'channel_add' : 'channel_join' });
    }
  }
  await rt.emitChannel(ch, { fullFor: ids });
  // guests in this channel can now see the new people (and the new people see the channel's members)
  const guestIds = await guestIdsOf(ch.id);
  if (guestIds.length) rt.refreshUsers(uniq([...guestIds, ...ids]));
  for (const u of added) await bus.emit('member.joined', { channel: ch, userId: u.id, actorId });
  return ids;
}

// Remove someone from a channel ("X salió del canal" / "X quitó a Y"). Resolves to true when they were a member.
async function removeMember(channel, userId, { actorId = null, silent = false } = {}) {
  const ch = typeof channel === 'string' ? await access.getChannel(channel) : channel;
  if (!ch) throw err('Esa conversación no existe', 'not_found', 404);
  const u = await access.getUser(userId);
  const r = await db.run('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?', [ch.id, userId]);
  if (!r.changes) return false;
  rt.leaveChannel(userId, ch.id);
  if (!silent && u) {
    const actor = actorId && actorId !== userId ? await access.getUser(actorId) : null;
    await messages.systemMessage(ch, actor ? `${displayName(actor)} quitó a ${displayName(u)} del canal` : `${displayName(u)} salió del canal`,
      { actorId: userId, subtype: actor ? 'channel_remove' : 'channel_leave' });
  }
  const stillSees = !!u && (await access.canSeeChannel(u, ch));
  await rt.emitChannel(ch, stillSees ? { fullFor: [userId] } : { removedFor: [userId] });
  if (u && access.isGuest(u)) rt.refreshUsers(userId);
  const guestIds = await guestIdsOf(ch.id);
  if (guestIds.length) rt.refreshUsers(guestIds);
  await bus.emit('member.left', { channel: ch, userId, actorId });
  return true;
}

/**
 * Find or create the DM (1:1 or self) / group DM (3..100 people incl. the requester) for exactly these people.
 * Resolves to {channel, created}.
 */
async function openDm(user, userIds) {
  const targets = uniq((Array.isArray(userIds) ? userIds : []).map(String).filter(Boolean)).filter((id) => id !== user.id);
  const ids = uniq([user.id, ...targets]).sort();
  if (ids.length > MAX_GROUP) throw err(`Un grupo puede tener máximo ${MAX_GROUP} personas`, 'too_many');
  if (!(await access.canDM(user, targets))) throw err('No puedes enviar mensajes directos a esas personas', 'forbidden', 403);
  const type = ids.length <= 2 ? 'dm' : 'group';
  const key = ids.join(',');
  let ch = await db.get('SELECT * FROM channels WHERE dm_key = ?', [key]);
  if (ch) return { channel: ch, created: false };
  // same membership rules as adding people (e.g. a guest only joins DMs with people it shares a channel with)
  for (const g of addGuards) await g({ id: null, type, is_default: 0 }, ids, { actorId: user.id, dm: true });
  const id = newId('cnv');
  const now = Date.now();
  const created = await db.tx(async () => {
    // re-checked inside the serialised transaction: a concurrent openDm for the same people may have just created it
    const again = await db.get('SELECT * FROM channels WHERE dm_key = ?', [key]);
    if (again) return again;
    await db.run('INSERT INTO channels (id, name, type, created_by, created_at, dm_key) VALUES (?, ?, ?, ?, ?, ?)', [id, '', type, user.id, now, key]);
    for (const uid of ids) await db.run('INSERT INTO channel_members (channel_id, user_id, joined_at, last_read_at) VALUES (?, ?, ?, ?)', [id, uid, now, now]);
    return null;
  });
  if (created) return { channel: created, created: false };
  ch = await access.getChannel(id);
  rt.joinChannel(ids, id);
  await rt.emitChannel(ch, { fullFor: ids });
  if (access.isGuest(user) || await db.get("SELECT 1 AS x FROM users WHERE role = 'guest' AND id IN (SELECT value FROM bz_each(?))", [JSON.stringify(ids)])) rt.refreshUsers(ids);
  await bus.emit('channel.created', { channel: ch, actorId: user.id });
  return { channel: ch, created: true };
}

module.exports = { MAX_GROUP, normalizeName, nameTaken, displayName, createChannel, addGuard, addMembers, removeMember, openDm };
