// Feature 04 — Búsqueda: messages / files / channels / people search with Slack modifiers, recent searches and the
// People directory. Every query is privacy-scoped in ./engine.js (guests only ever see their own channels & people).
//
// Socket events (ack):
//   search {q, tab?, sort?, limit?, offset?, tzOffset?, fileType?, browse?, record?, channelId?, from?, before?, after?}
//     -> {query, tab, sort, results, total, offset, hasMore, counts:{messages,files,channels,people}, terms, resolved, invalid}
//   search:recent {} -> {items:[{query, at}]}
//   search:recent:remove {query} / search:recent:clear {}
//   people:list {q?, accountType?, company?, title?, sort?, limit?, offset?} -> {results, total, facets}
// HTTP: GET /api/search?q=&tab=&sort=&offset=&limit=   GET /api/people?q=&accountType=&company=
const engine = require('./engine');

const MAX_RECENT = 20;
// Per-person limit for search requests (a human rarely exceeds a few per second). Overridable for load tests.
const RATE = { max: Number(process.env.BIZMERK_SEARCH_RATE) || 40, windowMs: 10e3 };

function register(ctx) {
  const { on, db, app, auth, util, http } = ctx;

  // Other features (e.g. Later / saved items) can plug the SQL behind "is:saved".
  ctx.searchFeature = { setSavedResolver: engine.setSavedResolver, search: engine.search };

  const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);

  async function remember(user, query) {
    const q = clean(query);
    if (!q) return;
    await db.tx(async () => {
      await db.run(`INSERT INTO search_recent (user_id, query, created_at) VALUES (?, ?, ?)
        ON CONFLICT(user_id, query) DO UPDATE SET created_at = excluded.created_at`, [user.id, q, Date.now()]);
      await db.run(`DELETE FROM search_recent WHERE user_id = ? AND query NOT IN (
        SELECT query FROM search_recent WHERE user_id = ? ORDER BY created_at DESC LIMIT ${MAX_RECENT})`, [user.id, user.id]);
    });
  }
  const recent = (user) => db.all('SELECT query, created_at AS at FROM search_recent WHERE user_id = ? ORDER BY created_at DESC LIMIT ?', [user.id, MAX_RECENT]);

  async function runSearch(user, d) {
    const q = clean(d.q);
    const opts = {
      tab: d.tab, sort: d.sort === 'recent' ? 'recent' : 'relevance', limit: d.limit, offset: d.offset,
      tzOffset: d.tzOffset, fileType: typeof d.fileType === 'string' ? d.fileType : undefined, browse: !!d.browse,
      channelId: typeof d.channelId === 'string' ? d.channelId : undefined,
      from: typeof d.from === 'string' ? d.from : undefined,
      before: d.before, after: d.after, counts: d.counts !== false,
    };
    const empty = { query: q, tab: opts.tab || 'messages', sort: opts.sort, results: [], total: 0, offset: 0, hasMore: false,
      counts: { messages: 0, files: 0, channels: 0, people: 0 }, terms: [], resolved: null, invalid: [] };
    if (!q && !opts.browse && !opts.channelId && !opts.from) return empty;
    if (q.length === 1 && !/[\p{L}\p{N}]/u.test(q)) return empty;
    const out = await engine.search(user, q, opts);
    if (d.record && q && !(Number(d.offset) > 0)) await remember(user, q);
    return out;
  }

  on('search', (user, d) => runSearch(user, d), { rateLimit: RATE });

  on('search:recent', async (user) => ({ items: await recent(user) }));
  on('search:recent:remove', async (user, d) => {
    await db.run('DELETE FROM search_recent WHERE user_id = ? AND query = ?', [user.id, clean(d.query)]);
    return { items: await recent(user) };
  });
  on('search:recent:clear', async (user) => {
    await db.run('DELETE FROM search_recent WHERE user_id = ?', [user.id]);
    return { items: [] };
  });

  async function listPeople(user, d) {
    const r = await engine.searchPeople(user, require('./query').parse(clean(d.q)), {
      directory: true, accountType: d.accountType, company: d.company ? clean(d.company) : '', title: d.title ? clean(d.title) : '',
      sort: d.sort, limit: d.limit || 60, offset: d.offset,
    });
    return { ...r, facets: await engine.peopleFacets(user) };
  }
  on('people:list', (user, d) => listPeople(user, d), { rateLimit: RATE });

  // HTTP mirrors (integrations, bots, tests).
  const httpLimit = util.limiter({ max: Math.max(60, RATE.max), windowMs: 60e3 });
  const guard = (req, res, next) => (httpLimit(req.user.id)
    ? res.status(429).json({ error: 'Vas muy rápido, espera un momento', code: 'rate_limited' }) : next());
  app.get('/api/search', auth.requireAuth, guard, http.handler(async (req, res) => {
    const qp = req.query || {};
    res.setHeader('Cache-Control', 'no-store');
    return runSearch(req.user, {
      q: qp.q, tab: qp.tab, sort: qp.sort, limit: Number(qp.limit) || 20, offset: Number(qp.offset) || 0,
      tzOffset: Number(qp.tzOffset) || 0, fileType: qp.fileType, browse: qp.browse === '1',
    });
  }));
  app.get('/api/people', auth.requireAuth, guard, http.handler(async (req, res) => {
    const qp = req.query || {};
    res.setHeader('Cache-Control', 'no-store');
    return listPeople(req.user, {
      q: qp.q, accountType: qp.accountType, company: qp.company, title: qp.title, sort: qp.sort,
      limit: Number(qp.limit) || 60, offset: Number(qp.offset) || 0,
    });
  }));
}

module.exports = { register };
