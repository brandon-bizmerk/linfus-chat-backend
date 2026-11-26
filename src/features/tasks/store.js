// Tareas: validation, CRUD, per-viewer views, lists ("Mis tareas", per channel, all), FTS search and realtime
// fan-out (all async). Every read goes through access.visibleTasksSql / access.canSeeTask; a task someone cannot see answers
// exactly like one that does not exist (no enumeration).
const due = require('./due');
const tzu = require('../notifications/tz');

const STATUSES = ['todo', 'doing', 'review', 'done'];
const PRIORITIES = ['urgent', 'high', 'normal', 'low'];
const fold = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[_-]+/g, ' ').trim();
const STATUS_ALIASES = {
  todo: 'todo', 'por hacer': 'todo', pendiente: 'todo', abierta: 'todo', 'to do': 'todo',
  doing: 'doing', 'en curso': 'doing', 'en progreso': 'doing', 'in progress': 'doing',
  review: 'review', 'en revision': 'review', revision: 'review', 'in review': 'review',
  done: 'done', hecho: 'done', hecha: 'done', completada: 'done', terminada: 'done', complete: 'done',
};
const PRIORITY_ALIASES = { urgent: 'urgent', urgente: 'urgent', high: 'high', alta: 'high', normal: 'normal', media: 'normal', low: 'low', baja: 'low' };
const normStatus = (v) => STATUS_ALIASES[fold(v)] || null;
const normPriority = (v) => PRIORITY_ALIASES[fold(v)] || null;

const MAX_TITLE = 300;
const MAX_DESC = 4000;
const MAX_ASSIGNEES = 20;
const LIST_LIMIT = 500;

// Every task column except the generated seq / fts (never sent around, never copied).
const TASK_COLS = ['id', 'title', 'description', 'status', 'priority', 'due_date', 'due_at', 'channel_id', 'message_id', 'creator_id', 'source',
  'external_id', 'external_url', 'external_list_id', 'external_status', 'external_people', 'completed_at', 'created_at', 'updated_at'];
const taskCols = (alias = '') => TASK_COLS.map((c) => (alias ? `${alias}.${c}` : c)).join(', ');

