// Lists: typed tables (texto, número, persona, fecha, estado/selección, casilla, enlace) shown as a table or a
// board, with per-field last-writer-wins updates over the room 'ls:<id>', item comments, per-person view settings
// (filters / sort / grouping) and due-date reminders delivered by the "Canvas y listas" bot through jobs.
const { makePerm } = require('./perm');
const { safeHref, USER_RE } = require('./content');
const { LIST_TEMPLATES, COLORS, listTemplates } = require('./templates');

const TYPES = new Set(['text', 'number', 'person', 'date', 'select', 'checkbox', 'link']);
const MAX_COLUMNS = 40;
const MAX_ITEMS = 5000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CHOICE_ID_RE = /^[a-z0-9_-]{1,40}$/i;
const DONE_CHECKBOX_RE = /complet|hecho|hecha|terminad|resuelt|listo|lista|done/i;
const REMIND_HOUR = 9;

// Epoch ms of a wall-clock time in an IANA time zone (falls back to the server's zone).
function zonedEpoch(y, m, d, h, tz) {
  if (tz) {
    try {
      const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const offset = (ts) => {
        const p = Object.fromEntries(fmt.formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
        return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ts;
      };
      const guess = Date.UTC(y, m - 1, d, h);
      let t = guess - offset(guess);
      const o2 = offset(t);
      if (guess - o2 !== t) t = guess - o2;
      return t;
    } catch { /* invalid zone */ }
  }
  return new Date(y, m - 1, d, h).getTime();
}
const validDate = (s) => {
  const m = DATE_RE.exec(String(s || ''));
  if (!m) return false;
  const dt = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return dt.getUTCFullYear() === +m[1] && dt.getUTCMonth() === +m[2] - 1 && dt.getUTCDate() === +m[3];
};

function registerLists(ctx, shared) {
  const { db, access, rt, bus, jobs, views, util, audit, mentions } = ctx;
  const { AppError, newId, isObj, clampStr, uniq, parseJson } = util;
  const err = (msg, code = 'bad_request', status = 400) => new AppError(msg, { status, code });
  const denied = (msg = 'No tienes permiso para editar esta lista') => err(msg, 'forbidden', 403);
  const perm = makePerm(ctx, { table: 'lists', shareTable: 'list_shares', fk: 'list_id' });
  const rooms = shared.makeRooms({ prefix: 'ls', perm, table: 'lists', event: 'list' });

  async function loadFor(user, id) {
    const row = await perm.load(id);
    const r = row && (await perm.resolve(user, row));
    if (!r) throw err('Esta lista no existe o no tienes acceso', 'not_found', 404);
    return { row, r };
  }
  const needEdit = (r) => { if (r.level !== 'edit') throw denied('Solo tienes permiso para ver esta lista'); };

  // ---------- views ----------
  const columnView = (c) => ({ id: c.id, name: c.name, type: c.type, options: parseJson(c.options, {}), pos: c.pos, width: c.width || null, primary: !!c.is_primary });
  const columnRows = (listId) => db.all('SELECT * FROM list_columns WHERE list_id = ? ORDER BY is_primary DESC, pos, id', [listId]);
  const columns = async (listId) => (await columnRows(listId)).map(columnView);
  const listItemView = (i, count = 0) => ({
    id: i.id, listId: i.list_id, pos: i.pos, values: parseJson(i.data, {}), version: i.version, createdBy: i.created_by,
    createdAt: i.created_at, updatedBy: i.updated_by || null, updatedAt: i.updated_at, commentCount: count,
  });
  const commentCount = async (itemId) => (await db.get('SELECT COUNT(*) AS n FROM list_comments WHERE item_id = ? AND deleted = 0', [itemId])).n;
  const getItem = (listId, itemId) => db.get('SELECT * FROM list_items WHERE id = ? AND list_id = ? AND deleted = 0', [String(itemId || ''), listId]);

  async function summary(user, row, r) {
    if (r === undefined) r = await perm.resolve(user, row);
    return {
      id: row.id, title: row.title || '', description: row.description || '', channelId: row.channel_id || null, ownerId: row.owner_id || null,
      permission: row.permission, guestAccess: row.guest_access, template: row.template || null, createdAt: row.created_at, updatedAt: row.updated_at,
      canEdit: !!r && r.level === 'edit', canManage: !!r && r.manage,
      itemCount: (await db.get('SELECT COUNT(*) AS n FROM list_items WHERE list_id = ? AND deleted = 0', [row.id])).n,
    };
  }
  const meta = (row) => ({ id: row.id, title: row.title || '', description: row.description || '', permission: row.permission, guestAccess: row.guest_access, updatedAt: row.updated_at });
  const touch = (listId) => db.run('UPDATE lists SET updated_at = ? WHERE id = ?', [Date.now(), listId]);

  // ---------- validation ----------
  function cleanOptions(type, o, prev = {}) {
    const src = isObj(o) ? o : {};
    const out = {};
    if (type === 'select') {
      const seen = new Set();
      out.choices = (Array.isArray(src.choices) ? src.choices : prev.choices || []).slice(0, 50).map((c, i) => {
        if (!isObj(c)) return null;
        const label = clampStr(String(c.label || '').replace(/\u0000/g, '').trim(), 60);
        if (!label) return null;
        let id = typeof c.id === 'string' && CHOICE_ID_RE.test(c.id) ? c.id : `opt${Date.now().toString(36)}${i}`;
        while (seen.has(id)) id = `${id}x`;
        seen.add(id);
        return { id, label, color: COLORS.includes(c.color) ? c.color : 'gray', ...(c.done ? { done: true } : {}) };
      }).filter(Boolean);
    }
    if (type === 'date') out.remind = src.remind !== undefined ? !!src.remind : !!prev.remind;
    if (type === 'number') { const f = src.format !== undefined ? src.format : prev.format; if (['currency', 'percent'].includes(f)) out.format = f; }
    if (type === 'person') out.multiple = src.multiple !== undefined ? !!src.multiple : prev.multiple !== undefined ? !!prev.multiple : true;
    return out;
  }

  async function cleanValue(user, col, v) {
    if (v === null || v === undefined || v === '') return null;
    const opts = parseJson(col.options, {});
    switch (col.type) {
      case 'text': { const s = String(v).replace(/\u0000/g, '').slice(0, 5000); return s.trim() ? s : null; }
      case 'number': {
        const n = typeof v === 'number' ? v : Number(String(v).replace(/[\s,$€]/g, ''));
        if (!Number.isFinite(n) || Math.abs(n) > 1e15) throw err(`«${col.name}» debe ser un número`, 'bad_value');
        return Math.round(n * 1e6) / 1e6;
      }
      case 'person': {
        const ids = uniq((Array.isArray(v) ? v : [v]).map(String)).filter((id) => USER_RE.test(id)).slice(0, 20);
        const ok = [];
        for (const id of ids) if ((await access.canSeeUser(user, id)) && (await access.getUser(id))) ok.push(id);
        if (ids.length !== ok.length) throw err('No puedes asignar a esas personas', 'bad_value');
        const out = opts.multiple === false ? ok.slice(0, 1) : ok;
        return out.length ? out : null;
      }
      case 'date': if (!validDate(v)) throw err(`«${col.name}» debe ser una fecha válida`, 'bad_value'); return String(v);
      case 'select': {
        const id = String(v);
        if (!(opts.choices || []).some((c) => c.id === id)) throw err(`Esa opción no existe en «${col.name}»`, 'bad_value');
        return id;
      }
      case 'checkbox': return v === true || v === 1 || v === 'true' ? true : null;
      case 'link': {
        const url = safeHref(isObj(v) ? v.url : v);
        if (!url) throw err('Escribe un enlace válido (https://…)', 'bad_value');
        const label = isObj(v) && v.label ? clampStr(String(v.label).replace(/\u0000/g, '').trim(), 200) : '';
        return label ? { url, label } : { url };
      }
      default: return null;
    }
  }

  // Merge a partial {columnId: value} into item data. Unknown columns are rejected.
  async function mergeValues(user, listId, data, values) {
    if (values === undefined) return data;
    if (!isObj(values)) throw err('Valores inválidos', 'bad_value');
    const cols = new Map((await columnRows(listId)).map((c) => [c.id, c]));
    const out = { ...data };
    for (const [k, v] of Object.entries(values).slice(0, MAX_COLUMNS)) {
      const col = cols.get(k);
      if (!col) throw err('Esa columna ya no existe', 'bad_column');
      const clean = await cleanValue(user, col, v);
      if (clean === null) delete out[k]; else out[k] = clean;
    }
    if (JSON.stringify(out).length > 60000) throw err('Este elemento es demasiado grande', 'too_large');
    return out;
  }

  // Position right after `after` (null = first, undefined = last) among live items. A renormalization sets
  // state.reordered (the caller broadcasts the new order once its transaction committed).
  async function posAfter(listId, after, selfId = '', state = {}) {
    if (after === undefined) {
      const last = await db.get('SELECT MAX(pos) AS p FROM list_items WHERE list_id = ? AND deleted = 0 AND id <> ?', [listId, selfId]);
      return (last.p === null ? 0 : last.p) + 1024;
    }
    if (after === null || after === '') {
      const first = await db.get('SELECT MIN(pos) AS p FROM list_items WHERE list_id = ? AND deleted = 0 AND id <> ?', [listId, selfId]);
      return first.p === null ? 1024 : first.p - 1024;
    }
    const a = await db.get('SELECT pos FROM list_items WHERE list_id = ? AND id = ? AND deleted = 0 AND id <> ?', [listId, String(after), selfId]);
    if (!a) return posAfter(listId, undefined, selfId, state);
    const next = await db.get('SELECT MIN(pos) AS p FROM list_items WHERE list_id = ? AND deleted = 0 AND id <> ? AND pos > ?', [listId, selfId, a.pos]);
    if (next.p === null) return a.pos + 1024;
    if (next.p - a.pos < 1e-6) {
      let i = 0;
      for (const r of await db.all('SELECT id FROM list_items WHERE list_id = ? AND deleted = 0 ORDER BY pos, id', [listId])) {
        i += 1;
        await db.run('UPDATE list_items SET pos = ? WHERE id = ?', [i * 1024, r.id]);
      }
      state.reordered = true;
      return posAfter(listId, after, selfId, state);
    }
    return (a.pos + next.p) / 2;
  }
  const emitOrder = async (listId) => rooms.emit(listId, 'list:order', { listId, order: await db.all('SELECT id, pos FROM list_items WHERE list_id = ? AND deleted = 0 ORDER BY pos, id', [listId]) });

  // ---------- reminders ----------
  const tzOfList = async (row) => { const o = row.owner_id && (await access.getUser(row.owner_id)); return (o && o.tz) || ''; };
  async function scheduleReminders(row, item) {
    const data = parseJson(item.data, {});
    for (const col of await columnRows(row.id)) {
      if (col.type !== 'date') continue;
      const key = `list-due:${item.id}:${col.id}`;
      const opts = parseJson(col.options, {});
      const v = data[col.id];
      if (item.deleted || !opts.remind || !validDate(v)) { await jobs.cancel(key); continue; }
      const [, y, m, d] = DATE_RE.exec(v);
      const when = zonedEpoch(+y, +m, +d, REMIND_HOUR, await tzOfList(row));
      if (when <= Date.now()) { await jobs.cancel(key); continue; }
      await jobs.schedule('lists.due', when, { itemId: item.id, columnId: col.id, date: v }, { dedupeKey: key });
    }
  }
  async function isDone(listId, data) {
    for (const col of await columnRows(listId)) {
      const v = data[col.id];
      if (col.type === 'select' && v && (parseJson(col.options, {}).choices || []).some((c) => c.id === v && c.done)) return true;
      if (col.type === 'checkbox' && v === true && DONE_CHECKBOX_RE.test(col.name)) return true;
    }
    return false;
  }
  async function primaryText(listId, data) {
    const p = (await columnRows(listId)).find((c) => c.is_primary);
    return p && typeof data[p.id] === 'string' ? data[p.id].slice(0, 200) : '';
  }
  jobs.define('lists.due', async ({ itemId, columnId, date }) => {
    const item = await db.get('SELECT * FROM list_items WHERE id = ? AND deleted = 0', [String(itemId || '')]);
    const row = item && (await perm.load(item.list_id));
    if (!item || !row) return;
    const data = parseJson(item.data, {});
    if (data[columnId] !== date || (await isDone(row.id, data))) return;
    const col = await db.get('SELECT * FROM list_columns WHERE list_id = ? AND id = ?', [row.id, columnId]);
    if (!col) return;
    let targets = uniq((await columnRows(row.id)).filter((c) => c.type === 'person').flatMap((c) => (Array.isArray(data[c.id]) ? data[c.id] : [])));
    if (!targets.length && item.created_by) targets = [item.created_by];
    const [, y, m, d] = DATE_RE.exec(date);
    const nice = `${d}/${m}/${y}`;
    const name = (await primaryText(row.id, data)) || 'Un elemento';
    for (const uid of targets) {
      const u = await access.getUser(uid);
      if (!u || !(await perm.canView(u, row))) continue;
      await shared.notify(uid, `⏰ *${name}* vence hoy (${col.name}: ${nice}) en la lista *${row.title || 'Sin título'}*.`,
        [{ type: 'list', listId: row.id, itemId: item.id, title: row.title || '', itemTitle: name }]);
    }
  });

  // ---------- creation ----------
  async function createList(user, { title, template, channelId = null, description = '' }) {
    const tpl = LIST_TEMPLATES[template] || LIST_TEMPLATES.blank;
    const key = LIST_TEMPLATES[template] ? template : 'blank';
    const id = newId('lst');
    const now = Date.now();
    const finalTitle = clampStr(String(title || '').replace(/\u0000/g, '').trim(), 150) || (key === 'blank' ? 'Lista sin título' : tpl.name);
    await db.tx(async () => {
      await db.run(`INSERT INTO lists (id, title, description, channel_id, owner_id, template, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, finalTitle, clampStr(String(description || '').replace(/\u0000/g, ''), 1000), channelId, user.id, key, now, now]);
      const colIds = {};
      let i = 0;
      for (const c of tpl.columns) {
        const cid = `col${i}${Math.random().toString(36).slice(2, 7)}`;
        i += 1;
        colIds[c.key] = cid;
        await db.run(`INSERT INTO list_columns (list_id, id, name, type, options, pos, width, is_primary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [id, cid, c.name, c.type, JSON.stringify(cleanOptions(c.type, c.options || {})), i * 1024, c.width || null, c.primary ? 1 : 0, now]);
      }
      let j = 0;
      for (const it of tpl.items) {
        j += 1;
        const data = {};
        for (const [k, v] of Object.entries(it)) if (colIds[k]) data[colIds[k]] = v;
        await db.run(`INSERT INTO list_items (id, list_id, pos, data, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [newId('itm'), id, j * 1024, JSON.stringify(data), user.id, now, user.id, now]);
      }
    });
    const row = await db.get('SELECT * FROM lists WHERE id = ?', [id]);
    if (channelId) await rt.emitChannel(channelId);
    await audit(user.id, 'list.create', { listId: id, channelId, template: key });
    await bus.emit('list.created', { list: row, user });
    return row;
  }

  // ---------- socket events ----------
  const on = (ev, fn, rl) => ctx.on(ev, fn, rl ? { rateLimit: rl } : {});

  on('list:templates', () => ({ templates: listTemplates() }));

  on('list:list', async (user, { channelId }) => {
    if (channelId && !(await access.canSeeChannel(user, String(channelId)))) throw err('No tienes acceso a esta conversación', 'forbidden', 403);
    const out = [];
    for (const row of await perm.candidates(user, { channelId: channelId ? String(channelId) : null })) {
      const r = await perm.resolve(user, row);
      if (r) out.push(await summary(user, row, r));
    }
    return { lists: out };
  });

  // list:create {title?, template?, channelId?, description?}
  on('list:create', async (user, d) => {
    let channelId = null;
    if (d.channelId) {
      const ch = await access.getChannel(String(d.channelId));
      if (!ch || !(await access.canSeeChannel(user, ch)) || !(await access.isMember(user, ch))) throw denied('Únete a la conversación para crear listas en ella');
      if (ch.archived) throw denied('Canal archivado');
      if (!(await perm.canWrite(user, ch))) throw denied('No puedes crear listas en esta conversación');
      channelId = ch.id;
    } else if (access.isGuest(user)) throw denied('Los invitados solo pueden crear listas dentro de sus canales');
    const row = await createList(user, { title: d.title, template: d.template ? String(d.template) : 'blank', channelId, description: d.description });
    return { list: await summary(user, row) };
  }, { max: 20, windowMs: 60e3 });

  // list:open {id} -> {list, columns, items, prefs}; joins the live room.
  on('list:open', async (user, { id }, ack, socket) => {
    const { row, r: first } = await loadFor(user, String(id || ''));
    rooms.join(socket, row.id, first); // join before reading so no change is missed in between
    try {
      const counts = new Map((await db.all('SELECT item_id, COUNT(*) AS n FROM list_comments WHERE list_id = ? AND deleted = 0 GROUP BY item_id', [row.id])).map((x) => [x.item_id, x.n]));
      const items = (await db.all('SELECT * FROM list_items WHERE list_id = ? AND deleted = 0 ORDER BY pos, id', [row.id])).map((i) => listItemView(i, counts.get(i.id) || 0));
      const prefs = await db.get('SELECT prefs FROM list_prefs WHERE list_id = ? AND user_id = ?', [row.id, user.id]);
      const cols = await columns(row.id);
      // re-check once joined: a revocation that landed while we were checking never leaves us inside the room
      const fresh = await perm.load(row.id);
      const r = fresh && (await perm.resolve(user, fresh));
      if (!r || !socket.connected) throw err('Esta lista no existe o no tienes acceso', 'not_found', 404);
      rooms.join(socket, row.id, r);
      return { list: await summary(user, fresh, r), columns: cols, items, prefs: parseJson(prefs && prefs.prefs, {}) };
    } catch (e) { rooms.leave(socket, row.id); throw e; }
  });
  on('list:close', (user, { id }, ack, socket) => { rooms.leave(socket, String(id || '')); return { ok: true }; });

  // list:update {id, title?, description?, permission?, guestAccess?}
  on('list:update', async (user, d) => {
    const { row, r } = await loadFor(user, String(d.id || ''));
    const sets = {};
    if (d.title !== undefined || d.description !== undefined) {
      needEdit(r);
      if (d.title !== undefined) sets.title = clampStr(String(d.title || '').replace(/[\r\n]+/g, ' ').replace(/\u0000/g, '').trim(), 150) || 'Lista sin título';
      if (d.description !== undefined) sets.description = clampStr(String(d.description || '').replace(/\u0000/g, '').trim(), 1000);
    }
    if (d.permission !== undefined || d.guestAccess !== undefined) {
      if (!r.manage) throw denied('Solo quien creó la lista o un administrador puede cambiar el acceso');
      if (d.permission !== undefined) sets.permission = d.permission === 'view' ? 'view' : 'edit';
      if (d.guestAccess !== undefined) sets.guest_access = d.guestAccess === 'view' ? 'view' : 'edit';
    }
    const cols = Object.keys(sets);
    if (cols.length) {
      await db.run(`UPDATE lists SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, [...cols.map((c) => sets[c]), Date.now(), row.id]);
      const fresh = await db.get('SELECT * FROM lists WHERE id = ?', [row.id]);
      rooms.emit(row.id, 'list:meta', meta(fresh));
      if (sets.permission || sets.guest_access) { await rooms.recheck(row.id); await audit(user.id, 'list.access', { listId: row.id, ...sets }); }
    }
    return { list: await summary(user, await db.get('SELECT * FROM lists WHERE id = ?', [row.id])) };
  });

  on('list:delete', async (user, { id }) => {
    const { row, r } = await loadFor(user, String(id || ''));
    if (!r.manage) throw denied('Solo quien creó la lista o un administrador puede eliminarla');
    await db.tx(async () => {
      const itemIds = (await db.all('SELECT id FROM list_items WHERE list_id = ?', [row.id])).map((x) => x.id);
      await db.run('UPDATE lists SET deleted = 1, updated_at = ? WHERE id = ?', [Date.now(), row.id]);
      await db.run('DELETE FROM list_shares WHERE list_id = ?', [row.id]);
      // reminder jobs are keyed 'list-due:<itemId>:<columnId>'
      await db.run("DELETE FROM jobs WHERE dedupe_key LIKE 'list-due:%' AND split_part(dedupe_key, ':', 2) IN (SELECT value FROM bz_each(?))", [JSON.stringify(itemIds)]);
    });
    await rooms.recheck(row.id);
    if (row.channel_id) await rt.emitChannel(row.channel_id);
    await audit(user.id, 'list.delete', { listId: row.id });
    return { ok: true };
  });

  // ---------- columns ----------
  const emitColumns = async (listId) => rooms.emit(listId, 'list:columns', { listId, columns: await columns(listId) });
  on('list:column:add', async (user, d) => {
    const { row, r } = await loadFor(user, String(d.id || ''));
    needEdit(r);
    const type = String(d.type || 'text');
    if (!TYPES.has(type)) throw err('Tipo de columna inválido', 'bad_type');
    const name = clampStr(String(d.name || '').replace(/\u0000/g, '').trim(), 60);
    if (!name) throw err('Ponle un nombre a la columna', 'bad_name');
    const cid = `col${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    await db.tx(async () => {
      if ((await db.get('SELECT COUNT(*) AS n FROM list_columns WHERE list_id = ?', [row.id])).n >= MAX_COLUMNS) throw err(`Una lista puede tener máximo ${MAX_COLUMNS} columnas`, 'too_many');
      const last = await db.get('SELECT MAX(pos) AS p FROM list_columns WHERE list_id = ?', [row.id]);
      await db.run('INSERT INTO list_columns (list_id, id, name, type, options, pos, width, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [row.id, cid, name, type, JSON.stringify(cleanOptions(type, d.options)), (last.p || 0) + 1024, null, Date.now()]);
    });
    await touch(row.id);
    await emitColumns(row.id);
    return { column: columnView(await db.get('SELECT * FROM list_columns WHERE list_id = ? AND id = ?', [row.id, cid])), columns: await columns(row.id) };
  }, { max: 30, windowMs: 10e3 });

  on('list:column:update', async (user, d) => {
    const { row, r } = await loadFor(user, String(d.id || ''));
    needEdit(r);
    const col = await db.get('SELECT * FROM list_columns WHERE list_id = ? AND id = ?', [row.id, String(d.columnId || '')]);
    if (!col) throw err('Esa columna ya no existe', 'not_found', 404);
    const sets = {};
    if (d.name !== undefined) { const n = clampStr(String(d.name || '').replace(/\u0000/g, '').trim(), 60); if (!n) throw err('Ponle un nombre a la columna', 'bad_name'); sets.name = n; }
    if (d.width !== undefined) sets.width = Math.max(80, Math.min(600, Math.round(Number(d.width) || 160)));
    let removedChoices = [];
    if (d.options !== undefined) {
      const prev = parseJson(col.options, {});
      const next = cleanOptions(col.type, d.options, prev);
      if (col.type === 'select') {
        const keep = new Set(next.choices.map((c) => c.id));
        removedChoices = (prev.choices || []).map((c) => c.id).filter((id) => !keep.has(id));
      }
      sets.options = JSON.stringify(next);
    }
    const cols = Object.keys(sets);
    if (!cols.length) return { column: columnView(col) };
    const changedItems = [];
    await db.tx(async () => {
      await db.run(`UPDATE list_columns SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE list_id = ? AND id = ?`, [...cols.map((c) => sets[c]), row.id, col.id]);
      if (removedChoices.length) { // values pointing at removed options are cleared
        for (const it of await db.all(`SELECT id, data FROM list_items WHERE list_id = ? AND deleted = 0 AND (data::jsonb ->> ?) IN (SELECT value FROM bz_each(?))`,
          [row.id, col.id, JSON.stringify(removedChoices)])) {
          const data = parseJson(it.data, {});
          delete data[col.id];
          await db.run('UPDATE list_items SET data = ?, version = version + 1, updated_at = ?, updated_by = ? WHERE id = ?', [JSON.stringify(data), Date.now(), user.id, it.id]);
          changedItems.push(it.id);
        }
      }
    });
    await touch(row.id);
    await emitColumns(row.id);
    for (const itemId of changedItems) {
      const it = await getItem(row.id, itemId);
      if (it) rooms.emit(row.id, 'list:item', { listId: row.id, item: listItemView(it, await commentCount(itemId)), by: user.id });
    }
    if (col.type === 'date' && d.options !== undefined) {
      for (const it of await db.all('SELECT * FROM list_items WHERE list_id = ? AND deleted = 0', [row.id])) await scheduleReminders(row, it);
    }
    return { column: columnView(await db.get('SELECT * FROM list_columns WHERE list_id = ? AND id = ?', [row.id, col.id])) };
  }, { max: 60, windowMs: 10e3 });

  on('list:column:delete', async (user, d) => {
    const { row, r } = await loadFor(user, String(d.id || ''));
    needEdit(r);
    const col = await db.get('SELECT * FROM list_columns WHERE list_id = ? AND id = ?', [row.id, String(d.columnId || '')]);
    if (!col) throw err('Esa columna ya no existe', 'not_found', 404);
    if (col.is_primary) throw err('La columna principal no se puede eliminar', 'primary');
    await db.tx(async () => {
      await db.run('DELETE FROM list_columns WHERE list_id = ? AND id = ?', [row.id, col.id]);
      await db.run('UPDATE list_items SET data = (data::jsonb - ?::text)::text WHERE list_id = ?', [col.id, row.id]);
      if (col.type === 'date') await db.run('DELETE FROM jobs WHERE dedupe_key LIKE ?', [`list-due:%:${col.id}`]);
    });
    await touch(row.id);
    await emitColumns(row.id);
    rooms.emit(row.id, 'list:reload', { listId: row.id });
    return { ok: true, columns: await columns(row.id) };
  });

  on('list:column:move', async (user, d) => {
    const { row, r } = await loadFor(user, String(d.id || ''));
    needEdit(r);
    const col = await db.get('SELECT * FROM list_columns WHERE list_id = ? AND id = ?', [row.id, String(d.columnId || '')]);
    if (!col || col.is_primary) throw err('Esa columna no se puede mover', 'bad_request');
    await db.tx(async () => {
      const order = (await columnRows(row.id)).filter((c) => !c.is_primary && c.id !== col.id).map((c) => c.id);
      const idx = d.after ? order.indexOf(String(d.after)) + 1 : 0;
      order.splice(Math.max(0, idx), 0, col.id);
      let i = 0;
      for (const cid of order) { i += 1; await db.run('UPDATE list_columns SET pos = ? WHERE list_id = ? AND id = ?', [i * 1024, row.id, cid]); }
    });
    await emitColumns(row.id);
    return { columns: await columns(row.id) };
  });

  // ---------- items ----------
  on('list:item:add', async (user, d) => {
    const { row, r } = await loadFor(user, String(d.id || ''));
    needEdit(r);
    const id = newId('itm');
    const now = Date.now();
    const state = {};
    await db.tx(async () => {
      if ((await db.get('SELECT COUNT(*) AS n FROM list_items WHERE list_id = ? AND deleted = 0', [row.id])).n >= MAX_ITEMS) throw err(`Una lista puede tener máximo ${MAX_ITEMS} elementos`, 'too_many');
      const data = await mergeValues(user, row.id, {}, d.values || {});
      const pos = await posAfter(row.id, d.after === undefined ? undefined : d.after, '', state);
      await db.run('INSERT INTO list_items (id, list_id, pos, data, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [id, row.id, pos, JSON.stringify(data), user.id, now, user.id, now]);
      await touch(row.id);
    });
    if (state.reordered) await emitOrder(row.id);
    const it = await getItem(row.id, id);
    await scheduleReminders(row, it);
    const view = listItemView(it);
    rooms.emit(row.id, 'list:item', { listId: row.id, item: view, by: user.id, clientId: clampStr(d.clientId, 64) });
    return { item: view };
  }, { max: 60, windowMs: 10e3 });

  // list:item:update {id, itemId, values:{columnId: value|null}} — field-level last-writer-wins.
  on('list:item:update', async (user, d) => {
    const { row, r } = await loadFor(user, String(d.id || ''));
    needEdit(r);
    // read-merge-write in one serialised transaction: concurrent edits of different fields never lose each other
    const itemId = await db.tx(async () => {
      const it = await getItem(row.id, d.itemId);
      if (!it) throw err('Ese elemento ya no existe', 'not_found', 404);
      const data = await mergeValues(user, row.id, parseJson(it.data, {}), d.values);
      await db.run('UPDATE list_items SET data = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE id = ?', [JSON.stringify(data), user.id, Date.now(), it.id]);
      await touch(row.id);
      return it.id;
    });
    const fresh = await getItem(row.id, itemId);
    if (!fresh) throw err('Ese elemento ya no existe', 'not_found', 404);
    await scheduleReminders(row, fresh);
    const view = listItemView(fresh, await commentCount(itemId));
    rooms.emit(row.id, 'list:item', { listId: row.id, item: view, by: user.id, clientId: clampStr(d.clientId, 64) });
    return { item: view };
  }, { max: 120, windowMs: 10e3 });

  // list:item:move {id, itemId, after: itemId|null, values?} — reorder (and e.g. change status when dragged on the board).
  on('list:item:move', async (user, d) => {
    const { row, r } = await loadFor(user, String(d.id || ''));
    needEdit(r);
    const state = {};
    const itemId = await db.tx(async () => {
      const it = await getItem(row.id, d.itemId);
      if (!it) throw err('Ese elemento ya no existe', 'not_found', 404);
      if (d.after && String(d.after) === it.id) throw err('Posición inválida', 'bad_request');
      const data = await mergeValues(user, row.id, parseJson(it.data, {}), d.values);
      const pos = await posAfter(row.id, d.after === undefined ? null : d.after, it.id, state);
      await db.run('UPDATE list_items SET pos = ?, data = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE id = ?', [pos, JSON.stringify(data), user.id, Date.now(), it.id]);
      await touch(row.id);
      return it.id;
    });
    if (state.reordered) await emitOrder(row.id);
    const fresh = await getItem(row.id, itemId);
    if (!fresh) throw err('Ese elemento ya no existe', 'not_found', 404);
    if (d.values) await scheduleReminders(row, fresh);
    const view = listItemView(fresh, await commentCount(itemId));
    rooms.emit(row.id, 'list:item', { listId: row.id, item: view, by: user.id, clientId: clampStr(d.clientId, 64) });
    return { item: view };
  }, { max: 120, windowMs: 10e3 });

  on('list:item:delete', async (user, d) => {
    const { row, r } = await loadFor(user, String(d.id || ''));
    needEdit(r);
    const ids = uniq((Array.isArray(d.itemIds) ? d.itemIds : [d.itemId]).map(String)).slice(0, 500);
    const removed = [];
    await db.tx(async () => {
      for (const itemId of ids) {
        const it = await getItem(row.id, itemId);
        if (!it) continue;
        await db.run('UPDATE list_items SET deleted = 1, updated_by = ?, updated_at = ? WHERE id = ?', [user.id, Date.now(), it.id]);
        await db.run('DELETE FROM jobs WHERE dedupe_key LIKE ?', [`list-due:${it.id}:%`]);
        removed.push(it.id);
      }
    });
    await touch(row.id);
    for (const itemId of removed) rooms.emit(row.id, 'list:item:removed', { listId: row.id, itemId, by: user.id });
    return { ok: true, removed };
  }, { max: 60, windowMs: 10e3 });

  // ---------- item comments ----------
  const commentView = (c) => ({ id: c.id, listId: c.list_id, itemId: c.item_id, userId: c.user_id, text: c.deleted ? '' : c.text, createdAt: c.created_at, editedAt: c.edited_at || null, deleted: !!c.deleted });
  on('list:comments', async (user, { id, itemId }) => {
    const { row } = await loadFor(user, String(id || ''));
    const it = await getItem(row.id, itemId);
    if (!it) throw err('Ese elemento ya no existe', 'not_found', 404);
    return { comments: (await db.all('SELECT * FROM list_comments WHERE item_id = ? AND deleted = 0 ORDER BY created_at, id LIMIT 1000', [it.id])).map(commentView) };
  });
  const noComments = (r) => { if (r.muted) throw denied('No puedes comentar en esta lista'); };
  on('list:comment:add', async (user, { id, itemId, text }) => {
    const { row, r } = await loadFor(user, String(id || ''));
    noComments(r);
    const it = await getItem(row.id, itemId);
    if (!it) throw err('Ese elemento ya no existe', 'not_found', 404);
    const body = String(text || '').replace(/\u0000/g, '').trim().slice(0, 4000);
    if (!body) throw err('Escribe un comentario', 'empty');
    const cid = newId('lsc');
    await db.run('INSERT INTO list_comments (id, list_id, item_id, user_id, text, created_at) VALUES (?, ?, ?, ?, ?, ?)', [cid, row.id, it.id, user.id, body, Date.now()]);
    const view = commentView(await db.get('SELECT * FROM list_comments WHERE id = ?', [cid]));
    rooms.emit(row.id, 'list:comment', { listId: row.id, itemId: it.id, comment: view, count: await commentCount(it.id) });
    const itemName = (await primaryText(row.id, parseJson(it.data, {}))) || 'un elemento';
    for (const uid of mentions.parse(body).users) { // await-ok: core mentions.parse is synchronous
      if (uid === user.id || !(await access.canSeeUser(user, uid))) continue; // never ping people the author may not see
      const target = await access.getUser(uid);
      if (!target || !(await perm.canView(target, row))) continue;
      await shared.notify(uid, `*${await shared.userNameFor(target, user.id)}* te mencionó en *${itemName}* (lista *${row.title}*):\n>${body.slice(0, 300).replace(/\n/g, '\n>')}`,
        [{ type: 'list', listId: row.id, itemId: it.id, title: row.title || '', itemTitle: itemName }]);
    }
    return { comment: view };
  }, { max: 30, windowMs: 10e3 });
  on('list:comment:delete', async (user, { commentId }) => {
    const c = await db.get('SELECT * FROM list_comments WHERE id = ? AND deleted = 0', [String(commentId || '')]);
    if (!c) throw err('Ese comentario ya no existe', 'not_found', 404);
    const { row, r } = await loadFor(user, c.list_id);
    if (c.user_id !== user.id && !r.manage) throw denied('Solo puedes eliminar tus propios comentarios');
    await db.run("UPDATE list_comments SET deleted = 1, text = '' WHERE id = ?", [c.id]);
    rooms.emit(row.id, 'list:comment', { listId: row.id, itemId: c.item_id, comment: commentView({ ...c, deleted: 1 }), count: await commentCount(c.item_id) });
    return { ok: true };
  });
  on('list:comment:edit', async (user, { commentId, text }) => {
    const c = await db.get('SELECT * FROM list_comments WHERE id = ? AND deleted = 0', [String(commentId || '')]);
    if (!c) throw err('Ese comentario ya no existe', 'not_found', 404);
    const { row, r } = await loadFor(user, c.list_id);
    if (c.user_id !== user.id) throw denied('Solo puedes editar tus propios comentarios');
    noComments(r);
    const body = String(text || '').replace(/\u0000/g, '').trim().slice(0, 4000);
    if (!body) throw err('Escribe un comentario', 'empty');
    await db.run('UPDATE list_comments SET text = ?, edited_at = ? WHERE id = ?', [body, Date.now(), c.id]);
    const view = commentView(await db.get('SELECT * FROM list_comments WHERE id = ?', [c.id]));
    rooms.emit(row.id, 'list:comment', { listId: row.id, itemId: c.item_id, comment: view, count: await commentCount(c.item_id) });
    return { comment: view };
  });

  // ---------- per-person view settings ----------
  on('list:prefs', async (user, { id, prefs }) => {
    const { row } = await loadFor(user, String(id || ''));
    if (!isObj(prefs)) throw err('Configuración inválida', 'bad_request');
    const s = JSON.stringify(prefs);
    if (s.length > 8000) throw err('Configuración demasiado grande', 'too_large');
    await db.run(`INSERT INTO list_prefs (list_id, user_id, prefs) VALUES (?, ?, ?) ON CONFLICT(list_id, user_id) DO UPDATE SET prefs = excluded.prefs`, [row.id, user.id, s]);
    return { ok: true };
  }, { max: 60, windowMs: 10e3 });

  // ---------- sharing ----------
  const card = (row) => ({ type: 'list', listId: row.id, title: row.title || '' });
  on('list:shares', async (user, { id }) => { const { row } = await loadFor(user, String(id || '')); return { shares: await perm.sharesFor(user, row) }; });
  on('list:share', async (user, d) => {
    const { row, r } = await loadFor(user, String(d.id || ''));
    needEdit(r);
    const level = d.level === 'view' ? 'view' : 'edit';
    const t = await shared.shareTargets(user, d);
    const now = Date.now();
    await db.tx(async () => {
      for (const ch of t.channels) {
        if (ch.id === row.channel_id) continue;
        await db.run(`INSERT INTO list_shares (list_id, target_type, target_id, level, created_by, created_at) VALUES (?, 'channel', ?, ?, ?, ?)
          ON CONFLICT(list_id, target_type, target_id) DO UPDATE SET level = excluded.level`, [row.id, ch.id, level, user.id, now]);
      }
      for (const u of t.users) {
        await db.run(`INSERT INTO list_shares (list_id, target_type, target_id, level, created_by, created_at) VALUES (?, 'user', ?, ?, ?, ?)
          ON CONFLICT(list_id, target_type, target_id) DO UPDATE SET level = excluded.level`, [row.id, u.id, level, user.id, now]);
      }
    });
    const text = clampStr(d.text, 4000);
    for (const ch of t.channels) await shared.postCard(user, ch.id, card(row), text);
    for (const u of t.users) await shared.dmCard(user, u.id, card(row), text);
    await rooms.recheck(row.id);
    await audit(user.id, 'list.share', { listId: row.id, channelIds: t.channels.map((c) => c.id), userIds: t.users.map((u) => u.id), level });
    return { ok: true, shares: await perm.sharesFor(user, row) };
  }, { max: 20, windowMs: 60e3 });
  on('list:unshare', async (user, { id, targetType, targetId }) => {
    const { row, r } = await loadFor(user, String(id || ''));
    if (!r.manage) throw denied('Solo quien creó la lista o un administrador puede quitar el acceso');
    await db.run('DELETE FROM list_shares WHERE list_id = ? AND target_type = ? AND target_id = ?', [row.id, String(targetType || ''), String(targetId || '')]);
    await rooms.recheck(row.id);
    return { ok: true, shares: await perm.sharesFor(user, row) };
  });

  // ---------- conversation views: Lists tab ----------
  views.extendChannel(async (user, list) => {
    if (!list.length) return;
    const ids = JSON.stringify(list.map((c) => c.id));
    const counts = new Map((await db.all(`SELECT channel_id AS id, COUNT(*) AS n FROM (
        SELECT channel_id FROM lists WHERE deleted = 0 AND channel_id IN (SELECT value FROM bz_each(?))
        UNION ALL SELECT s.target_id AS channel_id FROM list_shares s JOIN lists l ON l.id = s.list_id
          WHERE l.deleted = 0 AND s.target_type = 'channel' AND s.target_id IN (SELECT value FROM bz_each(?))) AS x GROUP BY channel_id`, [ids, ids]))
      .map((r) => [r.id, r.n]));
    for (const v of list) v.listCount = counts.get(v.id) || 0;
  });

  // ---------- access re-checks ----------
  const recheckChannel = async (channelId) => { for (const id of await rooms.idsForChannel(channelId, 'list_shares', 'list_id')) await rooms.recheck(id); };
  bus.on('member.left', async ({ channel }) => { if (channel) await recheckChannel(channel.id); });
  bus.on('channel.updated', async ({ channel }) => { if (channel) await recheckChannel(channel.id); });
  bus.on('user.updated', async ({ user }) => { if (user) for (const id of rooms.idsForUserSockets(user.id)) await rooms.recheck(id); });

  return { perm, rooms, summary, createList, zonedEpoch };
}

module.exports = { registerLists, zonedEpoch, validDate };
