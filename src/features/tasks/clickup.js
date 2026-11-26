// ClickUp connector (Administración › ClickUp): an owner / admin pastes a personal API token (stored sealed with
// core/secretbox, never sent back — only its last 4 characters), picks a workspace and the lists to sync. Every
// 5 minutes (and on "Sincronizar ahora") open tasks plus the ones closed in the last 14 days are pulled into the
// tasks table as source='clickup'; tasks deleted in ClickUp disappear here. Status changes made in Bizmerk are
// written back. ClickUp tasks are internal (never guests) unless an admin maps a list to a conversation.
// All HTTP goes through workflows/safe-http (public addresses only, pinned DNS, timeouts), with 429 / 5xx backoff.
const safeHttp = require('../workflows/safe-http');
const box = require('../../core/secretbox');
const tzu = require('../notifications/tz');
const due = require('./due');

const DEFAULT_BASE = 'https://api.clickup.com/api/v2';
const JOB = 'tasks.clickup.sync';
const CLOSED_WINDOW = 14 * 86400e3;
const MAX_PAGES = 50;
const TOKEN_RE = /^[A-Za-z0-9_\-]{10,200}$/;
const fold = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
const REVIEW_RE = /review|revis|aprob|qa\b|valida/;

// ClickUp status {status, type} -> Bizmerk status.
function mapStatus(s) {
  const type = s && s.type; const name = fold(s && s.status);
  if (type === 'closed' || type === 'done') return 'done';
  if (REVIEW_RE.test(name)) return 'review';
  if (type === 'open' || /^(to ?do|por hacer|pendiente|open|abierta|backlog|nueva)$/.test(name)) return 'todo';
  return 'doing';
}
// Bizmerk status -> the name of a matching status of that list (for write-back).
function statusNameFor(statuses, status) {
  const list = Array.isArray(statuses) ? statuses : [];
  const of = (pred) => list.find(pred);
  const custom = list.filter((s) => s.type === 'custom');
  let pick;
  if (status === 'done') pick = of((s) => s.type === 'closed') || of((s) => s.type === 'done');
  else if (status === 'todo') pick = of((s) => s.type === 'open');
  else if (status === 'review') pick = custom.find((s) => REVIEW_RE.test(fold(s.status))) || custom[custom.length - 1];
  else pick = custom.find((s) => !REVIEW_RE.test(fold(s.status))) || custom[0];
  return pick ? pick.status : null;
}
const PRIORITY = { urgent: 'urgent', high: 'high', normal: 'normal', low: 'low' };

class ClickUpError extends Error {
  constructor(message, code = 'clickup_error') { super(message); this.code = code; this.expose = true; this.status = 502; }
}

