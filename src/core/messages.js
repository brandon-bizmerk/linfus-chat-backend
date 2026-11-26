// THE message pipeline. Every message — typed by a person, posted by a bot, a workflow or the system — goes through
// createMessage(): validation, insert, thread counters, mentions, search index (generated `fts` column), bus event and
// realtime emit. Every function that touches the database is async: await it.
const db = require('../db');
const access = require('./access');
const views = require('./views');
const bus = require('./bus');
const rt = require('./realtime');
const mentions = require('./mentions');
const storage = require('./storage');
const { newId, AppError, parseJson, uniq } = require('./util');

const MAX_TEXT = 40000;
const MAX_BLOCKS_BYTES = 50000;
const USER_SUBTYPES = new Set(['me_message']);
const BROADCASTS = ['here', 'channel', 'everyone'];

const err = (msg, code, status = 400) => new AppError(msg, { status, code });
const cleanText = (t) => String(t ?? '').replace(/\u0000/g, '').slice(0, MAX_TEXT);

function splitArgs(a, b) {
  if (b === undefined) return { ctx: {}, o: a || {} };
  return { ctx: a || {}, o: b || {} };
}

function validBlocks(blocks) {
  if (blocks === undefined || blocks === null) return null;
  if (!Array.isArray(blocks)) throw err('Formato de bloques inválido', 'bad_blocks');
  const s = JSON.stringify(blocks);
  if (s.length > MAX_BLOCKS_BYTES) throw err('El mensaje es demasiado grande', 'too_large');
  return s;
}

const getRow = (id) => db.get('SELECT * FROM messages WHERE id = ?', [id]);

// Record who a message mentions. Every token is re-validated against its author (access rules): people the author
// cannot see and groups they may not use are dropped, so a raw token typed by hand never notifies anyone.
// Returns the parsed tokens with users = direct + group members, direct = the people named directly.
async function insertMentions(messageId, channelId, text, createdAt, author) {
  const raw = mentions.parse(text);
  const direct = await access.mentionableUserIds(author, raw.users);
  const groups = access.canMentionGroups(author) ? raw.groups : [];
  const targets = await mentions.targetUserIds({ ...raw, users: direct, groups });
  const existing = await access.mentionableUserIds(author, targets);
  const rows = [...existing, ...BROADCASTS.filter((k) => raw[k]).map((k) => `!${k}`)];
  for (const uid of rows) {
    await db.run('INSERT INTO message_mentions (message_id, channel_id, user_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', [messageId, channelId, uid, createdAt]);
  }
  return { ...raw, groups, direct, users: existing, resolvedUsers: existing };
}

// Recompute a thread parent's reply counters from its live replies.
async function recomputeThread(parentId) {
  const stats = await db.get('SELECT COUNT(*) AS n, MAX(created_at) AS last FROM messages WHERE parent_id = ? AND deleted = 0', [parentId]);
  const users = (await db.all(`SELECT user_id, MAX(created_at) AS t FROM messages WHERE parent_id = ? AND deleted = 0 AND user_id IS NOT NULL
    GROUP BY user_id ORDER BY t, user_id`, [parentId])).map((r) => r.user_id);
  await db.run('UPDATE messages SET reply_count = ?, last_reply_at = ?, reply_users = ? WHERE id = ?',
    [stats.n, stats.last || null, JSON.stringify(users.slice(-50)), parentId]);
}

// Pre-insert checks features add for people-authored (non-trusted) messages and edits:
// addValidator(fn({user, channel, text, parent, files, blocks, edit, message?})) — throw an AppError to reject.
// Validators may be async; they run one after another and are awaited.
const validators = [];
function addValidator(fn) { validators.push(fn); }
async function runValidators(info) { for (const fn of validators) await fn(info); }

/**
 * createMessage([ctx,] {channelId, userId, text, parentId, alsoInChannel, files, blocks, subtype, system, silent})
 * ctx: {user?, trusted?} — trusted (bots, system, workflows) skips membership/archive/posting checks.
 * silent: "Enviar sin notificar" — posted normally, but notifications skip it (mentions still count as unread).
 * Resolves to the msgView. Throws AppError with a Spanish message on invalid input.
 */
