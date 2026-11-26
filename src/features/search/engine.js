// Search engine: messages (PostgreSQL full text: ts_rank + recency), files (file-name full text), channels and people.
// Full text uses the generated tsvector columns messages.fts / files.fts (accent-insensitive via bz_fold) with
// search.TSQUERY. Every function that touches the database is async.
// PRIVACY: every query is scoped with access.visibleChannelsSql / visibleUserIds, and counts are computed with the
// exact same WHERE clause as the rows, so hidden conversations never leak through results, counts or snippets.
const db = require('../../db');
const access = require('../../core/access');
const views = require('../../core/views');
const { TSQUERY } = require('../../core/search');
const Q = require('./query');
const { resolveDates } = require('./dates');

const { norm } = Q;
const inList = (ids) => JSON.stringify([...ids]);
const RECENCY_MS = 90 * 864e5; // relevance halves after ~90 days of age
const MAX_PAGE = 100;
// File names are searched word by word: the default PostgreSQL parser keeps 'informe_economico_2025.csv' as ONE
// host/file token (FTS5 split on every punctuation mark), so files.fts would not find "economico". ASCII punctuation
// becomes spaces first (same folding as the indexed column). Not indexed, but always scoped by visibility + kind.
const FILE_TSV = 'f.fts'; // indexed: bz_fts() already splits on punctuation (see 0000_baseline.sql)

// Other features can provide the SQL for "is:saved" (Later). Default: auto-detect the `saved_items` table.
// The resolver may be sync or async: fn(user) -> {sql, params}.
let savedResolver = null;
function setSavedResolver(fn) { savedResolver = typeof fn === 'function' ? fn : null; }
let savedProbe = { at: 0, ok: false };
async function savedSql(user) {
  if (savedResolver) {
    try { const r = await savedResolver(user); if (r && r.sql) return r; } catch (e) { console.error('[search] saved resolver', e); }
  }
  if (Date.now() - savedProbe.at > 60e3) {
    let ok = false;
    try {
      const cols = (await db.all(`SELECT column_name AS name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'saved_items'`)).map((c) => c.name);
      ok = cols.includes('user_id') && cols.includes('message_id');
    } catch { ok = false; }
    savedProbe = { at: Date.now(), ok };
  }
  if (!savedProbe.ok) return { sql: 'FALSE', params: [] };
  return { sql: 'm.id IN (SELECT message_id FROM saved_items WHERE user_id = ? AND message_id IS NOT NULL)', params: [user.id] };
}

// Reactions are stored as the Unicode character (standard emoji) or :name: (custom). has::shortcode: matches both.
const fs = require('fs');
const path = require('path');
let shortcodes = null;
function emojiVariants(e) {
  if (!shortcodes) {
    try { shortcodes = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'public', 'vendor', 'emoji', 'shortcodes.json'), 'utf8')); } catch { shortcodes = {}; }
  }
  const out = new Set([e, `:${e}:`]);
  const uni = Object.prototype.hasOwnProperty.call(shortcodes, String(e).toLowerCase()) ? shortcodes[String(e).toLowerCase()] : null;
  for (const u of [uni, e]) if (u && typeof u === 'string') { out.add(u); out.add(u.replace(/️/g, '')); }
  return [...out];
}

// ---------- name resolution (only among what the viewer may see) ----------
const key = (s) => norm(s).replace(/[^\p{L}\p{N}]+/gu, '');

async function visibleUserRows(viewer) {
  if (access.isGuest(viewer)) {
    return db.all('SELECT id, name, display_name, email, role, is_bot FROM users WHERE id IN (SELECT value FROM bz_each(?))',
      [inList(await access.visibleUserIds(viewer))]);
  }
  return db.all('SELECT id, name, display_name, email, role, is_bot FROM users');
}

