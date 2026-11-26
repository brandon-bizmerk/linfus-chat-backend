// Local stand-in for the ClickUp API v2 (only what the connector uses). Never talks to the real ClickUp.
//   const fake = await startFakeClickUp({ token: 'pk_1_ABC' }); fake.baseUrl -> http://127.0.0.1:<port>/api/v2
// fake.state.tasks[listId] = [task...]; fake.failNext(pathRegex, status, headers) scripts errors (e.g. 429).
const http = require('http');

const STATUSES = [
  { status: 'to do', type: 'open', orderindex: 0 },
  { status: 'in progress', type: 'custom', orderindex: 1 },
  { status: 'review', type: 'custom', orderindex: 2 },
  { status: 'complete', type: 'closed', orderindex: 3 },
];

async function startFakeClickUp({ token = 'pk_1_GOODTOKEN0123456789' } = {}) {
  const state = {
    token,
    teams: [{ id: 'T1', name: 'Bizmerk Agency', members: [] }, { id: 'TSLOW', name: 'Lento', members: [] }],
    spaces: { T1: [{ id: 'S1', name: 'Clientes' }] },
    folders: { S1: [{ id: 'F1', name: 'ACME', lists: [{ id: 'L2', name: 'Campañas ACME' }] }] },
    folderless: { S1: [{ id: 'L1', name: 'Interno' }] },
    lists: { L1: { id: 'L1', name: 'Interno', statuses: STATUSES }, L2: { id: 'L2', name: 'Campañas ACME', statuses: STATUSES } },
    tasks: { L1: [], L2: [] },
    requests: [],
    puts: [],
    failures: [],
  };
  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const p = u.pathname.replace(/^\/api\/v2/, '');
      state.requests.push({ method: req.method, path: p, query: Object.fromEntries(u.searchParams), auth: req.headers.authorization });
      const f = state.failures.findIndex((x) => x.re.test(p));
      if (f >= 0) {
        const fail = state.failures[f];
        if (--fail.times <= 0) state.failures.splice(f, 1);
        return send(res, fail.status, { err: 'scripted', ECODE: 'TEST' }, fail.headers);
      }
      if (req.headers.authorization !== state.token) return send(res, 401, { err: 'Token invalid', ECODE: 'OAUTH_025' });
      let m;
      if (req.method === 'GET' && p === '/team') return send(res, 200, { teams: state.teams });
      if (req.method === 'GET' && (m = /^\/team\/([^/]+)\/space$/.exec(p))) {
        if (m[1] === 'TSLOW') return undefined; // never answers (timeout test)
        return send(res, 200, { spaces: state.spaces[m[1]] || [] });
      }
      if (req.method === 'GET' && (m = /^\/space\/([^/]+)\/folder$/.exec(p))) return send(res, 200, { folders: state.folders[m[1]] || [] });
      if (req.method === 'GET' && (m = /^\/space\/([^/]+)\/list$/.exec(p))) return send(res, 200, { lists: state.folderless[m[1]] || [] });
      if (req.method === 'GET' && (m = /^\/list\/([^/]+)$/.exec(p))) return state.lists[m[1]] ? send(res, 200, state.lists[m[1]]) : send(res, 404, { err: 'List not found' });
      if (req.method === 'GET' && (m = /^\/list\/([^/]+)\/task$/.exec(p))) {
        const all = state.tasks[m[1]] || [];
        const closed = u.searchParams.get('include_closed') === 'true';
        const gt = Number(u.searchParams.get('date_updated_gt') || 0);
        const list = all.filter((t) => (closed ? t.status.type === 'closed' && Number(t.date_updated) > gt : t.status.type !== 'closed'));
        const page = Number(u.searchParams.get('page') || 0);
        const size = 2; // tiny pages to exercise pagination
        const chunk = list.slice(page * size, page * size + size);
        return send(res, 200, { tasks: chunk, last_page: (page + 1) * size >= list.length });
      }
      if (req.method === 'PUT' && (m = /^\/task\/([^/]+)$/.exec(p))) {
        const body = JSON.parse(raw || '{}');
        state.puts.push({ id: m[1], body });
        for (const l of Object.values(state.tasks)) {
          const t = l.find((x) => x.id === m[1]);
          if (t && body.status) {
            const st = STATUSES.find((s) => s.status === body.status);
            t.status = { status: body.status, type: st ? st.type : 'custom' };
            t.date_updated = String(Date.now());
          }
        }
        return send(res, 200, { id: m[1] });
      }
      return send(res, 404, { err: 'Route not found' });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    state,
    port,
    baseUrl: `http://127.0.0.1:${port}/api/v2`,
    failNext(re, status, headers = {}, times = 1) { state.failures.push({ re, status, headers, times }); },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

// A ClickUp task object as the API returns it.
function cuTask(id, o = {}) {
  return {
    id,
    name: o.name || `Tarea ${id}`,
    text_content: o.text || '',
    description: o.text || '',
    status: o.status || { status: 'to do', type: 'open' },
    priority: o.priority === undefined ? null : (o.priority && { priority: o.priority, id: '1' }),
    due_date: o.due === undefined ? null : String(o.due),
    due_date_time: !!o.dueTime,
    assignees: (o.assignees || []).map((a, i) => ({ id: 100 + i, username: a.name || a.email, email: a.email })),
    url: `https://app.clickup.com/t/${id}`,
    date_updated: String(o.updated || Date.now()),
    date_closed: o.closed ? String(o.closed) : null,
  };
}

module.exports = { startFakeClickUp, cuTask, STATUSES };
