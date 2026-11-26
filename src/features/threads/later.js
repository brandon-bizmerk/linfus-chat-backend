// "Más tarde" (Slack Later): saved messages/files with states (En curso / Archivados / Completados) and reminders.
// Everything is private to its owner: events only go to the owner's own sockets.

const STATES = ['in_progress', 'archived', 'completed'];
const MAX_ITEMS = 10000;
const FIVE_YEARS = 5 * 366 * 86400000;

module.exports = function laterModule(ctx) {
  const { db, access, rt, bus, views, jobs, storage, util } = ctx;
  const err = (msg, code, status = 400) => new util.AppError(msg, { status, code });
  const JOB = 'later.reminder_due';
  const jobKey = (id) => `later.reminder:${id}`;

  const own = (user, id) => db.get('SELECT * FROM saved_items WHERE id = ? AND user_id = ?', [String(id || ''), user.id]);

  async function counts(user) {
    const now = Date.now();
    const r = (await db.get(`SELECT
        SUM((state = 'in_progress')::int) AS "inProgress",
        SUM((state = 'in_progress' AND remind_at IS NOT NULL AND remind_at <= ?)::int) AS overdue,
        SUM((state = 'archived')::int) AS archived,
        SUM((state = 'completed')::int) AS completed
      FROM saved_items WHERE user_id = ?`, [now, user.id])) || {};
    return { inProgress: Number(r.inProgress) || 0, overdue: Number(r.overdue) || 0, archived: Number(r.archived) || 0, completed: Number(r.completed) || 0 };
  }

  // Item view. Targets the viewer can no longer read are returned without any content (privacy).
  async function itemViews(user, rows) {
    const msgIds = rows.map((r) => r.message_id).filter(Boolean);
    const msgRows = msgIds.length ? await db.all('SELECT * FROM messages WHERE id IN (SELECT value FROM bz_each(?))', [JSON.stringify(msgIds)]) : [];
    const msgs = new Map((await views.messageViews(msgRows)).map((m) => [m.id, m]));
    const visible = new Set(await access.visibleChannelIds(user));
    const roots = new Map();
    const parentIds = [...new Set(msgRows.filter((m) => m.parent_id).map((m) => m.parent_id))];
    if (parentIds.length) {
      for (const p of await db.all('SELECT id, text, deleted, user_id FROM messages WHERE id IN (SELECT value FROM bz_each(?))', [JSON.stringify(parentIds)])) roots.set(p.id, p);
    }
    const now = Date.now();
    const out = [];
    for (const r of rows) {
      const base = {
        id: r.id, state: r.state, remindAt: r.remind_at || null, reminderFiredAt: r.reminder_fired_at || null,
        overdue: !!(r.state === 'in_progress' && r.remind_at && r.remind_at <= now),
        createdAt: r.created_at, stateChangedAt: r.state_changed_at, archivedAt: r.archived_at || null, completedAt: r.completed_at || null,
        type: r.message_id ? 'message' : 'file', messageId: r.message_id || null, fileId: r.file_id || null,
        channelId: null, message: null, file: null, unavailable: null,
      };
      if (r.message_id) {
        const m = msgs.get(r.message_id);
        if (!m || !visible.has(m.channelId)) { out.push({ ...base, unavailable: 'no_access' }); continue; }
        if (m.deleted) { out.push({ ...base, channelId: m.channelId, unavailable: 'deleted' }); continue; }
        const root = m.parentId ? roots.get(m.parentId) : null;
        out.push({
          ...base, channelId: m.channelId, message: m,
          rootPreview: root ? (root.deleted ? null : String(root.text || '').slice(0, 200)) : null,
        });
        continue;
      }
      const f = r.file_id ? await storage.getFile(r.file_id) : null;
      if (!f || !(await access.canSeeFile(user, f))) { out.push({ ...base, unavailable: 'no_access' }); continue; }
      out.push({ ...base, channelId: f.channel_id || null, file: { ...storage.fileView(f), userId: f.user_id, at: f.created_at } });
    }
    return out;
  }
  const itemView = async (user, row) => (await itemViews(user, [row]))[0];

  async function emitItem(user, row) {
    rt.toUser(user.id, 'later:item', { item: await itemView(user, row) });
    rt.toUser(user.id, 'later:counts', await counts(user));
  }

  function parseRemind(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = typeof v === 'number' ? v : Date.parse(v);
    if (!Number.isFinite(n)) throw err('Fecha de recordatorio inválida', 'invalid_reminder_time');
    const now = Date.now();
    if (n < now - 30000 || n > now + FIVE_YEARS) throw err('Elige una fecha futura para el recordatorio', 'invalid_reminder_time');
    return Math.floor(n);
  }

  async function scheduleReminder(row) {
    if (row.remind_at && row.state === 'in_progress' && !row.reminder_fired_at) {
      await jobs.schedule(JOB, row.remind_at, { itemId: row.id, remindAt: row.remind_at }, { dedupeKey: jobKey(row.id) });
    } else {
      await jobs.cancel(jobKey(row.id));
    }
  }

  // Save (or move back to En curso) a message / file. remindAt optional.
  async function save(user, { messageId, fileId, remindAt }) {
    let target;
    if (messageId) {
      const m = await db.get('SELECT id, channel_id, deleted FROM messages WHERE id = ?', [String(messageId)]);
      if (!m || !(await access.canSeeChannel(user, m.channel_id))) throw err('Ese mensaje no existe', 'not_found', 404);
      if (m.deleted) throw err('No se puede guardar un mensaje eliminado', 'item_not_savable');
      target = { col: 'message_id', id: m.id };
    } else if (fileId) {
      const f = await storage.getFile(String(fileId));
      if (!f || f.kind !== 'file' || !(await access.canSeeFile(user, f))) throw err('Ese archivo no existe', 'not_found', 404);
      target = { col: 'file_id', id: f.id };
    } else throw err('Solicitud inválida', 'bad_request');
    const when = remindAt !== undefined ? parseRemind(remindAt) : undefined;
    const now = Date.now();
    const savedId = await db.tx(async () => { // find-or-create + the 10.000 limit under the write lock
      const row = await db.get(`SELECT * FROM saved_items WHERE user_id = ? AND ${target.col} = ?`, [user.id, target.id]);
      if (row) {
        const keepRemind = when !== undefined ? when : (row.remind_at && row.remind_at > now && !row.reminder_fired_at ? row.remind_at : null);
        await db.run(`UPDATE saved_items SET state = 'in_progress', state_changed_at = ?, archived_at = NULL, completed_at = NULL, remind_at = ?,
          reminder_fired_at = CASE WHEN ?::int = 1 THEN NULL ELSE reminder_fired_at END WHERE id = ?`,
        [row.state === 'in_progress' ? row.state_changed_at : now, keepRemind, keepRemind !== row.remind_at ? 1 : 0, row.id]);
        return row.id;
      }
      if ((await db.get('SELECT COUNT(*) AS n FROM saved_items WHERE user_id = ?', [user.id])).n >= MAX_ITEMS) {
        throw err('Llegaste al máximo de 10.000 elementos en Más tarde', 'later_limit_reached', 409);
      }
      const id = util.newId('sav');
      await db.run(`INSERT INTO saved_items (id, user_id, ${target.col}, state, remind_at, created_at, state_changed_at) VALUES (?, ?, ?, 'in_progress', ?, ?, ?)`,
        [id, user.id, target.id, when || null, now, now]);
      return id;
    });
    const row = await own(user, savedId);
    await scheduleReminder(row);
    await emitItem(user, row);
    return { item: await itemView(user, row), counts: await counts(user) };
  }

  async function update(user, { id, state, remindAt }) {
    let row = await own(user, id);
    if (!row) throw err('Ese elemento no existe', 'not_found', 404);
    if (state === undefined && remindAt === undefined) throw err('Solicitud inválida', 'bad_request');
    if (state !== undefined && !STATES.includes(state)) throw err('Estado inválido', 'bad_request');
    const now = Date.now();
    const next = state || row.state;
    let when = row.remind_at;
    let fired = row.reminder_fired_at;
    if (remindAt !== undefined) {
      when = parseRemind(remindAt);
      if (when && next !== 'in_progress') throw err('Solo puedes poner recordatorios en elementos en curso', 'invalid_state_transition', 409);
      fired = null;
    }
    if (next !== 'in_progress') { when = null; fired = null; }
    await db.run(`UPDATE saved_items SET state = ?, remind_at = ?, reminder_fired_at = ?, state_changed_at = ?,
      archived_at = ?, completed_at = ? WHERE id = ?`, [
      next, when, fired, next !== row.state ? now : row.state_changed_at,
      next === 'archived' ? (row.state === 'archived' ? row.archived_at : now) : null,
      next === 'completed' ? (row.state === 'completed' ? row.completed_at : now) : null,
      row.id,
    ]);
    row = await own(user, row.id);
    await scheduleReminder(row);
    await emitItem(user, row);
    return { item: await itemView(user, row), counts: await counts(user) };
  }

  async function remove(user, { id, messageId, fileId }) {
    let row = null;
    if (id) row = await own(user, id);
    else if (messageId) row = await db.get('SELECT * FROM saved_items WHERE user_id = ? AND message_id = ?', [user.id, String(messageId)]);
    else if (fileId) row = await db.get('SELECT * FROM saved_items WHERE user_id = ? AND file_id = ?', [user.id, String(fileId)]);
    else throw err('Solicitud inválida', 'bad_request');
    if (!row) { if (id) throw err('Ese elemento no existe', 'not_found', 404); return { counts: await counts(user) }; }
    await db.run('DELETE FROM saved_items WHERE id = ?', [row.id]);
    await jobs.cancel(jobKey(row.id));
    rt.toUser(user.id, 'later:removed', { id: row.id, messageId: row.message_id || null, fileId: row.file_id || null });
    const c = await counts(user);
    rt.toUser(user.id, 'later:counts', c);
    return { counts: c };
  }

  async function clearCompleted(user) {
    const { rows } = await db.run("DELETE FROM saved_items WHERE user_id = ? AND state = 'completed' RETURNING id, message_id, file_id", [user.id]);
    for (const r of rows) rt.toUser(user.id, 'later:removed', { id: r.id, messageId: r.message_id || null, fileId: r.file_id || null });
    const c = await counts(user);
    rt.toUser(user.id, 'later:counts', c);
    return { deleted: rows.length, counts: c };
  }

  // En curso: overdue first (remind_at asc), then by state_changed_at desc. Archivados / Completados by their dates.
  async function list(user, { state = 'in_progress', offset = 0, limit = 30, includeUpcoming = true } = {}) {
    if (!STATES.includes(state)) throw err('Estado inválido', 'bad_request');
    const lim = Math.min(Math.max(Number(limit) || 30, 1), 100);
    const off = Math.max(Math.floor(Number(offset) || 0), 0);
    const now = Date.now();
    let order;
    if (state === 'in_progress') order = `CASE WHEN remind_at IS NOT NULL AND remind_at <= ? THEN 0 ELSE 1 END, CASE WHEN remind_at IS NOT NULL AND remind_at <= ? THEN remind_at END, state_changed_at DESC, id DESC`;
    else if (state === 'archived') order = 'archived_at DESC, id DESC';
    else order = 'completed_at DESC, id DESC';
    const filter = state === 'in_progress' && !includeUpcoming ? ' AND (remind_at IS NULL OR remind_at <= ?)' : '';
    const params = [user.id, state, ...(filter ? [now] : []), ...(state === 'in_progress' ? [now, now] : []), lim + 1, off];
    const rows = await db.all(`SELECT * FROM saved_items WHERE user_id = ? AND state = ?${filter} ORDER BY ${order} LIMIT ? OFFSET ?`, params);
    return { items: await itemViews(user, rows.slice(0, lim)), hasMore: rows.length > lim, counts: await counts(user) };
  }

  // Reminder job: fires once per (item, remind_at); stale jobs are no-ops.
  jobs.define(JOB, async ({ itemId, remindAt }) => {
    const now = Date.now();
    const r = await db.run(`UPDATE saved_items SET reminder_fired_at = ? WHERE id = ? AND remind_at = ? AND reminder_fired_at IS NULL AND state = 'in_progress'`,
      [now, itemId, remindAt]);
    if (!r.changes) return;
    const row = await db.get('SELECT * FROM saved_items WHERE id = ?', [itemId]);
    const user = row && await access.getUser(row.user_id);
    if (!user || !access.isActive(user)) return;
    const item = await itemView(user, row);
    rt.toUser(user.id, 'later:item', { item });
    rt.toUser(user.id, 'later:counts', await counts(user));
    if (!item.unavailable) {
      rt.toUser(user.id, 'later:reminder', { item });
      await bus.emit('later.reminder_due', { userId: user.id, itemId: row.id, messageId: row.message_id || null, fileId: row.file_id || null, channelId: item.channelId, item });
    }
  });

  // Reconcile after downtime: any pending reminder without a job gets one (dedupe key keeps it idempotent).
  // Awaited by register() (threads/index.js).
  async function reconcile() {
    try {
      const rows = await db.all("SELECT * FROM saved_items WHERE remind_at IS NOT NULL AND reminder_fired_at IS NULL AND state = 'in_progress'");
      for (const row of rows) {
        const j = await jobs.get(jobKey(row.id));
        if (!j || j.status === 'failed') await scheduleReminder(row);
      }
    } catch (e) { console.error('[later] reconcile', e.message); }
  }

  // Saved state per message for the viewer's "Guardado para más tarde" decoration.
  async function savedMap(user) {
    const out = {};
    for (const r of await db.all("SELECT id, message_id, remind_at FROM saved_items WHERE user_id = ? AND state = 'in_progress' AND message_id IS NOT NULL ORDER BY state_changed_at DESC LIMIT 5000", [user.id])) {
      out[r.message_id] = { id: r.id, remindAt: r.remind_at || null };
    }
    return out;
  }

  async function bootstrap(user, payload) {
    payload.later = { counts: await counts(user), saved: await savedMap(user) };
  }

  return { save, update, remove, clearCompleted, list, counts, bootstrap, savedMap, itemView, reconcile };
};
