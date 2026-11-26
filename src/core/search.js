// Full-text search over messages (PostgreSQL tsvector, accent-insensitive). messages.fts is a generated column
// (to_tsvector('simple', bz_fold(text) || ' ' || bz_fold(blocks_text))) with a GIN index, so every write path —
// including imports — stays searchable without triggers. query() only ever returns messages from conversations the
// user can see.
//
// For other tables (files.fts, tasks.fts) features use the same helpers:
//   const q = search.toMatch(text);            // '' when there is nothing to search
//   db.all(`… WHERE t.fts @@ ${search.TSQUERY} …`, [q, …])            // TSQUERY = "to_tsquery('simple', bz_fold(?))"
//   ORDER BY ts_rank(t.fts, ${search.TSQUERY}) DESC                    (higher = more relevant; pass q again)
const db = require('../db');
const access = require('./access');
const views = require('./views');

// SQL for the tsquery of one toMatch() parameter (folded exactly like the indexed text).
const TSQUERY = "to_tsquery('simple', bz_fold(?))";

// Turn free text into a safe tsquery expression: quoted phrases stay phrases (a <-> b), other words become prefix
// terms (word:*); everything is AND-ed, like the FTS5 expression it replaces. Only letters/digits reach the query, so
// no tsquery syntax can be injected. Synchronous.
function toMatch(q) {
  const s = String(q || '').slice(0, 300);
  const parts = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(s))) {
    if (m[1] !== undefined) {
      const words = m[1].match(/[\p{L}\p{N}]+/gu);
      if (words && words.length) parts.push(words.length === 1 ? words[0] : `(${words.join(' <-> ')})`);
    } else {
      for (const w of m[2].match(/[\p{L}\p{N}]+/gu) || []) parts.push(`${w}:*`);
    }
  }
  return parts.slice(0, 20).join(' & ');
}

const tsOf = (v) => {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'number') return v;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
};

// query(user, q, {channelId, from, before, after, limit, offset, threads, sort}) -> Promise<{results: msgView+channel, total}>
async function query(user, q, opts = {}) {
  const match = toMatch(q);
  if (!user || !match) return { results: [], total: 0 };
  const where = ['m.fts @@ q.q', 'm.deleted = 0', 'm.system = 0'];
  const params = [match];
  const vis = access.visibleChannelsSql(user, 'm.channel_id');
  where.push(vis.sql);
  params.push(...vis.params);
  if (opts.channelId) { where.push('m.channel_id = ?'); params.push(String(opts.channelId)); }
  if (opts.from) { where.push('m.user_id = ?'); params.push(String(opts.from)); }
  const before = tsOf(opts.before); const after = tsOf(opts.after);
  if (before !== null) { where.push('m.created_at < ?'); params.push(before); }
  if (after !== null) { where.push('m.created_at > ?'); params.push(after); }
  if (opts.threads === false) where.push('m.parent_id IS NULL');
  const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 100);
  const offset = Math.max(Number(opts.offset) || 0, 0);
  const sql = `FROM messages m, ${TSQUERY} AS q(q) WHERE ${where.join(' AND ')}`;
  const order = opts.sort === 'relevance' ? 'ORDER BY ts_rank(m.fts, q.q) DESC, m.created_at DESC, m.seq DESC' : 'ORDER BY m.created_at DESC, m.seq DESC';
  let rows; let total;
  try {
    rows = await db.all(`SELECT m.* ${sql} ${order} LIMIT ? OFFSET ?`, [...params, limit, offset]);
    total = (await db.get(`SELECT COUNT(*) AS n ${sql}`, params)).n;
  } catch (e) {
    if (/tsquery|syntax/i.test(e.message)) return { results: [], total: 0 };
    throw e;
  }
  const chans = new Map();
  const results = [];
  for (const v of await views.messageViews(rows)) {
    if (!chans.has(v.channelId)) {
      const c = await access.getChannel(v.channelId);
      chans.set(v.channelId, c ? { id: c.id, name: c.name, type: c.type } : null);
    }
    results.push({ ...v, channel: chans.get(v.channelId) });
  }
  return { results, total };
}

// Rebuild the index from scratch (maintenance). The fts column is generated, so only the GIN index is rebuilt.
async function rebuild() { await db.exec('REINDEX INDEX idx_messages_fts'); }

module.exports = { query, toMatch, rebuild, TSQUERY };