function createClickUp(ctx, store) {
  const { db, access, util, jobs, on, audit } = ctx;
  const T = { timeoutMs: 15000, retries: 3, backoffMs: 1000, maxBackoffMs: 30000 };
  const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });
  const notConfigured = () => new ClickUpError('Conecta ClickUp primero (Administración › ClickUp).', 'clickup_not_configured');

  // ---------- settings ----------
  async function cfg() {
    const s = (await db.getSetting('clickup', null)) || {};
    return {
      baseUrl: typeof s.baseUrl === 'string' && s.baseUrl ? s.baseUrl : DEFAULT_BASE,
      teamId: s.teamId || null,
      teamName: s.teamName || '',
      intervalMin: Number.isInteger(s.intervalMin) && s.intervalMin >= 5 && s.intervalMin <= 1440 ? s.intervalMin : 5,
      lastSyncAt: s.lastSyncAt || null,
      lastError: s.lastError || null,
      lastResult: s.lastResult || null,
    };
  }
  const saveCfg = async (patch) => db.setSetting('clickup', { ...(await cfg()), ...patch });
  const secret = () => db.getSetting('clickup_secret', null);
  const token = async () => { const s = await secret(); return s && s.value ? box.open(s.value) : ''; };
  const configured = async () => !!(await token());
  const listRows = () => db.all('SELECT * FROM clickup_lists ORDER BY space_name, folder_name, name, id');

  // https only (plain http solely for in-process test hosts), public hosts only, no credentials, no trailing slash.
  function checkBase(raw) {
    let u;
    try { u = safeHttp.checkUrl(raw); } catch (e) { throw util.userError(e.message || 'La URL no es válida', 400, 'bad_url'); }
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const testHost = safeHttp.testAllowHosts.has(host);
    if (u.protocol !== 'https:' && !testHost) throw util.userError('La URL de ClickUp debe empezar con https://', 400, 'bad_url');
    const internalName = /^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host);
    const ipLiteral = /^[\d.]+$/.test(host) || host.includes(':');
    if (!testHost && (internalName || (ipLiteral && !safeHttp.isPublicIp(host)))) {
      throw util.userError('Por seguridad no se permiten direcciones internas o privadas', 400, 'bad_url');
    }
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  }

  // ---------- HTTP ----------
  function retryDelay(headers, attempt) {
    const h = headers || {};
    const ra = Number(h['retry-after']);
    if (h['retry-after'] !== undefined && Number.isFinite(ra) && ra >= 0) return ra * 1000;
    const reset = Number(h['x-ratelimit-reset']);
    if (Number.isFinite(reset) && reset > 0) return Math.max(0, reset * 1000 - Date.now());
    return T.backoffMs * 2 ** attempt;
  }

  async function call(method, path, { query = null, body = null, tok = null, base = null } = {}) {
    const key = tok || (await token());
    if (!key) throw notConfigured();
    const url = new URL(`${base || (await cfg()).baseUrl}${path}`);
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    for (let attempt = 0; ; attempt++) {
      let r;
      try {
        r = await safeHttp.request({
          url: url.toString(), method, body,
          headers: { Authorization: key, 'User-Agent': 'Bizmerk-Tasks/1.0', Accept: 'application/json' },
          timeoutMs: T.timeoutMs, maxBytes: 16 * 1024 * 1024,
        });
      } catch (e) {
        const timeout = /tiempo/.test(e.message || '');
        const blocked = /seguridad|URL/.test(e.message || '');
        if (!timeout && !blocked && attempt < T.retries) { await sleep(Math.min(T.backoffMs * 2 ** attempt, T.maxBackoffMs)); continue; }
        if (timeout) throw new ClickUpError('ClickUp no respondió a tiempo. Intenta de nuevo en un momento.', 'clickup_timeout');
        throw new ClickUpError(`No se pudo conectar con ClickUp: ${e.message}`, 'clickup_network');
      }
      if (r.status === 429 || r.status >= 500) {
        if (attempt < T.retries) { await sleep(Math.min(retryDelay(r.headers, attempt), T.maxBackoffMs)); continue; }
        throw r.status === 429
          ? new ClickUpError('ClickUp está limitando las solicitudes (429). Se reintentará en la próxima sincronización.', 'clickup_rate_limited')
          : new ClickUpError(`ClickUp respondió con un error (${r.status}).`, 'clickup_server');
      }
      if (r.status === 401 || r.status === 403) throw new ClickUpError('El token de ClickUp no es válido o no tiene acceso. Revísalo en Administración › ClickUp.', 'clickup_bad_token');
      if (r.status === 404) throw new ClickUpError('ClickUp no encontró ese recurso (¿se eliminó la lista?).', 'clickup_not_found');
      if (r.status >= 400) throw new ClickUpError(`ClickUp rechazó la solicitud (${r.status}).`, 'clickup_rejected');
      if (r.truncated) throw new ClickUpError('La respuesta de ClickUp es demasiado grande.', 'clickup_too_large');
      try { return r.body ? JSON.parse(r.body) : {}; } catch { throw new ClickUpError('ClickUp devolvió una respuesta no válida.', 'clickup_bad_response'); }
    }
  }

  async function teams(opts) {
    const r = await call('GET', '/team', opts);
    return (Array.isArray(r.teams) ? r.teams : []).map((t) => ({ id: String(t.id), name: String(t.name || '').slice(0, 120) }));
  }

  async function hierarchy(teamId) {
    const spaces = (await call('GET', `/team/${encodeURIComponent(teamId)}/space`, { query: { archived: 'false' } })).spaces || [];
    const out = [];
    for (const sp of spaces.slice(0, 100)) {
      const space = String(sp.name || '').slice(0, 120);
      const folders = (await call('GET', `/space/${encodeURIComponent(sp.id)}/folder`, { query: { archived: 'false' } })).folders || [];
      for (const f of folders) for (const l of f.lists || []) out.push({ id: String(l.id), name: String(l.name || '').slice(0, 120), space, folder: String(f.name || '').slice(0, 120) });
      const loose = (await call('GET', `/space/${encodeURIComponent(sp.id)}/list`, { query: { archived: 'false' } })).lists || [];
      for (const l of loose) out.push({ id: String(l.id), name: String(l.name || '').slice(0, 120), space, folder: '' });
    }
    return out.slice(0, 1000);
  }

  // ---------- mapping ----------
  async function peopleIndex() {
    const m = new Map();
    for (const u of await db.all(`SELECT ${access.USER_COLS} FROM users WHERE is_bot = 0 AND deactivated = 0`)) m.set(String(u.email).toLowerCase(), u);
    return m;
  }

  async function mapTask(t, list, people) {
    const channel = list.channel_id ? await access.getChannel(list.channel_id) : null;
    const assigneeIds = []; const external = [];
    for (const a of Array.isArray(t.assignees) ? t.assignees : []) {
      const u = a && a.email ? people.get(String(a.email).toLowerCase()) : null;
      // never assign someone who could not see the task (a guest on an internal list, a non-member of the channel)
      if (u && access.isActive(u) && (await access.canAssignTask(u, u.id, channel))) assigneeIds.push(u.id);
      else if (!u) external.push(String((a && (a.username || a.email)) || '').slice(0, 80));
    }
    const ms = t.due_date ? Number(t.due_date) : null;
    const timed = !!(ms && t.due_date_time);
    const status = mapStatus(t.status);
    return {
      title: String(t.name || '').replace(/\s+/g, ' ').trim().slice(0, 300) || '(sin título)',
      description: String(t.text_content || t.description || '').slice(0, 4000),
      status,
      priority: PRIORITY[t.priority && t.priority.priority] || 'normal',
      due_date: ms ? due.dayKey(ms, tzu.SERVER_TZ) : null,
      due_at: timed ? ms : null,
      channel_id: channel ? channel.id : null,
      external_url: /^https:\/\//.test(String(t.url || '')) ? String(t.url).slice(0, 500) : null,
      external_status: String((t.status && t.status.status) || '').slice(0, 80),
      external_people: JSON.stringify(external.filter(Boolean).slice(0, 20)),
      external_list_id: list.id,
      completed_at: status === 'done' ? (Number(t.date_closed) || Number(t.date_updated) || null) : null,
      assigneeIds,
    };
  }

  const FIELDS = ['title', 'description', 'status', 'priority', 'due_date', 'due_at', 'channel_id', 'external_url', 'external_status', 'external_people', 'external_list_id', 'completed_at'];

  const strip = (v) => (typeof v === 'string' ? v.replace(/\u0000/g, '') : v); // PostgreSQL rejects NUL in TEXT
  async function upsert(t, list, people, stats) {
    const extId = String(t.id || '');
    if (!extId) return null;
    const m = await mapTask(t, list, people);
    for (const f of FIELDS) m[f] = strip(m[f]);
    const row = await db.get(`SELECT ${store.taskCols()} FROM tasks WHERE source = 'clickup' AND external_id = ?`, [extId]);
    if (!row) {
      const id = util.newId('tsk');
      const now = Date.now();
      const inserted = await db.tx(async () => {
        // the unique (source, external_id) index: a concurrent sync of the same task inserts it only once
        const ins = await db.run(`INSERT INTO tasks (id, ${FIELDS.join(', ')}, source, external_id, created_at, updated_at)
          VALUES (?, ${FIELDS.map(() => '?').join(', ')}, 'clickup', ?, ?, ?)
          ON CONFLICT (source, external_id) WHERE external_id IS NOT NULL DO NOTHING`, [id, ...FIELDS.map((f) => m[f]), extId, now, Number(t.date_updated) || now]);
        if (!ins.changes) return false;
        await store.setAssignees(id, m.assigneeIds);
        return true;
      });
      if (!inserted) {
        const other = await db.get("SELECT id FROM tasks WHERE source = 'clickup' AND external_id = ?", [extId]);
        return other ? other.id : null;
      }
      stats.created++;
      await store.emit(await store.loadRow(id));
      return id;
    }
    const cur = await store.assigneesOf(row.id);
    const same = FIELDS.every((f) => (row[f] ?? null) === (m[f] ?? null)) && cur.length === m.assigneeIds.length && cur.every((x) => m.assigneeIds.includes(x));
    if (same) return row.id;
    const prev = await store.audienceIds(row);
    await db.tx(async () => {
      await db.run(`UPDATE tasks SET ${FIELDS.map((f) => `${f} = ?`).join(', ')}, updated_at = ? WHERE id = ?`,
        [...FIELDS.map((f) => m[f]), Math.max(Number(t.date_updated) || 0, row.updated_at), row.id]);
      await store.setAssignees(row.id, m.assigneeIds);
    });
    stats.updated++;
    const next = await store.loadRow(row.id);
    if (next) await store.emit(next, prev);
    return row.id;
  }

  async function removeTask(row, stats) {
    const prev = await store.audienceIds(row);
    await db.run('DELETE FROM tasks WHERE id = ?', [row.id]);
    store.emitRemoved(row.id, prev);
    stats.removed++;
  }

  async function syncList(list, people, stats) {
    const info = await call('GET', `/list/${encodeURIComponent(list.id)}`);
    await db.run("UPDATE clickup_lists SET statuses = ?, name = COALESCE(NULLIF(?, ''), name) WHERE id = ?",
      [strip(JSON.stringify((info.statuses || []).map((s) => ({ status: String(s.status || ''), type: String(s.type || '') })))), strip(String(info.name || '').slice(0, 120)), list.id]);
    const fresh = await db.get('SELECT * FROM clickup_lists WHERE id = ?', [list.id]);
    if (!fresh) return; // unlinked meanwhile
    const seen = new Set();
    const pull = async (query) => {
      for (let page = 0; page < MAX_PAGES; page++) {
        const r = await call('GET', `/list/${encodeURIComponent(list.id)}/task`, { query: { archived: 'false', subtasks: 'true', ...query, page } });
        const tasks = Array.isArray(r.tasks) ? r.tasks : [];
        for (const t of tasks) { const id = await upsert(t, fresh, people, stats); if (id) seen.add(id); }
        if (!tasks.length || r.last_page === true || (r.last_page === undefined && tasks.length < 100)) break;
      }
    };
    await pull({ include_closed: 'false' });
    await pull({ include_closed: 'true', date_updated_gt: Date.now() - CLOSED_WINDOW });
    for (const row of await db.all(`SELECT ${store.taskCols()} FROM tasks WHERE source = 'clickup' AND external_list_id = ?`, [list.id])) {
      if (!seen.has(row.id)) await removeTask(row, stats);
    }
    await db.run('UPDATE clickup_lists SET last_sync_at = ?, last_error = NULL WHERE id = ?', [Date.now(), list.id]);
  }

  let running = null;
  function sync() {
    if (running) return running;
    running = (async () => {
      const stats = { ok: true, lists: 0, created: 0, updated: 0, removed: 0, error: null, at: Date.now() };
      try {
        if (!(await configured())) throw notConfigured();
        const people = await peopleIndex();
        for (const list of await listRows()) {
          try {
            await syncList(list, people, stats);
            stats.lists++;
          } catch (e) {
            if (db.isOpen) await db.run('UPDATE clickup_lists SET last_error = ? WHERE id = ?', [String(e.message).slice(0, 300), list.id]);
            if (e.code === 'clickup_bad_token' || e.code === 'clickup_not_configured') throw e; // nothing else will work
            stats.ok = false;
            stats.error = e.expose ? e.message : 'No se pudo sincronizar una lista';
            if (!e.expose) console.error('[tasks] clickup list', e);
          }
        }
      } catch (e) {
        stats.ok = false;
        stats.error = e.expose ? e.message : 'No se pudo sincronizar con ClickUp';
        if (!e.expose) console.error('[tasks] clickup sync', e);
      }
      if (db.isOpen) { try { await saveCfg({ lastSyncAt: stats.at, lastError: stats.error, lastResult: stats }); } catch (e) { console.error('[tasks] clickup sync', e); } }
      return stats;
    })().finally(() => { running = null; });
    return running;
  }

  // ---------- schedule ----------
  async function reschedule() {
    if ((await configured()) && (await listRows()).length) await jobs.schedule(JOB, Date.now() + (await cfg()).intervalMin * 60e3, {}, { dedupeKey: JOB });
    else await jobs.cancel(JOB);
  }

  // A list's mapping changed: move its tasks right away (assignees who cannot see the new place are dropped).
  async function remapList(listId, channelId) {
    const channel = channelId ? await access.getChannel(channelId) : null;
    for (const row of await db.all(`SELECT ${store.taskCols()} FROM tasks WHERE source = 'clickup' AND external_list_id = ?`, [listId])) {
      if ((row.channel_id || null) === (channel ? channel.id : null)) continue;
      const prev = await store.audienceIds(row);
      const keep = [];
      for (const id of await store.assigneesOf(row.id)) if (await access.canAssignTask(await access.getUser(id), id, channel)) keep.push(id);
      await db.tx(async () => {
        await db.run('UPDATE tasks SET channel_id = ?, updated_at = ? WHERE id = ?', [channel ? channel.id : null, Date.now(), row.id]);
        await store.setAssignees(row.id, keep);
      });
      const next = await store.loadRow(row.id);
      if (next) await store.emit(next, prev);
    }
  }
  async function dropTasks(where, params) {
    const stats = { removed: 0 };
    for (const row of await db.all(`SELECT ${store.taskCols()} FROM tasks WHERE source = 'clickup' AND ${where}`, params)) await removeTask(row, stats);
    return stats.removed;
  }

  // ---------- write-back ----------
  store.hooks.beforeStatus = async (row, status) => {
    if (row.source !== 'clickup' || !row.external_id) return;
    const list = await db.get('SELECT statuses FROM clickup_lists WHERE id = ?', [row.external_list_id]);
    const name = statusNameFor(util.parseJson(list && list.statuses, []), status);
    if (!name) throw util.userError('Esa lista de ClickUp no tiene un estado equivalente', 400, 'clickup_status');
    try {
      await call('PUT', `/task/${encodeURIComponent(row.external_id)}`, { body: { status: name } });
    } catch (e) {
      throw util.userError(`No se pudo actualizar en ClickUp: ${e.expose ? e.message : 'error de conexión'}`, 502, 'clickup_write');
    }
    await db.run('UPDATE tasks SET external_status = ? WHERE id = ?', [name, row.id]);
  };

  // ---------- admin ----------
  async function view() {
    const c = await cfg(); const s = await secret();
    return {
      configured: await configured(),
      last4: s && s.last4 ? s.last4 : '',
      tokenUpdatedAt: s ? s.updatedAt : null,
      baseUrl: c.baseUrl, defaultBaseUrl: DEFAULT_BASE,
      teamId: c.teamId, teamName: c.teamName, intervalMin: c.intervalMin,
      lastSyncAt: c.lastSyncAt, lastError: c.lastError, lastResult: c.lastResult, syncing: !!running,
      lists: (await listRows()).map((l) => ({ id: l.id, name: l.name, space: l.space_name, folder: l.folder_name, channelId: l.channel_id || null, lastSyncAt: l.last_sync_at, lastError: l.last_error })),
    };
  }
  const requireAdmin = (user) => { if (!access.isAdmin(user)) throw util.forbidden('Solo los administradores pueden configurar ClickUp'); };
  const clip = (v, n = 120) => String(v ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, n);

  async function disconnect(user) {
    await db.run("DELETE FROM settings WHERE key = 'clickup_secret'");
    await db.run('DELETE FROM clickup_lists');
    await dropTasks('1 = 1', []);
    await saveCfg({ teamId: null, teamName: '', lastError: null, lastResult: null });
    await reschedule();
    await audit(user.id, 'tasks.clickup', { changes: ['clearToken'] });
    return view();
  }

  async function save(user, d) {
    requireAdmin(user);
    if (d.clearToken === true) return disconnect(user);
    const changes = [];
    const before = (await cfg()).baseUrl;
    let base = before;
    if (d.baseUrl !== undefined) base = String(d.baseUrl || '').trim() ? checkBase(d.baseUrl) : DEFAULT_BASE;
    const newTok = typeof d.token === 'string' && d.token.trim() ? d.token.trim() : null;
    if (newTok && !TOKEN_RE.test(newTok)) throw util.userError('Ese token no parece válido. Cópialo completo desde ClickUp › Configuración › Apps.', 400, 'bad_token');
    let found = null;
    const key = newTok || (await token());
    if (key && (newTok || base !== before)) found = await teams({ tok: key, base }); // validate before saving anything
    if (newTok) {
      await db.setSetting('clickup_secret', { value: box.seal(newTok), last4: newTok.slice(-4), updatedAt: Date.now(), updatedBy: user.id });
      changes.push('token');
    }
    if (base !== (await cfg()).baseUrl) { await saveCfg({ baseUrl: base }); changes.push('baseUrl'); }
    if (d.intervalMin !== undefined) {
      const n = Number(d.intervalMin);
      if (!Number.isInteger(n) || n < 5 || n > 1440) throw util.userError('El intervalo debe estar entre 5 y 1440 minutos', 400, 'bad_interval');
      await saveCfg({ intervalMin: n }); changes.push('intervalMin');
    }
    await audit(user.id, 'tasks.clickup', { changes }); // never the token itself
    await reschedule();
    return { ...(await view()), ...(found ? { teams: found } : {}) };
  }

  async function setLists(user, d) {
    requireAdmin(user);
    if (!(await configured())) throw notConfigured();
    const teamId = clip(d.teamId, 40);
    if (!teamId) throw util.userError('Elige un espacio de trabajo de ClickUp', 400, 'bad_team');
    const team = (await teams()).find((t) => t.id === teamId);
    if (!team) throw util.userError('Ese espacio de trabajo de ClickUp no existe o el token no tiene acceso', 400, 'bad_team');
    const wanted = new Map();
    for (const it of Array.isArray(d.lists) ? d.lists.slice(0, 200) : []) {
      const id = clip(it && it.id, 40);
      if (!/^[A-Za-z0-9_-]+$/.test(id)) continue;
      let channelId = null;
      if (it.channelId) {
        const c = await access.getChannel(String(it.channelId));
        if (!c || !(await access.canSeeChannel(user, c)) || c.type === 'dm' || c.type === 'group' || c.archived) throw util.userError('Solo puedes vincular listas a canales que puedes ver', 400, 'bad_channel');
        channelId = c.id;
      }
      wanted.set(id, { id, name: clip(it.name), space: clip(it.space), folder: clip(it.folder), channelId });
    }
    const prevTeam = (await cfg()).teamId;
    const teamChanged = !!prevTeam && prevTeam !== teamId;
    for (const l of await listRows()) {
      if (!wanted.has(l.id) || teamChanged) { await db.run('DELETE FROM clickup_lists WHERE id = ?', [l.id]); await dropTasks('external_list_id = ?', [l.id]); }
    }
    for (const w of wanted.values()) {
      const cur = await db.get('SELECT * FROM clickup_lists WHERE id = ?', [w.id]);
      if (cur) {
        await db.run("UPDATE clickup_lists SET name = COALESCE(NULLIF(?, ''), name), space_name = COALESCE(NULLIF(?, ''), space_name), channel_id = ? WHERE id = ?",
          [w.name, w.space, w.channelId, w.id]);
        if ((cur.channel_id || null) !== w.channelId) await remapList(w.id, w.channelId);
      } else {
        await db.run('INSERT INTO clickup_lists (id, team_id, name, space_name, folder_name, channel_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [w.id, teamId, w.name, w.space, w.folder, w.channelId, Date.now()]);
      }
    }
    await saveCfg({ teamId, teamName: team.name });
    await audit(user.id, 'tasks.clickup.lists', { teamId, lists: [...wanted.keys()], mapped: [...wanted.values()].filter((w) => w.channelId).map((w) => w.id) });
    await reschedule();
    return view();
  }

  // What any non-guest client may know (to show the ClickUp chip / filters). Guests: nothing.
  const publicInfo = async (user) => (user && !access.isGuest(user) ? { connected: (await configured()) && (await listRows()).length > 0 } : null);

  async function register() {
    jobs.define(JOB, async () => {
      await reschedule(); // next run first, so a failure never stops the schedule
      await sync();
    }, { maxAttempts: 1 });
    on('tasks:clickup:get', async (user) => { requireAdmin(user); return view(); });
    on('tasks:clickup:save', (user, d) => save(user, d), { rateLimit: { max: 10, windowMs: 60e3 } });
    on('tasks:clickup:teams', async (user) => { requireAdmin(user); return { teams: await teams() }; }, { rateLimit: { max: 20, windowMs: 60e3 } });
    on('tasks:clickup:lists', async (user, d) => {
      requireAdmin(user);
      const teamId = clip(d.teamId, 40) || (await cfg()).teamId;
      if (!teamId) throw util.userError('Elige un espacio de trabajo de ClickUp', 400, 'bad_team');
      return { lists: await hierarchy(teamId) };
    }, { rateLimit: { max: 20, windowMs: 60e3 } });
    on('tasks:clickup:setLists', (user, d) => setLists(user, d), { rateLimit: { max: 20, windowMs: 60e3 } });
    on('tasks:clickup:sync', async (user) => {
      requireAdmin(user);
      const result = await sync();
      await reschedule();
      return { result, view: await view() };
    }, { rateLimit: { max: 6, windowMs: 60e3 } });
    if (await configured()) await reschedule();
  }

  const tune = (o = {}) => Object.assign(T, o); // tests

  return { register, sync, view, publicInfo, teams, hierarchy, tune, mapStatus, statusNameFor, configured };
}

module.exports = { createClickUp, mapStatus, statusNameFor, DEFAULT_BASE };
