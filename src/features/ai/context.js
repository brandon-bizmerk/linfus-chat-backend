// Permission-scoped workspace reading for Bizmerk IA. Everything here runs "as the requester": it only returns
// conversations, messages, files and people that person can see. When the answer will be posted in a shared
// conversation, an audience filter further drops sources that someone in that conversation could not see
// (so @Claude never leaks a private channel into a channel with clients).
// Everything that reads the database is async; the audience filters (allow / allowUser) are async predicates.
const db = require('../../db');
const access = require('../../core/access');
const mentions = require('../../core/mentions');
const views = require('../../core/views');
const search = require('../../core/search');

const displayName = (u) => (u && (u.display_name || u.name)) || 'Alguien';
const userName = async (id) => displayName(await access.getUser(id));
const channelName = async (id) => { const c = await access.getChannel(id); return c ? c.name || 'conversación' : 'canal'; };

// Human-readable label of a conversation for the viewer ("#ventas", "DM con Ana", "Grupo: Ana, Luis…").
async function channelLabel(ch, viewer) {
  if (!ch) return 'conversación';
  if (ch.type === 'public' || ch.type === 'private') return `#${ch.name}`;
  const others = [];
  for (const r of await db.all('SELECT user_id FROM channel_members WHERE channel_id = ? AND user_id <> ? ORDER BY joined_at, user_id LIMIT 6', [ch.id, viewer ? viewer.id : ''])) {
    others.push(await userName(r.user_id));
  }
  if (ch.type === 'dm') return others.length ? `DM con ${others[0]}` : 'Tus notas';
  return `Grupo: ${others.join(', ')}`;
}

/**
 * Stored text -> plain text as `viewer` may see it (tokens become @names / #channels). Mirrors notifications' plainFor:
 * a person's name only if the viewer can see them (and, for shared answers, `allowUser(id)` — every reader can);
 * a channel's name only if the viewer can see it (and `allow(channelId)`). Otherwise neutral placeholders, so the
 * Buscador, @Claude prompts and summaries never reveal private channels or people outside the viewer's reach.
 * Without a viewer everything is hidden (safe default).
 * Async: names are resolved first (mentions.toPlain takes synchronous lookups); allow / allowUser may be async.
 */
async function plainFor(viewer, text, { allow = null, allowUser = null } = {}) {
  const users = new Map();
  const chans = new Map();
  const s = String(text || '');
  const re = new RegExp(mentions.TOKEN_RE.source, 'g');
  let m;
  while ((m = re.exec(s))) {
    const [, sigil, id] = m;
    if (sigil === '@' && !users.has(id)) {
      const u = await access.getUser(id);
      const ok = !!(u && viewer && (await access.canSeeUser(viewer, id)) && (!allowUser || (await allowUser(id))));
      users.set(id, ok ? displayName(u) : 'usuario');
    } else if (sigil === '#' && !chans.has(id)) {
      const c = await access.getChannel(id);
      const ok = !!(c && viewer && (await access.canSeeChannel(viewer, c)) && (!allow || (await allow(c.id))));
      chans.set(id, ok ? (c.name || 'conversación') : 'canal privado');
    }
  }
  return mentions.toPlain(s, {
    userName: (id) => users.get(id) || 'usuario',
    channelName: (id) => chans.get(id) || 'canal privado',
    groupName: () => 'grupo',
  });
}
const plain = (text, viewer, opts) => plainFor(viewer, text, opts);