// from:@ana / from:me / from:<@usr_x> -> user ids (empty array when nothing matches)
async function resolveUsers(viewer, values, rows) {
  const out = new Set();
  for (const raw of values) {
    let v = String(raw).trim();
    const tok = /^<@([\w-]+)>$/.exec(v);
    if (tok) v = tok[1];
    v = v.replace(/^@/, '');
    const k = key(v);
    if (!k) continue;
    if (['me', 'yo', 'mi', 'mí'].includes(norm(v))) { out.add(viewer.id); continue; }
    rows = rows || await visibleUserRows(viewer);
    const byId = rows.find((u) => u.id === v);
    if (byId) { out.add(byId.id); continue; }
    const cands = (u) => {
      const names = [key(u.display_name), key(u.name)];
      const first = norm(u.name).split(/\s+/)[0];
      if (first) names.push(key(first));
      if (!access.isGuest(viewer) && u.email) names.push(key(String(u.email).split('@')[0]));
      return names.filter(Boolean);
    };
    const exact = rows.filter((u) => cands(u).includes(k));
    if (exact.length) { exact.forEach((u) => out.add(u.id)); continue; }
    const pref = rows.filter((u) => cands(u).some((n) => n.startsWith(k)));
    if (pref.length === 1) out.add(pref[0].id);
  }
  return [...out];
}