async function createMessage(a, b) {
  const { ctx, o } = splitArgs(a, b);
  const trusted = !!(ctx.trusted || o.trusted);
  const userId = o.userId !== undefined ? o.userId : (ctx.user ? ctx.user.id : null);
  const user = userId ? await access.getUser(userId) : null;
  if (!trusted && (!user || !access.isActive(user))) throw err('Tu sesión terminó. Vuelve a iniciar sesión.', 'unauthorized', 401);
  const ch = await access.getChannel(typeof o.channelId === 'string' ? o.channelId : (o.channelId ? String(o.channelId) : null));
  if (!ch) throw err('Esa conversación no existe', 'not_found', 404);
  let parent = null;
  if (o.parentId) {
    parent = await db.get('SELECT * FROM messages WHERE id = ? AND channel_id = ?', [String(o.parentId), ch.id]);
    if (parent && parent.parent_id) parent = await getRow(parent.parent_id); // no nested threads
    if (!parent || (parent.deleted && !parent.reply_count)) throw err('El mensaje original ya no existe', 'bad_parent');
  }
  if (!trusted) {
    if (!(await access.canSeeChannel(user, ch)) || !(await access.isMember(user, ch))) throw err('Únete al canal para escribir', 'not_member', 403);
    if (ch.archived) throw err('Canal archivado', 'archived', 403);
    if (!(await access.canPost(user, ch, { threadReply: !!parent }))) throw err('Solo los administradores pueden publicar en este canal', 'posting_restricted', 403);
  }
  const text = cleanText(o.text);
  const blocks = validBlocks(o.blocks);
  let subtype = o.subtype ? String(o.subtype).slice(0, 40) : null;
  if (subtype && !trusted && !USER_SUBTYPES.has(subtype)) subtype = null;
  const system = trusted && !!o.system;

  const fileIds = uniq((Array.isArray(o.files) ? o.files : []).map((f) => (typeof f === 'string' ? f : f && f.id)).filter(Boolean).map(String)).slice(0, 10);
  const fileRows = fileIds.length ? await db.all(`SELECT * FROM files WHERE id IN (SELECT value FROM bz_each(?)) AND channel_id = ? AND message_id IS NULL
    AND (user_id = ? OR ?::int = 1)`, [JSON.stringify(fileIds), ch.id, userId, trusted ? 1 : 0]) : [];
  if (fileIds.length && fileRows.length !== fileIds.length) throw err('Algún archivo adjunto ya no está disponible', 'bad_file');
  const filesJson = fileRows.map(storage.fileView);
  if (!text.trim() && !filesJson.length && !blocks) throw err('El mensaje está vacío', 'empty');
  if (!trusted) await runValidators({ user, channel: ch, text, parent, files: filesJson, blocks, edit: false });

  const now = Date.now();
  const id = newId('msg');
  const alsoInChannel = !!(parent && o.alsoInChannel);
  let mentionInfo;
  await db.tx(async () => {
    // the attachments must still be free (another message may have claimed them since the check above)
    for (const f of fileRows) {
      const r = await db.run('UPDATE files SET message_id = ? WHERE id = ? AND message_id IS NULL', [id, f.id]);
      if (!r.changes) throw err('Algún archivo adjunto ya no está disponible', 'bad_file');
    }
    await db.run(`INSERT INTO messages (id, channel_id, user_id, text, subtype, system, parent_id, also_in_channel, blocks, blocks_text, files, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, ch.id, userId, text, subtype, system ? 1 : 0, parent ? parent.id : null, alsoInChannel ? 1 : 0, blocks, blocksText(blocks), filesJson.length ? JSON.stringify(filesJson) : null, now]);
    if (parent) await recomputeThread(parent.id);
    if (!parent || alsoInChannel) await db.run('UPDATE channels SET last_message_at = ? WHERE id = ?', [now, ch.id]);
    mentionInfo = system ? { ...mentions.parse(''), direct: [] } : await insertMentions(id, ch.id, text, now, user);
    if (userId && !system && (!parent || alsoInChannel)) {
      await db.run('UPDATE channel_members SET last_read_at = GREATEST(last_read_at, ?) WHERE channel_id = ? AND user_id = ?', [now, ch.id, userId]);
    }
  });

  const row = await getRow(id);
  const view = await views.msgView(row);
  rt.toChannel(ch, 'message:new', view);
  let parentView = null;
  if (parent) {
    parentView = await views.msgView(await getRow(parent.id));
    rt.toChannel(ch, 'message:updated', parentView);
  }
  await bus.emit('message.created', { message: view, channel: ch, mentions: mentionInfo, user, parent: parentView, silent: !!o.silent });
  for (const f of fileRows) await bus.emit('file.shared', { file: f, message: view, channel: ch, user });
  return view;
}

// System notice in a conversation ("Ana se unió al canal"). actorId is kept as the message author for avatars.
async function systemMessage(channel, text, { actorId = null, subtype = null } = {}) {
  const ch = typeof channel === 'string' ? await access.getChannel(channel) : channel;
  if (!ch) return null;
  return createMessage({ trusted: true }, { channelId: ch.id, userId: actorId, text, subtype, system: true });
}

async function loadForWrite(user, id, { trusted = false } = {}) {
  const m = await getRow(String(id || ''));
  const ch = m && await access.getChannel(m.channel_id);
  if (!m || !ch) throw err('Ese mensaje no existe', 'not_found', 404);
  if (!trusted && (!(await access.canSeeChannel(user, ch)) || !(await access.isMember(user, ch)))) throw err('No tienes permiso para hacer esto', 'forbidden', 403);
  return { m, ch };
}

// updateMessage([ctx,] {id, text, blocks}) — only the author may edit (or trusted callers).
async function updateMessage(a, b) {
  const { ctx, o } = splitArgs(a, b);
  const trusted = !!ctx.trusted;
  const user = ctx.user || (o.userId ? await access.getUser(o.userId) : null);
  const { m, ch } = await loadForWrite(user, o.id, { trusted });
  if (m.deleted) throw err('Ese mensaje fue eliminado', 'deleted');
  if (m.system) throw err('Los mensajes del sistema no se pueden editar', 'forbidden', 403);
  if (!trusted && (!user || m.user_id !== user.id)) throw err('Solo puedes editar tus propios mensajes', 'forbidden', 403);
  if (!trusted && ch.archived) throw err('Canal archivado', 'archived', 403);
  const text = o.text !== undefined ? cleanText(o.text) : m.text;
  const blocks = o.blocks !== undefined ? validBlocks(o.blocks) : m.blocks;
  if (!text.trim() && !parseJson(m.files, []).length && !blocks) throw err('El mensaje está vacío', 'empty');
  if (!trusted) await runValidators({ user, channel: ch, text, parent: m.parent_id ? { id: m.parent_id } : null, files: [], blocks, edit: true, message: m });
  const now = Date.now();
  let mentionInfo;
  const author = m.user_id ? await access.getUser(m.user_id) : null;
  await db.tx(async () => {
    await db.run('UPDATE messages SET text = ?, blocks = ?, blocks_text = ?, edited_at = ? WHERE id = ?', [text, blocks, blocksText(blocks), now, m.id]);
    await db.run('DELETE FROM message_mentions WHERE message_id = ?', [m.id]);
    mentionInfo = await insertMentions(m.id, ch.id, text, m.created_at, author);
  });
  const view = await views.msgView(await getRow(m.id));
  rt.toChannel(ch, 'message:updated', view);
  await bus.emit('message.updated', { message: view, channel: ch, previous: { text: m.text }, mentions: mentionInfo, user });
  return view;
}

// deleteMessage([ctx,] {id}) — author or workspace admin (or trusted). Attached files are removed too.
async function deleteMessage(a, b) {
  const { ctx, o } = splitArgs(a, b);
  const trusted = !!ctx.trusted;
  const user = ctx.user || (o.userId ? await access.getUser(o.userId) : null);
  const { m, ch } = await loadForWrite(user, o.id, { trusted });
  if (m.deleted) return views.msgView(m);
  if (!trusted && (!user || (m.user_id !== user.id && !access.isAdmin(user)))) throw err('Solo puedes eliminar tus propios mensajes', 'forbidden', 403);
  let files = [];
  await db.tx(async () => {
    files = await db.all('SELECT * FROM files WHERE message_id = ?', [m.id]);
    await db.run("UPDATE messages SET deleted = 1, text = '', files = NULL, blocks = NULL, blocks_text = '', pinned_at = NULL, pinned_by = NULL WHERE id = ?", [m.id]);
    await db.run('DELETE FROM reactions WHERE message_id = ?', [m.id]);
    await db.run('DELETE FROM message_mentions WHERE message_id = ?', [m.id]);
    await db.run('DELETE FROM files WHERE message_id = ?', [m.id]);
    if (m.parent_id) await recomputeThread(m.parent_id);
  });
  files.forEach((f) => storage.remove(f.disk));
  const view = await views.msgView(await getRow(m.id));
  rt.toChannel(ch, 'message:updated', view);
  rt.toChannel(ch, 'message:deleted', { id: m.id, channelId: ch.id, parentId: m.parent_id || null });
  if (m.parent_id) {
    const pv = await views.msgView(await getRow(m.parent_id));
    if (pv) rt.toChannel(ch, 'message:updated', pv);
  }
  await bus.emit('message.deleted', { message: view, previous: { text: m.text, userId: m.user_id }, channel: ch, user });
  return view;
}

// Toggle an emoji reaction. Resolves to {view, added}.
const EMOJI_RE = /^[^\s<>"'`]{1,64}$/u;
async function toggleReaction(user, { id, emoji }) {
  const e = String(emoji || '').trim();
  if (!EMOJI_RE.test(e)) throw err('Emoji inválido', 'bad_emoji');
  const { m, ch } = await loadForWrite(user, id);
  if (m.deleted) throw err('Ese mensaje fue eliminado', 'deleted');
  // check + write in one transaction (serialised): two quick toggles never collide on the primary key
  const had = await db.tx(async () => {
    const h = await db.get('SELECT 1 AS x FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?', [m.id, user.id, e]);
    if (h) await db.run('DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?', [m.id, user.id, e]);
    else {
      const distinct = (await db.get('SELECT COUNT(DISTINCT emoji) AS n FROM reactions WHERE message_id = ?', [m.id])).n;
      if (distinct >= 50 && !(await db.get('SELECT 1 AS x FROM reactions WHERE message_id = ? AND emoji = ?', [m.id, e]))) throw err('Este mensaje ya tiene demasiadas reacciones', 'too_many');
      await db.run('INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)', [m.id, user.id, e, Date.now()]);
    }
    return !!h;
  });
  const view = await views.msgView(await getRow(m.id));
  rt.toChannel(ch, 'message:updated', view);
  await bus.emit(had ? 'reaction.removed' : 'reaction.added', { message: view, channel: ch, user, emoji: e });
  return { view, added: !had };
}

// Pin / unpin (members only; guests cannot pin). pinned: true|false|undefined(toggle)
async function setPinned(user, { id, pinned }) {
  if (access.isGuest(user)) throw err('Los invitados no pueden fijar mensajes', 'forbidden', 403);
  const { m, ch } = await loadForWrite(user, id);
  if (m.deleted) throw err('Ese mensaje fue eliminado', 'deleted');
  const next = pinned === undefined ? !m.pinned_at : !!pinned;
  await db.run('UPDATE messages SET pinned_at = ?, pinned_by = ? WHERE id = ?', [next ? Date.now() : null, next ? user.id : null, m.id]);
  const view = await views.msgView(await getRow(m.id));
  rt.toChannel(ch, 'message:updated', view);
  await bus.emit('message.pinned', { message: view, channel: ch, user, pinned: next });
  return view;
}

// ---------- reading ----------
const TOP = '(parent_id IS NULL OR also_in_channel = 1) AND (deleted = 0 OR reply_count > 0)';

const BIG = Number.MAX_SAFE_INTEGER;
// Cursor from a message id (exact position) or a timestamp. {t, r} compares as (created_at, seq).
async function cursorOf(channelId, v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'string' && !/^\d+$/.test(v)) {
    const row = await db.get('SELECT created_at, seq AS r FROM messages WHERE id = ? AND channel_id = ?', [v, channelId]);
    return row ? { t: row.created_at, r: row.r, num: false } : null;
  }
  const n = Number(v);
  return Number.isFinite(n) ? { t: n, r: 0, num: true } : null;
}

/**
 * Paginated channel history (top-level messages + thread replies also sent to the channel), oldest first.
 * {before, after, around}: message id or timestamp (ms). Resolves to {messages, hasMore (older exist), hasNewer}.
 */
async function history(channelId, { before, after, around, limit = 50 } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const cols = 'SELECT * FROM messages';
  // strictly older / newer than (t, r)
  const older = async (t, r, n) => (await db.all(`${cols} WHERE channel_id = ? AND ${TOP} AND (created_at < ? OR (created_at = ? AND seq < ?))
    ORDER BY created_at DESC, seq DESC LIMIT ?`, [channelId, t, t, r, n])).reverse();
  const newer = (t, r, n) => db.all(`${cols} WHERE channel_id = ? AND ${TOP} AND (created_at > ? OR (created_at = ? AND seq > ?))
    ORDER BY created_at ASC, seq ASC LIMIT ?`, [channelId, t, t, r, n]);
  const existsOlder = async (t, r) => !!(await db.get(`SELECT 1 AS x FROM messages WHERE channel_id = ? AND ${TOP} AND (created_at < ? OR (created_at = ? AND seq < ?)) LIMIT 1`, [channelId, t, t, r]));
  const existsNewer = async (t, r) => !!(await db.get(`SELECT 1 AS x FROM messages WHERE channel_id = ? AND ${TOP} AND (created_at > ? OR (created_at = ? AND seq > ?)) LIMIT 1`, [channelId, t, t, r]));
  let rows; let hasMore = false; let hasNewer = false;
  const ar = await cursorOf(channelId, around);
  const bf = await cursorOf(channelId, before);
  const af = await cursorOf(channelId, after);
  if (ar) {
    const half = Math.floor(lim / 2);
    let center = [];
    if (!ar.num) {
      const target = await db.get(`${cols} WHERE seq = ?`, [ar.r]);
      if (target && (target.parent_id === null || target.also_in_channel) && (!target.deleted || target.reply_count)) center = [target];
    }
    const pre = await older(ar.t, ar.num ? 0 : ar.r, half + 1);
    const nt = ar.num ? ar.t - 1 : ar.t; const nr = ar.num ? BIG : ar.r;
    const postWant = lim - half - center.length;
    const post = await newer(nt, nr, postWant + 1);
    hasMore = pre.length > half; hasNewer = post.length > postWant;
    rows = [...pre.slice(-half), ...center, ...post.slice(0, postWant)];
  } else if (af) {
    const r = await newer(af.t, af.num ? BIG : af.r, lim + 1);
    hasNewer = r.length > lim; rows = r.slice(0, lim);
    hasMore = rows.length ? await existsOlder(rows[0].created_at, rows[0].seq) : await existsOlder(af.t, af.num ? BIG : af.r + 1);
  } else {
    const t = bf ? bf.t : BIG; const rr = bf ? (bf.num ? 0 : bf.r) : BIG;
    const r = await older(t, rr, lim + 1);
    hasMore = r.length > lim; rows = r.slice(-lim);
    hasNewer = bf ? await existsNewer(rows.length ? rows[rows.length - 1].created_at : t, rows.length ? rows[rows.length - 1].seq : rr) : false;
  }
  return { messages: await views.messageViews(rows), hasMore, hasNewer };
}

// Thread: parent + replies (oldest first). Caller checks access to the channel.
async function thread(parentId, { limit = 1000 } = {}) {
  const p = await getRow(String(parentId || ''));
  if (!p) return null;
  const root = p.parent_id ? await getRow(p.parent_id) : p;
  if (!root) return null;
  const replies = await db.all('SELECT * FROM messages WHERE parent_id = ? AND (deleted = 0) ORDER BY created_at, seq LIMIT ?', [root.id, Math.min(Number(limit) || 1000, 5000)]);
  return { parent: await views.msgView(root), replies: await views.messageViews(replies), channelId: root.channel_id };
}

// Mark a conversation read up to `ts` (default now). Syncs the user's other devices.
async function markRead(user, channelId, ts) {
  const when = Number.isFinite(Number(ts)) && ts !== null && ts !== undefined ? Number(ts) : Date.now();
  if (typeof channelId !== 'string' || !channelId) return false;
  const r = await db.run('UPDATE channel_members SET last_read_at = ? WHERE channel_id = ? AND user_id = ?', [when, channelId, user.id]);
  if (!r.changes) return false;
  const ch = await access.getChannel(channelId);
  rt.toUser(user.id, 'channel:updated', await views.chView(user, ch));
  await bus.emit('channel.read', { user, channel: ch, at: when });
  return true;
}

// Plain text of a message's blocks/attachments, stored in messages.blocks_text (search) and used as the fallback text
// for notifications and previews. The feature that owns the block format registers the extractor (integrations).
// (synchronous: pure formatting)
let blockTextFn = null;
function registerBlockText(fn) { blockTextFn = fn; }
function blocksText(blocks) {
  if (!blocks || !blockTextFn) return '';
  try {
    const b = typeof blocks === 'string' ? parseJson(blocks, null) : blocks;
    return b ? String(blockTextFn(b) || '').slice(0, 4000) : '';
  } catch { return ''; }
}
// Text to show for a message (msgView or row): its text, else the text of its blocks. (synchronous)
const displayText = (m) => (m && m.text && m.text.trim() ? m.text : blocksText(m && m.blocks));

module.exports = {
  registerBlockText, blocksText, displayText, addValidator, runValidators, createMessage, systemMessage, updateMessage, deleteMessage, toggleReaction, setPinned, history, thread, markRead, recomputeThread,
  getMessage: views.getMessage, msgView: views.msgView, messageViews: views.messageViews, MAX_TEXT,
};