const pad = (n) => String(n).padStart(2, '0');
function stamp(t) {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// Same format as the client (messages/render.js): thread replies carry ?thread=<parentId>.
const permalink = (channelId, messageId, parentId) => `/c/${channelId}/p/${messageId}${parentId ? `?thread=${parentId}` : ''}`;

// One message as a prompt line, rendered for `viewer` (see plainFor; opts = {allow, allowUser} audience filters).
async function messageLine(m, viewer, opts) {
  const who = m.userId ? await userName(m.userId) : 'Sistema';
  const files = (m.files || []).map((f) => `[archivo: ${f.name}]`).join(' ');
  const body = [(await plainFor(viewer, m.text, opts)).trim(), files].filter(Boolean).join(' ');
  return `${who} (${stamp(m.at)}): ${body || '(sin texto)'}`;
}

/**
 * Audience filter for answers posted in `dest` (a channel row). Resolves to an async fn(channelId) -> bool.
 * A source conversation is allowed when every human who can read `dest` can also read it.
 * `dest` null (private answer to the requester only) -> everything the requester can see.
 */
async function audienceFilter(requester, dest) {
  if (!dest) return async () => true;
  const humans = [];
  for (const id of await access.channelAudienceIds(dest)) {
    if (id === requester.id) continue;
    const u = await access.getUser(id);
    if (u && !u.is_bot) humans.push(u);
  }
  if (!humans.length) return async () => true; // e.g. a DM with Claude: only the requester reads the answer
  const allIds = JSON.stringify(humans.map((u) => u.id));
  const guestIds = JSON.stringify(humans.filter((u) => access.isGuest(u)).map((u) => u.id));
  const cache = new Map();
  const fn = async (channelId) => {
    if (!channelId) return false;
    if (channelId === dest.id) return true;
    if (cache.has(channelId)) return cache.get(channelId);
    const ch = await access.getChannel(channelId);
    let ok = false;
    if (ch) {
      const needMembers = ch.type === 'public' && !ch.archived ? guestIds : allIds; // non-guests read open public channels
      ok = (await db.get(`SELECT COUNT(*) AS n FROM bz_each(?) h
        WHERE NOT EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = ? AND cm.user_id = h.value)`, [needMembers, ch.id])).n === 0;
    }
    cache.set(channelId, ok);
    return ok;
  };
  fn.shared = true; // the answer is read by other people too
  return fn;
}

// People the requester may see (and, for shared answers, every guest in the destination can see).
// Resolves to an async fn(userId) -> bool.
async function userFilter(requester, dest) {
  if (!dest) return async (id) => !!(await access.canSeeUser(requester, id));
  const guests = [];
  for (const id of await access.channelAudienceIds(dest)) {
    const u = await access.getUser(id);
    if (u && access.isGuest(u) && u.id !== requester.id) guests.push(u);
  }
  const cache = new Map();
  return async (id) => {
    if (cache.has(id)) return cache.get(id);
    let ok = !!(await access.canSeeUser(requester, id));
    for (const g of guests) {
      if (!ok) break;
      ok = !!(await access.canSeeUser(g, id));
    }
    cache.set(id, ok);
    return ok;
  };
}

// ---------- ranked search (tsvector + ts_rank + recency), requester-scoped ----------
const STOP = new Set(`a al algo algun alguna alguno algunos ante antes aqui asi aun bajo bien cada casi como con contra cual cuales cuando cuándo cómo
 de del desde donde dónde dos el ella ellas ellos en entre era es esa ese eso esta estaba estan estar este esto estos fue fueron ha habia han hasta hay
 hizo la las le les lo los mas más me mi mis mucho muy nada ni no nos nosotros o otra otro para pero poco por porque que qué quien quién quienes se
 sea segun ser si sí sin sobre solo son su sus tambien también tan te tener tiene tienen todo todos tu tus un una uno unos usted ustedes y ya yo
 dime busca buscar encuentra encontrar quiero necesito sabes saber alguien dijo dijeron mensaje mensajes
 the a an and are as at be by did do does for from how i in is it me my of on or our that the their this to was were what when where which who why
 with you your find search show tell about any anyone said`.split(/\s+/).filter(Boolean));

function terms(q) {
  const words = (String(q || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter((w) => w.length > 1 || /\d/.test(w));
  const kept = words.filter((w) => !STOP.has(w));
  return [...new Set(kept.length ? kept : words)].slice(0, 12);
}


// mode 'and' | 'or'. Resolves to rows {m (row), score}. Full text on messages.fts (tsvector): ts_rank + recency.
async function ftsSearch(user, ws, { mode = 'and', limit = 20, channelId = null, from = null, after = null } = {}) {
  const words = ws.map((w) => (String(w).match(/[\p{L}\p{N}]+/gu) || []).join('')).filter(Boolean);
  if (!words.length) return [];
  const expr = words.map((w) => `${w}:*`).join(mode === 'or' ? ' | ' : ' & '); // only letters/digits: no tsquery injection
  const vis = access.visibleChannelsSql(user, 'm.channel_id');
  const where = ['m.fts @@ q.q', 'm.deleted = 0', 'm.system = 0', vis.sql];
  const params = [expr, ...vis.params];
  if (channelId) { where.push('m.channel_id = ?'); params.push(channelId); }
  if (from) { where.push('m.user_id = ?'); params.push(from); }
  if (after) { where.push('m.created_at > ?'); params.push(after); }
  let rows;
  try {
    rows = await db.all(`SELECT m.*, ts_rank(m.fts, q.q) AS _rank FROM messages m, ${search.TSQUERY} AS q(q)
      WHERE ${where.join(' AND ')} ORDER BY ts_rank(m.fts, q.q) DESC, m.created_at DESC, m.seq DESC LIMIT ?`, [...params, Math.min(limit * 3, 200)]);
  } catch (e) {
    if (/tsquery|syntax/i.test(e.message)) return [];
    throw e;
  }
  const now = Date.now();
  return rows.map((r) => {
    const ageDays = Math.max(0, (now - r.created_at) / 86400e3);
    const recency = 1 / (1 + ageDays / 30); // 1 today, 0.5 a month ago
    const score = Number(r._rank || 0) * (0.7 + 0.6 * recency); // ts_rank: higher is better
    delete r._rank;
    return { m: r, score };
  }).sort((a, b) => b.score - a.score).slice(0, limit);
}

// Messages matching a question: AND of the key terms first, then OR to widen recall.
async function searchMessages(user, q, opts = {}) {
  const ws = terms(q);
  const limit = opts.limit || 10;
  const allow = opts.allow || (async () => true);
  const seen = new Set();
  const out = [];
  for (const mode of ['and', 'or']) {
    if (mode === 'or' && (ws.length < 2 || out.length >= limit)) break;
    for (const r of await ftsSearch(user, ws, { ...opts, mode, limit: limit * 2 })) {
      if (seen.has(r.m.id) || !(await allow(r.m.channel_id))) continue;
      seen.add(r.m.id);
      out.push(r);
      if (out.length >= limit) break;
    }
  }
  const list = await views.messageViews(out.map((r) => r.m));
  return list.map((v, i) => ({ ...v, score: out[i].score }));
}

const likeTerms = (ws) => ws.map((w) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
// SQLite's LIKE ignored ASCII case: ILIKE keeps that behaviour.
function likeWhere(cols, ws) {
  const pats = likeTerms(ws);
  const parts = pats.map(() => `(${cols.map((c) => `${c} ILIKE ? ESCAPE '\\'`).join(' OR ')})`);
  const params = pats.flatMap((p) => cols.map(() => p));
  return { sql: parts.length ? `(${parts.join(' OR ')})` : 'FALSE', params, pats };
}
const hits = (text, ws) => ws.reduce((n, w) => n + (String(text || '').toLowerCase().includes(w) ? 1 : 0), 0);

// Async filter (keeps the order).
async function keep(list, pred) {
  const out = [];
  for (const x of list) if (await pred(x)) out.push(x);
  return out;
}

async function searchFiles(user, q, { limit = 5, allow = async () => true } = {}) {
  const ws = terms(q);
  if (!ws.length) return [];
  const vis = access.visibleChannelsSql(user, 'f.channel_id');
  const lw = likeWhere(['f.name'], ws);
  const rows = await db.all(`SELECT f.id, f.name, f.size, f.mime, f.channel_id, f.message_id, f.user_id, f.created_at
    FROM files f WHERE f.kind = 'file' AND f.message_id IS NOT NULL AND f.channel_id IS NOT NULL AND ${vis.sql} AND ${lw.sql}
    ORDER BY f.created_at DESC LIMIT 60`, [...vis.params, ...lw.params]);
  return (await keep(rows, (f) => allow(f.channel_id))).map((f) => ({ f, s: hits(f.name, ws) }))
    .sort((a, b) => b.s - a.s || b.f.created_at - a.f.created_at)
    .slice(0, limit).map(({ f }) => ({ id: f.id, name: f.name, size: f.size, mime: f.mime, channelId: f.channel_id, messageId: f.message_id, userId: f.user_id, at: f.created_at }));
}

async function searchChannels(user, q, { limit = 5, allow = async () => true } = {}) {
  const ws = terms(q);
  if (!ws.length) return [];
  const vis = access.visibleChannelsSql(user, 'id');
  const lw = likeWhere(['name', 'topic', 'description'], ws);
  const rows = await db.all(`SELECT * FROM channels WHERE type IN ('public', 'private') AND ${vis.sql} AND ${lw.sql} LIMIT 60`, [...vis.params, ...lw.params]);
  const top = (await keep(rows, (c) => allow(c.id))).map((c) => ({ c, s: hits(c.name, ws) * 3 + hits(`${c.topic} ${c.description}`, ws) }))
    .sort((a, b) => b.s - a.s || (b.c.last_message_at || 0) - (a.c.last_message_at || 0)).slice(0, limit);
  const out = [];
  for (const { c } of top) {
    out.push({
      id: c.id, name: c.name, type: c.type, topic: c.topic || '', description: c.description || '', archived: !!c.archived,
      memberCount: (await db.get('SELECT COUNT(*) AS n FROM channel_members WHERE channel_id = ?', [c.id])).n,
    });
  }
  return out;
}

async function searchPeople(user, q, { limit = 5, allowUser = null } = {}) {
  const ws = terms(q);
  if (!ws.length) return [];
  const cols = ['name', 'display_name', 'title', 'company'];
  if (!access.isGuest(user)) cols.push('email');
  const lw = likeWhere(cols, ws);
  let rows = await db.all(`SELECT ${access.USER_COLS} FROM users WHERE deactivated = 0 AND ${lw.sql} ORDER BY created_at, id LIMIT 80`, lw.params);
  const visible = access.isGuest(user) ? new Set(await access.visibleUserIds(user)) : null;
  rows = await keep(rows, async (u) => (!visible || visible.has(u.id)) && (!allowUser || !!(await allowUser(u.id))));
  return rows.map((u) => ({ u, s: hits(`${u.name} ${u.display_name}`, ws) * 3 + hits(`${u.title} ${u.company}`, ws) }))
    .sort((a, b) => b.s - a.s).slice(0, limit).map(({ u }) => views.publicUser(u, user));
}

// Canvases belong to feature #10; searched only when its table exists, with the same visibility rules.
async function tableColumns(name) {
  try {
    const rows = await db.all('SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?', [name]);
    return new Set(rows.map((r) => r.name));
  } catch { return new Set(); }
}
async function searchCanvases(user, q, { limit = 5, allow = async () => true } = {}) {
  const ws = terms(q);
  if (!ws.length) return [];
  const cols = await tableColumns('canvases');
  if (!cols.has('id') || !cols.has('title')) return [];
  const textCols = ['title', ...['text', 'content_text', 'plain', 'body'].filter((c) => cols.has(c)).slice(0, 1)];
  const lw = likeWhere(textCols, ws);
  const conds = [lw.sql];
  const params = [...lw.params];
  if (cols.has('deleted')) conds.push('deleted = 0');
  if (cols.has('archived')) conds.push('archived = 0');
  let rows;
  try {
    rows = await db.all(`SELECT * FROM canvases WHERE ${conds.join(' AND ')} LIMIT 60`, params);
  } catch { return []; }
  const owner = cols.has('created_by') ? 'created_by' : (cols.has('owner_id') ? 'owner_id' : (cols.has('user_id') ? 'user_id' : null));
  const accessRows = await tableColumns('canvas_access');
  const visibleRow = async (r) => {
    if (cols.has('channel_id') && r.channel_id) return !!(await access.canSeeChannel(user, r.channel_id)) && !!(await allow(r.channel_id));
    if (owner && r[owner] === user.id) return !allow.shared; // a private canvas is only cited in private answers
    if (accessRows.has('canvas_id') && accessRows.has('user_id')) {
      return !allow.shared && !!(await db.get('SELECT 1 AS x FROM canvas_access WHERE canvas_id = ? AND user_id = ?', [r.id, user.id]));
    }
    return false;
  };
  return (await keep(rows, visibleRow)).map((r) => ({ r, s: hits(r.title, ws) * 3 + hits(r[textCols[1]] || '', ws) }))
    .sort((a, b) => b.s - a.s).slice(0, limit)
    .map(({ r }) => ({ id: r.id, title: r.title, channelId: r.channel_id || null, updatedAt: r.updated_at || r.created_at || null }));
}

module.exports = {
  displayName, userName, channelName, channelLabel, plain, plainFor, stamp, permalink, messageLine, audienceFilter, userFilter,
  terms, searchMessages, searchFiles, searchChannels, searchPeople, searchCanvases,
};