// in:#canal / in:@persona / in:<#cnv_x> -> channel ids the viewer can see
async function resolveChannels(viewer, values, userRows) {
  const out = new Set();
  const f = access.visibleChannelsSql(viewer, 'id');
  let chans = null;
  for (const raw of values) {
    let v = String(raw).trim();
    const tok = /^<#([\w-]+)(?:\|[^>]*)?>$/.exec(v);
    if (tok) v = tok[1];
    if (v.startsWith('@') || /^<@[\w-]+>$/.test(v)) {
      const ids = await resolveUsers(viewer, [v], userRows);
      for (const pid of ids) {
        const rows = pid === viewer.id
          ? await db.all(`SELECT c.id FROM channels c JOIN channel_members cm ON cm.channel_id = c.id AND cm.user_id = ?
              WHERE c.type = 'dm' AND (SELECT COUNT(*) FROM channel_members x WHERE x.channel_id = c.id) = 1`, [viewer.id])
          : await db.all(`SELECT c.id FROM channels c JOIN channel_members a ON a.channel_id = c.id AND a.user_id = ?
              JOIN channel_members b ON b.channel_id = c.id AND b.user_id = ? WHERE c.type = 'dm'`, [viewer.id, pid]);
        rows.forEach((r) => out.add(r.id));
      }
      continue;
    }
    v = v.replace(/^#/, '');
    chans = chans || await db.all(`SELECT id, name, type FROM channels WHERE ${f.sql}`, f.params);
    const byId = chans.find((c) => c.id === v);
    if (byId) { out.add(byId.id); continue; }
    const k = norm(v);
    const hit = chans.filter((c) => (c.type === 'public' || c.type === 'private') && norm(c.name) === k);
    hit.forEach((c) => out.add(c.id));
  }
  return [...out];
}

// ---------- message-level WHERE builder (alias m = messages) ----------
function tsOf(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'number') return v;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

async function buildMessageWhere(viewer, q, opts, { negTarget = 'messages' } = {}) {
  const where = ['m.deleted = 0', 'm.system = 0'];
  const params = [];
  const add = (sql, ...p) => { where.push(sql); params.push(...p); };
  let empty = false;
  const resolved = { in: [], from: [], to: [] };
  const vis = access.visibleChannelsSql(viewer, 'm.channel_id');
  add(vis.sql, ...vis.params);

  const needsUsers = q.from.length || q.notFrom.length || q.to.length || q.in.some((v) => /^@|^<@/.test(v)) || q.notIn.some((v) => /^@|^<@/.test(v));
  const userRows = needsUsers ? await visibleUserRows(viewer) : null;

  if (q.in.length) {
    const ids = await resolveChannels(viewer, q.in, userRows);
    resolved.in = ids;
    if (!ids.length) empty = true; else add('m.channel_id IN (SELECT value FROM bz_each(?))', inList(ids));
  }
  if (q.notIn.length) {
    const ids = await resolveChannels(viewer, q.notIn, userRows);
    if (ids.length) add('m.channel_id NOT IN (SELECT value FROM bz_each(?))', inList(ids));
  }
  if (opts.channelId) add('m.channel_id = ?', String(opts.channelId));
  if (q.from.length) {
    const ids = await resolveUsers(viewer, q.from, userRows);
    resolved.from = ids;
    if (!ids.length) empty = true; else add('m.user_id IN (SELECT value FROM bz_each(?))', inList(ids));
  }
  if (q.notFrom.length) {
    const ids = await resolveUsers(viewer, q.notFrom, userRows);
    if (ids.length) add('(m.user_id IS NULL OR m.user_id NOT IN (SELECT value FROM bz_each(?)))', inList(ids));
  }
  if (opts.from) {
    if (!(await access.canSeeUser(viewer, String(opts.from)))) empty = true;
    else add('m.user_id = ?', String(opts.from));
  }
  if (q.to.length) {
    const ors = [];
    for (const v of q.to) {
      if (['me', 'yo', 'mi', 'mí', '@me'].includes(norm(v))) {
        ors.push(`((m.user_id IS NULL OR m.user_id <> ?) AND (m.channel_id IN (SELECT cm.channel_id FROM channel_members cm JOIN channels c ON c.id = cm.channel_id
            WHERE cm.user_id = ? AND c.type IN ('dm', 'group')) OR m.id IN (SELECT message_id FROM message_mentions WHERE user_id = ?)))`);
        params.push(viewer.id, viewer.id, viewer.id);
        resolved.to.push(viewer.id);
      } else {
        const ids = await resolveUsers(viewer, [v], userRows);
        resolved.to.push(...ids);
        if (ids.length) {
          ors.push('m.id IN (SELECT message_id FROM message_mentions WHERE user_id IN (SELECT value FROM bz_each(?)))');
          params.push(inList(ids));
        }
      }
    }
    if (!ors.length) empty = true; else where.push(`(${ors.join(' OR ')})`);
  }

  const dates = resolveDates(q, opts.tzOffset, opts.now);
  if (dates.from !== null) add('m.created_at >= ?', dates.from);
  if (dates.to !== null) add('m.created_at < ?', dates.to);
  if (dates.from !== null && dates.to !== null && dates.from >= dates.to) empty = true;
  const before = tsOf(opts.before); const after = tsOf(opts.after);
  if (before !== null) add('m.created_at < ?', before);
  if (after !== null) add('m.created_at > ?', after);

  if (q.has.has('link')) where.push("(m.text ILIKE '%http://%' OR m.text ILIKE '%https://%' OR m.text ILIKE '%www.%')");
  if (q.has.has('file')) where.push("(m.files IS NOT NULL AND m.files NOT IN ('', '[]'))");
  if (q.has.has('pin')) where.push('m.pinned_at IS NOT NULL');
  if (q.has.has('reaction')) where.push('EXISTS (SELECT 1 FROM reactions r WHERE r.message_id = m.id)');
  for (const e of q.hasEmoji) add('EXISTS (SELECT 1 FROM reactions r WHERE r.message_id = m.id AND r.emoji IN (SELECT value FROM bz_each(?)))', inList(emojiVariants(e)));
  if (q.is.has('thread')) where.push('(m.parent_id IS NOT NULL OR m.reply_count > 0)');
  if (q.is.has('saved')) { const s = await savedSql(viewer); add(s.sql, ...s.params); }
  if (opts.threads === false) where.push('m.parent_id IS NULL');

  // -palabra / -"frase": drop rows whose text (messages) or file name (files) contains any excluded term.
  const neg = Q.ftsExclude(q);
  if (neg) add(`NOT (${negTarget === 'files' ? FILE_TSV : 'm.fts'} @@ ${TSQUERY})`, neg);
  return { where, params, empty, resolved, invalid: dates.invalid };
}

const pageOpts = (opts) => ({
  limit: Math.min(Math.max(Number(opts.limit) || 20, 1), MAX_PAGE),
  offset: Math.min(Math.max(Number(opts.offset) || 0, 0), 10000),
});

// A query PostgreSQL cannot parse as a tsquery (should not happen: terms are letters/digits only) finds nothing.
async function safeRun(fn, fallback) {
  try { return await fn(); } catch (e) {
    if (/tsquery|syntax error/i.test(e.message)) return fallback;
    throw e;
  }
}
const countOf = async (s) => (await db.get(`SELECT COUNT(*) AS n ${s.sql}`, s.params)).n;

// ---------- messages ----------
// With text: the tsquery is CROSS JOINed once as q.q, so the filter, the rank and the count share one expression
// (its parameter goes first).
async function messageSql(viewer, q, opts) {
  const w = await buildMessageWhere(viewer, q, opts);
  const match = Q.ftsMatch(q);
  if (!match && !Q.hasModifiers(q) && !opts.channelId && !opts.from && !opts.before && !opts.after) w.empty = true;
  const from = match
    ? `FROM messages m CROSS JOIN ${TSQUERY} AS q(q) WHERE m.fts @@ q.q AND `
    : 'FROM messages m WHERE ';
  return { ...w, match, sql: from + w.where.join(' AND '), params: match ? [match, ...w.params] : w.params };
}

async function countMessages(viewer, q, opts) {
  const s = await messageSql(viewer, q, opts);
  if (s.empty) return 0;
  return safeRun(() => countOf(s), 0);
}

async function searchMessages(viewer, q, opts = {}) {
  const s = await messageSql(viewer, q, opts);
  const { limit, offset } = pageOpts(opts);
  if (s.empty) return { results: [], total: 0, resolved: s.resolved, invalid: s.invalid };
  const now = opts.now || Date.now();
  // ts_rank: higher = more relevant (bm25 was the opposite), damped by age.
  const order = s.match && opts.sort !== 'recent'
    ? `ORDER BY ts_rank(m.fts, q.q) / (1.0 + (${Number(now)} - m.created_at) / ${RECENCY_MS}.0) DESC, m.created_at DESC, m.seq DESC`
    : 'ORDER BY m.created_at DESC, m.seq DESC';
  const rows = await safeRun(() => db.all(`SELECT m.* ${s.sql} ${order} LIMIT ? OFFSET ?`, [...s.params, limit, offset]), []);
  const total = rows.length < limit && offset === 0 ? rows.length : await safeRun(() => countOf(s), 0);
  return { results: await decorateMessages(rows), total, resolved: s.resolved, invalid: s.invalid };
}

async function channelInfoMap(ids) {
  const map = new Map();
  if (!ids.length) return map;
  for (const c of await db.all('SELECT id, name, type, archived FROM channels WHERE id IN (SELECT value FROM bz_each(?))', [inList(ids)])) {
    map.set(c.id, { id: c.id, name: c.name, type: c.type, archived: !!c.archived });
  }
  return map;
}

async function decorateMessages(rows) {
  const vs = await views.messageViews(rows);
  const chans = await channelInfoMap([...new Set(rows.map((r) => r.channel_id))]);
  const parentIds = [...new Set(rows.map((r) => r.parent_id).filter(Boolean))];
  const parents = new Map();
  if (parentIds.length) {
    for (const p of await db.all('SELECT id, user_id, text, deleted, channel_id FROM messages WHERE id IN (SELECT value FROM bz_each(?))', [inList(parentIds)])) {
      parents.set(p.id, { id: p.id, userId: p.user_id, text: p.deleted ? '' : String(p.text || '').slice(0, 200), deleted: !!p.deleted });
    }
  }
  return vs.map((v) => ({ ...v, channel: chans.get(v.channelId) || null, parent: v.parentId ? (parents.get(v.parentId) || null) : null }));
}

// ---------- files ----------
const FILE_TYPES = {
  images: "f.mime ILIKE 'image/%'",
  pdfs: "f.mime = 'application/pdf'",
  documents: `(f.mime ILIKE 'text/%' OR f.mime IN ('application/msword', 'application/rtf', 'application/vnd.oasis.opendocument.text')
    OR f.mime ILIKE 'application/vnd.openxmlformats-officedocument.wordprocessingml%')`,
  spreadsheets: `(f.mime IN ('text/csv', 'application/vnd.ms-excel', 'application/vnd.oasis.opendocument.spreadsheet')
    OR f.mime ILIKE 'application/vnd.openxmlformats-officedocument.spreadsheetml%')`,
  presentations: `(f.mime IN ('application/vnd.ms-powerpoint', 'application/vnd.oasis.opendocument.presentation')
    OR f.mime ILIKE 'application/vnd.openxmlformats-officedocument.presentationml%')`,
  video: "f.mime ILIKE 'video/%'",
  audio: "f.mime ILIKE 'audio/%'",
  archives: "f.mime IN ('application/zip', 'application/x-zip-compressed', 'application/x-7z-compressed', 'application/x-rar-compressed', 'application/gzip', 'application/x-tar')",
};

async function fileSql(viewer, q, opts) {
  const w = await buildMessageWhere(viewer, q, opts, { negTarget: 'files' });
  w.where.push("f.kind = 'file'", 'f.channel_id = m.channel_id');
  if (opts.fileType && FILE_TYPES[opts.fileType]) w.where.push(FILE_TYPES[opts.fileType]);
  const match = Q.ftsMatch(q);
  if (!match && !Q.hasModifiers(q) && !opts.browse && !opts.channelId && !opts.fileType) w.empty = true;
  const from = match
    ? `FROM files f JOIN messages m ON m.id = f.message_id CROSS JOIN ${TSQUERY} AS q(q) WHERE ${FILE_TSV} @@ q.q AND `
    : 'FROM files f JOIN messages m ON m.id = f.message_id WHERE ';
  return { ...w, match, sql: from + w.where.join(' AND '), params: match ? [match, ...w.params] : w.params };
}

async function countFiles(viewer, q, opts) {
  const s = await fileSql(viewer, q, opts);
  if (s.empty) return 0;
  return safeRun(() => countOf(s), 0);
}

async function searchFiles(viewer, q, opts = {}) {
  const s = await fileSql(viewer, q, opts);
  const { limit, offset } = pageOpts(opts);
  if (s.empty) return { results: [], total: 0, resolved: s.resolved, invalid: s.invalid };
  const now = opts.now || Date.now();
  const order = s.match && opts.sort !== 'recent'
    ? `ORDER BY ts_rank(${FILE_TSV}, q.q) / (1.0 + (${Number(now)} - f.created_at) / ${RECENCY_MS}.0) DESC, f.created_at DESC, f.seq DESC`
    : 'ORDER BY f.created_at DESC, f.seq DESC';
  const rows = await safeRun(() => db.all(`SELECT f.id, f.name, f.size, f.mime, f.width, f.height, f.created_at, f.user_id, f.channel_id, f.message_id,
      m.parent_id ${s.sql} ${order} LIMIT ? OFFSET ?`, [...s.params, limit, offset]), []);
  const total = rows.length < limit && offset === 0 ? rows.length : await safeRun(() => countOf(s), 0);
  const chans = await channelInfoMap([...new Set(rows.map((r) => r.channel_id))]);
  const results = rows.map((r) => ({
    id: r.id, name: r.name, size: r.size, mime: r.mime, width: r.width || null, height: r.height || null,
    at: r.created_at, userId: r.user_id, channelId: r.channel_id, messageId: r.message_id, parentId: r.parent_id || null,
    channel: chans.get(r.channel_id) || null,
  }));
  return { results, total, resolved: s.resolved, invalid: s.invalid };
}

// ---------- channels ----------
// Text is compared "flattened": accents removed, lowercase, punctuation turned into single spaces (like the FTS tokenizer).
const flat = (s) => ` ${norm(s).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
function textMatcher(q) {
  const pos = [...q.words.map((w) => ` ${norm(w)}`), ...q.phrases.map((p) => ` ${norm(p)} `)];
  const neg = [...q.negWords, ...q.negPhrases].map((t) => ` ${norm(t)} `);
  return (hay) => pos.every((t) => hay.includes(t)) && !neg.some((t) => hay.includes(t));
}

async function channelCandidates(viewer, q, opts = {}) {
  if (!Q.hasText(q) || Q.hasModifiers(q)) return [];
  const f = access.visibleChannelsSql(viewer, 'id');
  const rows = await db.all(`SELECT * FROM channels WHERE type IN ('public', 'private') AND ${f.sql}`, f.params);
  const ok = textMatcher(q);
  const first = flat(q.words[0] || q.phrases[0] || '').trim();
  const scored = [];
  for (const c of rows) {
    const name = flat(c.name).trim();
    const hay = flat(`${c.name} ${c.topic} ${c.description}`);
    if (!ok(hay)) continue;
    let score = 1;
    if (name === first) score = 4; else if (name.startsWith(first)) score = 3; else if (name.includes(first)) score = 2;
    scored.push({ c, score });
  }
  if (opts.sort === 'recent') scored.sort((a, b) => (b.c.last_message_at || b.c.created_at) - (a.c.last_message_at || a.c.created_at));
  else scored.sort((a, b) => b.score - a.score || (b.c.last_message_at || 0) - (a.c.last_message_at || 0) || a.c.name.localeCompare(b.c.name));
  return scored.map((s) => s.c);
}

async function searchChannels(viewer, q, opts = {}) {
  const all = await channelCandidates(viewer, q, opts);
  const { limit, offset } = pageOpts(opts);
  const page = all.slice(offset, offset + limit);
  return { results: await views.channelViews(viewer, page), total: all.length };
}

// ---------- people ----------
const ACCOUNT_TYPES = {
  owner: (u) => u.role === 'owner',
  admin: (u) => u.role === 'owner' || u.role === 'admin',
  member: (u) => u.role === 'member' || u.role === 'admin' || u.role === 'owner',
  guest: (u) => u.role === 'guest',
  bot: (u) => u.isBot,
  deactivated: (u) => u.deactivated,
};

// filters: {accountType, company, title}; text optional when opts.directory
async function peopleCandidates(viewer, q, opts = {}) {
  if (!opts.directory && (!Q.hasText(q) || Q.hasModifiers(q))) return [];
  const list = await views.visibleUsers(viewer);
  const ok = textMatcher(q);
  const type = ACCOUNT_TYPES[opts.accountType] ? opts.accountType : null;
  const company = opts.company ? norm(opts.company) : null;
  const title = opts.title ? norm(opts.title) : null;
  const first = norm(q.words[0] || q.phrases[0] || '');
  const out = [];
  for (const u of list) {
    if (type) { if (!ACCOUNT_TYPES[type](u)) continue; if (type !== 'deactivated' && u.deactivated) continue; if (type !== 'bot' && u.isBot) continue; }
    else if (u.deactivated || u.isBot) continue;
    if (company && norm(u.company) !== company) continue;
    if (title && !norm(u.title).includes(title)) continue;
    const hay = flat([u.name, u.displayName, u.title, u.company, u.pronouns, u.email].join(' '));
    if (!ok(hay)) continue;
    let score = 1;
    const names = [norm(u.displayName), norm(u.name)].filter(Boolean);
    if (first) {
      if (names.some((n) => n === first)) score = 4;
      else if (names.some((n) => n.startsWith(first))) score = 3;
      else if (names.some((n) => n.split(/\s+/).some((p) => p.startsWith(first)))) score = 2;
    }
    out.push({ u, score });
  }
  const byName = (a, b) => (a.u.displayName || a.u.name).localeCompare(b.u.displayName || b.u.name, 'es', { sensitivity: 'base' });
  if (opts.sort === 'recent') out.sort((a, b) => (b.u.createdAt || 0) - (a.u.createdAt || 0));
  else if (opts.sort === 'name-desc') out.sort((a, b) => -byName(a, b));
  else if (opts.sort === 'name' || !first) out.sort(byName);
  else out.sort((a, b) => b.score - a.score || byName(a, b));
  return out.map((x) => x.u);
}

async function searchPeople(viewer, q, opts = {}) {
  const all = await peopleCandidates(viewer, q, opts);
  const { limit, offset } = pageOpts(opts);
  return { results: all.slice(offset, offset + limit), total: all.length };
}

// Facets for the People directory, computed only from people the viewer may see.
async function peopleFacets(viewer) {
  const list = (await views.visibleUsers(viewer)).filter((u) => !u.isBot);
  const companies = new Map();
  const counts = { all: 0, owner: 0, admin: 0, member: 0, guest: 0, deactivated: 0 };
  for (const u of list) {
    if (u.deactivated) { counts.deactivated++; continue; }
    counts.all++;
    if (ACCOUNT_TYPES.owner(u)) counts.owner++;
    if (ACCOUNT_TYPES.admin(u)) counts.admin++;
    if (ACCOUNT_TYPES.member(u)) counts.member++;
    if (ACCOUNT_TYPES.guest(u)) counts.guest++;
    const c = String(u.company || '').trim();
    if (c) {
      const k = norm(c);
      const e = companies.get(k) || { name: c, count: 0 };
      e.count++;
      companies.set(k, e);
    }
  }
  return {
    counts,
    companies: [...companies.values()].sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' })),
  };
}

// ---------- combined ----------
const TABS = ['messages', 'files', 'channels', 'people'];

async function search(viewer, rawQuery, opts = {}) {
  const q = Q.parse(rawQuery);
  const tab = TABS.includes(opts.tab) ? opts.tab : 'messages';
  const o = { ...opts, now: opts.now || Date.now() };
  let res;
  if (tab === 'files') res = await searchFiles(viewer, q, o);
  else if (tab === 'channels') res = await searchChannels(viewer, q, o);
  else if (tab === 'people') res = await searchPeople(viewer, q, o);
  else res = await searchMessages(viewer, q, o);
  const counts = {};
  if (opts.counts !== false) {
    const base = { ...o, fileType: undefined, browse: false };
    counts.messages = tab === 'messages' ? res.total : await countMessages(viewer, q, base);
    counts.files = tab === 'files' && !opts.fileType ? res.total : await countFiles(viewer, q, base);
    counts.channels = tab === 'channels' ? res.total : (await channelCandidates(viewer, q, o)).length;
    counts.people = tab === 'people' ? res.total : (await peopleCandidates(viewer, q, o)).length;
  }
  const { offset, limit } = pageOpts(o);
  return {
    query: String(rawQuery || ''),
    tab,
    sort: opts.sort === 'recent' ? 'recent' : 'relevance',
    results: res.results,
    total: res.total,
    offset,
    hasMore: offset + res.results.length < res.total && res.results.length === limit,
    counts,
    terms: Q.highlightTerms(q),
    resolved: res.resolved || null,
    invalid: res.invalid || [],
  };
}

module.exports = {
  search, searchMessages, searchFiles, searchChannels, searchPeople, peopleFacets, resolveUsers, resolveChannels,
  buildMessageWhere, setSavedResolver, FILE_TYPES, TABS, ACCOUNT_TYPES,
};