function createStore(ctx) {
  const { db, access, rt, util, bus } = ctx;
  const bad = (msg, code = 'bad_request') => util.userError(msg, 400, code);
  const gone = () => util.notFound('Esa tarea no existe o no tienes acceso');
  const str = (v, max) => String(v ?? '').replace(/\u0000/g, '').trim().slice(0, max);
  const uniq = (a) => [...new Set(a)];

  // The person's timezone: shell preference (#14) > profile > server.
  async function tzOf(userId) {
    let shellTz = '';
    try {
      const sp = ctx.prefs && (await ctx.prefs.get(userId));
      if (sp) shellTz = sp.tzAuto === false ? sp.tz : (sp.detectedTz || sp.tz);
    } catch { /* shell feature not loaded */ }
    const row = await db.get('SELECT tz FROM users WHERE id = ?', [userId]);
    return tzu.pickTz(shellTz, row && row.tz);
  }

  const loadRow = async (id) => (id ? db.get(`SELECT ${taskCols()} FROM tasks WHERE id = ?`, [String(id)]) : null);
  // task_assignees has no insertion-order column: ctid (insert-only table) keeps the order rowid gave
  const assigneesOf = async (id) => (await db.all('SELECT user_id FROM task_assignees WHERE task_id = ? ORDER BY ctid', [id])).map((r) => r.user_id);

  async function visibleRow(user, id) {
    const row = await loadRow(id);
    if (!row || !(await access.canSeeTask(user, row))) throw gone();
    return row;
  }

  // ---------- views ----------
  // Viewer-independent for non-guests; guests get assignee / creator ids filtered to people they can see and never
  // the names of ClickUp people without a Bizmerk account.
  async function viewsFor(viewer, rows) {
    if (!rows.length) return [];
    const ids = JSON.stringify(rows.map((r) => r.id));
    const assignees = new Map();
    for (const a of await db.all('SELECT task_id, user_id FROM task_assignees WHERE task_id IN (SELECT value FROM bz_each(?)) ORDER BY ctid', [ids])) {
      if (!assignees.has(a.task_id)) assignees.set(a.task_id, []);
      assignees.get(a.task_id).push(a.user_id);
    }
    const msgIds = rows.map((r) => r.message_id).filter(Boolean);
    const parents = new Map(msgIds.length ? (await db.all('SELECT id, parent_id FROM messages WHERE id IN (SELECT value FROM bz_each(?))', [JSON.stringify(msgIds)]))
      .map((m) => [m.id, m.parent_id]) : []);
    const guest = !!viewer && access.isGuest(viewer);
    // which people the viewer may see (only filtered for guests), resolved before building the views
    const seen = new Map();
    if (guest) {
      const people = new Set();
      for (const r of rows) {
        if (r.creator_id) people.add(r.creator_id);
        for (const id of assignees.get(r.id) || []) people.add(id);
      }
      for (const id of people) seen.set(id, !!(await access.canSeeUser(viewer, id)));
    }
    const canSee = (id) => (!guest || !id ? !!id : seen.get(id) === true);
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      description: r.description || '',
      status: r.status,
      priority: r.priority,
      dueDate: r.due_date || null,
      dueAt: r.due_at || null,
      channelId: r.channel_id || null,
      messageId: r.message_id || null,
      threadId: r.message_id ? (parents.get(r.message_id) || null) : null,
      creatorId: canSee(r.creator_id) ? r.creator_id : null,
      assigneeIds: (assignees.get(r.id) || []).filter(canSee),
      source: r.source,
      externalUrl: r.external_url || null,
      externalStatus: r.external_status || null,
      externalPeople: guest ? [] : util.parseJson(r.external_people, []),
      completedAt: r.completed_at || null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }
  const viewOf = async (viewer, row) => (await viewsFor(viewer, [row]))[0];

  // ---------- audience / realtime ----------
  async function audienceIds(row) {
    if (!row) return [];
    if (row.channel_id) return access.channelAudienceIds(row.channel_id);
    if (row.source !== 'native') return (await db.all("SELECT id FROM users WHERE deactivated = 0 AND is_bot = 0 AND role <> 'guest'")).map((r) => r.id);
    return uniq([row.creator_id, ...(await assigneesOf(row.id))]).filter(Boolean);
  }

  const GENERIC = { id: '', role: 'member' };
  // Send the fresh task to everyone who can see it now; 'task:removed' to those who could before (prevIds) and
  // cannot anymore. Guests get their own filtered view.
  async function emit(row, prevIds = []) {
    const now = row ? await audienceIds(row) : [];
    const set = new Set(now);
    if (row && now.length) {
      const users = await db.all(`SELECT ${access.USER_COLS} FROM users WHERE id IN (SELECT value FROM bz_each(?))`, [JSON.stringify(now)]);
      const members = [];
      for (const u of users) if (!access.isGuest(u) && !u.is_bot && (await access.canSeeTask(u, row))) members.push(u.id);
      if (members.length) rt.toUsers(members, 'task:updated', await viewOf(GENERIC, row));
      for (const g of users) {
        if (access.isGuest(g) && (await access.canSeeTask(g, row))) rt.toUser(g.id, 'task:updated', await viewOf(g, row));
      }
    }
    const removed = [];
    for (const id of prevIds) {
      if (!set.has(id) || (row && !(await access.canSeeTask(await access.getUser(id), row)))) removed.push(id);
    }
    const id = row ? row.id : null;
    if (removed.length && id) rt.toUsers(removed, 'task:removed', { id });
  }
  function emitRemoved(id, prevIds) { if (prevIds.length) rt.toUsers(prevIds, 'task:removed', { id }); }

  // ---------- validation ----------
  async function dueFrom(user, d) {
    const tz = await tzOf(user.id);
    try { return due.normalizeDue({ dueDate: d.dueDate, dueTime: d.dueTime, dueAt: d.dueAt }, tz); } catch {
      throw bad('La fecha de vencimiento no es válida', 'bad_due');
    }
  }
  const hasDue = (d) => ['dueDate', 'dueTime', 'dueAt'].some((k) => Object.prototype.hasOwnProperty.call(d, k));

  async function channelFor(user, channelId) {
    const ch = await access.getChannel(String(channelId));
    if (!ch || !(await access.canSeeChannel(user, ch))) throw util.forbidden('No tienes acceso a esa conversación');
    if (ch.archived) throw bad('Esa conversación está archivada', 'archived');
    return ch;
  }

  async function checkAssignees(user, list, channel, current = []) {
    if (list === undefined) return null;
    if (!Array.isArray(list)) throw bad('Lista de personas no válida');
    const ids = uniq(list.map(String).filter(Boolean));
    if (ids.length > MAX_ASSIGNEES) throw bad(`Puedes asignar máximo ${MAX_ASSIGNEES} personas`);
    const cur = new Set(current);
    for (const id of ids) {
      if (cur.has(id) && (!channel || (await access.canSeeChannel(await access.getUser(id), channel)))) continue;
      if (!(await access.canAssignTask(user, id, channel))) throw util.forbidden('No puedes asignar esta tarea a esa persona');
    }
    // guests may only add / remove themselves
    if (access.isGuest(user) && current.some((id) => id !== user.id && !ids.includes(id))) throw util.forbidden('Los invitados no pueden quitar a otras personas de una tarea');
    return ids;
  }

  const canEdit = async (user, row) => {
    if (!(await access.canSeeTask(user, row))) return false;
    if (!access.isGuest(user)) return true;
    return row.creator_id === user.id || (await assigneesOf(row.id)).includes(user.id);
  };

  async function setAssignees(taskId, ids) {
    await db.run('DELETE FROM task_assignees WHERE task_id = ?', [taskId]);
    for (const uid of ids) await db.run('INSERT INTO task_assignees (task_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING', [taskId, uid]);
  }

  // ---------- create / update / delete ----------
  async function create(user, d) {
    const title = str(d.title, MAX_TITLE).replace(/\s+/g, ' ');
    if (!title) throw bad('Escribe un título para la tarea', 'empty_title');
    const priority = d.priority === undefined || d.priority === '' ? 'normal' : normPriority(d.priority);
    if (!priority) throw bad('Esa prioridad no es válida', 'bad_priority');
    const status = d.status === undefined || d.status === '' ? 'todo' : normStatus(d.status);
    if (!status) throw bad('Ese estado no es válido', 'bad_status');
    const dueV = await dueFrom(user, d);
    let channel = null; let messageId = null;
    if (d.messageId) {
      // A task saved from a message stays in that message's conversation (its text came from there).
      const msg = await db.get('SELECT id, channel_id, deleted FROM messages WHERE id = ?', [String(d.messageId)]);
      if (!msg || msg.deleted || !(await access.canSeeChannel(user, msg.channel_id))) throw util.notFound('Ese mensaje no existe o no tienes acceso');
      channel = await channelFor(user, msg.channel_id);
      messageId = msg.id;
    } else if (d.channelId) channel = await channelFor(user, d.channelId);
    if (!channel && access.isGuest(user)) throw util.forbidden('Los invitados solo pueden crear tareas en sus canales');
    const assignees = (await checkAssignees(user, d.assigneeIds, channel)) || [];
    const id = util.newId('tsk');
    const now = Date.now();
    await db.tx(async () => {
      await db.run(`INSERT INTO tasks (id, title, description, status, priority, due_date, due_at, channel_id, message_id, creator_id, source, completed_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'native', ?, ?, ?)`,
      [id, title, str(d.description, MAX_DESC), status, priority, dueV.due_date, dueV.due_at, channel ? channel.id : null, messageId, user.id,
        status === 'done' ? now : null, now, now]);
      await setAssignees(id, assignees);
    });
    const row = await loadRow(id);
    await emit(row);
    await bus.emit('task.created', { task: row, user });
    return viewOf(user, row);
  }

  // hooks.beforeStatus(row, status) — async, e.g. ClickUp write-back; throws to cancel. Runs outside any transaction.
  const hooks = { beforeStatus: null };

  async function update(user, d) {
    const row = await visibleRow(user, d.id);
    if (!(await canEdit(user, row))) throw util.forbidden('No puedes editar esta tarea');
    const prev = await audienceIds(row);
    const set = {};
    let assignees = null;
    if (d.status !== undefined) {
      const s = normStatus(d.status);
      if (!s) throw bad('Ese estado no es válido', 'bad_status');
      set.status = s;
    }
    if (row.source === 'native') {
      if (d.title !== undefined) {
        const title = str(d.title, MAX_TITLE).replace(/\s+/g, ' ');
        if (!title) throw bad('Escribe un título para la tarea', 'empty_title');
        set.title = title;
      }
      if (d.description !== undefined) set.description = str(d.description, MAX_DESC);
      if (d.priority !== undefined) {
        const p = normPriority(d.priority);
        if (!p) throw bad('Esa prioridad no es válida', 'bad_priority');
        set.priority = p;
      }
      if (hasDue(d)) Object.assign(set, await dueFrom(user, d));
      let channel = row.channel_id ? await access.getChannel(row.channel_id) : null;
      if (d.channelId !== undefined && (d.channelId || null) !== (row.channel_id || null)) {
        if (access.isGuest(user)) throw util.forbidden('Los invitados no pueden mover tareas');
        if (row.message_id) throw bad('Una tarea creada desde un mensaje se queda en su conversación', 'message_task');
        channel = d.channelId ? await channelFor(user, d.channelId) : null;
        set.channel_id = channel ? channel.id : null;
      }
      const current = await assigneesOf(row.id);
      assignees = await checkAssignees(user, d.assigneeIds, channel, current);
      // Moving a task: people who cannot see the new place stop being assignees.
      if (assignees === null && set.channel_id !== undefined) {
        assignees = [];
        for (const id of current) if (await access.canAssignTask(await access.getUser(id), id, channel)) assignees.push(id);
      }
    }
    if (set.status && set.status !== row.status) {
      if (hooks.beforeStatus && row.source !== 'native') await hooks.beforeStatus(row, set.status);
      set.completed_at = set.status === 'done' ? Date.now() : null;
    } else delete set.status;
    if (!Object.keys(set).length && assignees === null) return viewOf(user, row);
    set.updated_at = Date.now();
    await db.tx(async () => {
      const cols = Object.keys(set);
      await db.run(`UPDATE tasks SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => set[c]), row.id]);
      if (assignees !== null) await setAssignees(row.id, assignees);
    });
    const next = await loadRow(row.id);
    if (!next) throw gone(); // deleted meanwhile
    await emit(next, prev);
    await bus.emit('task.updated', { task: next, previous: row, user });
    return viewOf(user, next);
  }

  async function remove(user, d) {
    const row = await visibleRow(user, d.id);
    if (row.source !== 'native') throw bad('Las tareas de ClickUp se eliminan en ClickUp', 'external');
    if (row.creator_id !== user.id && !access.isAdmin(user)) throw util.forbidden('Solo quien creó la tarea o un administrador puede eliminarla');
    const prev = await audienceIds(row);
    await db.run('DELETE FROM tasks WHERE id = ?', [row.id]);
    emitRemoved(row.id, prev);
    return { ok: true, id: row.id };
  }

  // ---------- lists ----------
  // rows(user, {scope, channelId, assigneeId, done, extraSql}) -> visible db rows (open tasks unless done).
  async function rows(user, { scope = 'all', channelId = null, assigneeId = null, done = false, ids = null, limit = LIST_LIMIT } = {}) {
    const vis = access.visibleTasksSql(user, 't');
    const where = [vis.sql]; const params = [...vis.params];
    where.push(done ? "t.status = 'done'" : "t.status <> 'done'");
    if (scope === 'mine') {
      where.push(`(EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND a.user_id = ?)
        OR (t.creator_id = ? AND NOT EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id)))`);
      params.push(user.id, user.id);
    }
    if (channelId) { where.push('t.channel_id = ?'); params.push(channelId); }
    if (assigneeId) { where.push('EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND a.user_id = ?)'); params.push(assigneeId); }
    if (ids) { where.push('t.id IN (SELECT value FROM bz_each(?))'); params.push(JSON.stringify(ids)); }
    const order = done ? 'ORDER BY t.completed_at DESC NULLS LAST, t.seq DESC' : 'ORDER BY t.updated_at DESC, t.seq DESC';
    const list = await db.all(`SELECT ${taskCols('t')} FROM tasks t WHERE ${where.join(' AND ')} ${order} LIMIT ?`, [...params, Math.min(limit, LIST_LIMIT)]);
    if (!done) { const tz = await tzOf(user.id); list.sort((a, b) => due.compare(a, b, tz)); }
    return list;
  }

  async function list(user, d) {
    const view = ['mine', 'channel', 'all'].includes(d.view) ? d.view : 'mine';
    let channelId = null;
    if (view === 'channel') {
      const ch = await access.getChannel(String(d.channelId || ''));
      if (!ch || !(await access.canSeeChannel(user, ch))) throw util.forbidden('No tienes acceso a esa conversación');
      channelId = ch.id;
    }
    const done = d.done === true;
    const items = await viewsFor(user, await rows(user, { scope: view === 'mine' ? 'mine' : 'all', channelId, done, limit: done ? 100 : LIST_LIMIT }));
    return { items, tz: await tzOf(user.id) };
  }

  // Full text over title + description (tasks.fts), then the same visibility filter as every list.
  async function searchRows(user, q, { limit = 30, includeDone = true } = {}) {
    const match = ctx.search.toMatch(q);
    if (!match) return [];
    const vis = access.visibleTasksSql(user, 't');
    try {
      return await db.all(`SELECT ${taskCols('t')} FROM tasks t, ${ctx.search.TSQUERY} AS q(q) WHERE t.fts @@ q.q AND ${vis.sql}
        ${includeDone ? '' : "AND t.status <> 'done'"} ORDER BY (t.status = 'done'), ts_rank(t.fts, q.q) DESC, t.updated_at DESC, t.seq DESC LIMIT ?`,
      [match, ...vis.params, Math.min(Math.max(Number(limit) || 30, 1), 100)]);
    } catch (e) {
      if (/tsquery|syntax/i.test(e.message)) return [];
      throw e;
    }
  }
  const search = async (user, d) => ({ items: await viewsFor(user, await searchRows(user, str(d.q, 300), { limit: d.limit })) });

  const get = async (user, d) => ({ task: await viewOf(user, await visibleRow(user, d.id)) });

  return {
    STATUSES, PRIORITIES, normStatus, normPriority, tzOf, loadRow, assigneesOf, visibleRow, viewsFor, viewOf, audienceIds, emit, emitRemoved,
    create, update, remove, rows, list, search, searchRows, get, hooks, setAssignees, TASK_COLS, taskCols,
  };
}

module.exports = { createStore, STATUSES, PRIORITIES, normStatus, normPriority, TASK_COLS, taskCols };
