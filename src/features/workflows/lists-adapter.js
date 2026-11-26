// "Crear un elemento de lista" — bridge to the Lists feature (#10, src/features/canvases/lists.js).
// Prefers an official ctx.lists.addItem API when the Lists feature exposes one; otherwise it uses the pieces
// the Lists feature already exports on ctx.canvases.lists (perm + rooms) and writes rows with the same shape
// and validation rules as its 'list:item:add' handler. If neither is present the step is skipped gracefully.
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_ITEMS = 5000;
const TRUE_RE = /^(true|1|s[ií]|yes|x|✓|✔|hecho|listo|done)$/i;

function validDate(s) {
  const m = DATE_RE.exec(String(s || ''));
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

function makeListsAdapter(ctx) {
  const { db, access, util } = ctx;
  const { newId, parseJson } = util;

  // list_items / list_columns belong to the base schema (PostgreSQL baseline): no table probe needed.
  function internals() {
    const L = ctx.canvases && ctx.canvases.lists;
    if (!L || !L.perm || typeof L.perm.resolve !== 'function' || !L.rooms || typeof L.rooms.emit !== 'function') return null;
    return L;
  }

  const official = () => (ctx.lists && typeof ctx.lists.addItem === 'function' ? ctx.lists : null);
  const available = () => !!(official() || internals());

  const columnsOf = async (listId) => db.all('SELECT * FROM list_columns WHERE list_id = ? ORDER BY is_primary DESC, pos, id', [listId]);
  const loadList = async (id) => db.get('SELECT * FROM lists WHERE id = ? AND deleted = 0', [String(id || '')]);
  // perm.resolve may be sync or async depending on the Lists feature: always awaited.
  const canEdit = async (L, user, row) => {
    const r = user && row ? await L.perm.resolve(user, row) : null;
    return !!r && r.level === 'edit';
  };

  /** Lists `user` can add items to (for the builder picker). */
  async function editableLists(user) {
    const L = internals();
    if (!L || !user) return [];
    const rows = await db.all('SELECT * FROM lists WHERE deleted = 0 ORDER BY updated_at DESC LIMIT 500');
    const out = [];
    for (const row of rows) {
      if (out.length >= 200) break;
      if (!(await canEdit(L, user, row))) continue;
      out.push({
        id: row.id, title: row.title || 'Lista sin título', channelId: row.channel_id || null,
        columns: (await columnsOf(row.id)).map((c) => ({ id: c.id, name: c.name, type: c.type, primary: !!c.is_primary,
          choices: c.type === 'select' ? (parseJson(c.options, {}).choices || []).map((x) => x.label) : undefined })),
      });
    }
    return out;
  }

  function fail(msg) { const e = new Error(msg); e.expose = true; throw e; }

  async function cleanValue(col, plain, raw) {
    const text = String(plain == null ? '' : plain).trim();
    if (!text && col.type !== 'person') return null;
    const opts = parseJson(col.options, {});
    switch (col.type) {
      case 'text': return String(plain).replace(/\u0000/g, '').slice(0, 5000);
      case 'number': {
        const n = Number(text.replace(/[\s,$€]/g, ''));
        if (!Number.isFinite(n) || Math.abs(n) > 1e15) fail(`«${col.name}» debe ser un número (recibió «${text.slice(0, 40)}»)`);
        return Math.round(n * 1e6) / 1e6;
      }
      case 'date': if (!validDate(text)) fail(`«${col.name}» debe ser una fecha AAAA-MM-DD`); return text;
      case 'checkbox': return TRUE_RE.test(text) ? true : null;
      case 'select': {
        const c = (opts.choices || []).find((x) => x.id === text || String(x.label).toLowerCase() === text.toLowerCase());
        if (!c) fail(`«${text.slice(0, 60)}» no es una opción de «${col.name}»`);
        return c.id;
      }
      case 'link': {
        let u;
        try { u = new URL(text); } catch { fail(`«${col.name}» debe ser un enlace https://`); }
        if (!/^https?:$/.test(u.protocol)) fail(`«${col.name}» debe ser un enlace https://`);
        return { url: u.toString() };
      }
      case 'person': {
        const ids = [];
        for (const tok of String(raw || '').split(/[\s,;]+/).filter(Boolean)) {
          let id = null;
          if (/^usr_/.test(tok)) id = tok;
          else if (tok.includes('@')) {
            const byMail = await db.get('SELECT id FROM users WHERE lower(email) = lower(?) AND is_bot = 0', [tok]);
            id = byMail ? byMail.id : null;
          }
          if (id && (await access.getUser(id))) ids.push(id);
        }
        const uniq = [...new Set(ids)].slice(0, 20);
        if (!uniq.length) return null;
        return opts.multiple === false ? uniq.slice(0, 1) : uniq;
      }
      default: return null;
    }
  }

  /**
   * Add an item. values: {columnIdOrName: {plain, raw}}. `ownerId` is the person whose list permissions the
   * workflow uses (its creator). Returns {id}.
   */
  async function addItem({ listId, values, ownerId, botId, source }) {
    const api = official();
    if (api) {
      const flat = {};
      for (const [k, v] of Object.entries(values)) flat[k] = v.plain;
      return api.addItem({ listId, values: flat, userId: botId, actorId: ownerId, source });
    }
    const L = internals();
    if (!L) return null;
    const row = await loadList(listId);
    if (!row) fail('La lista ya no existe');
    const owner = await access.getUser(ownerId);
    if (!owner || !access.isActive(owner) || !(await canEdit(L, owner, row))) fail('Quien creó el flujo de trabajo ya no puede editar esa lista');
    const cols = await columnsOf(row.id);
    const data = {};
    for (const [key, v] of Object.entries(values)) {
      const col = cols.find((c) => c.id === key) || cols.find((c) => c.name.trim().toLowerCase() === key.trim().toLowerCase());
      if (!col) fail(`La columna «${key}» ya no existe en la lista`);
      const clean = await cleanValue(col, v.plain, v.raw);
      if (clean !== null && clean !== undefined) data[col.id] = clean;
    }
    if (JSON.stringify(data).length > 60000) fail('El elemento es demasiado grande');
    const id = newId('itm');
    const now = Date.now();
    // limit check + position + insert under the write lock (consistent with concurrent adds)
    const it = await db.tx(async () => {
      const n = Number((await db.get('SELECT COUNT(*) AS n FROM list_items WHERE list_id = ? AND deleted = 0', [row.id])).n);
      if (n >= MAX_ITEMS) fail(`La lista llegó al máximo de ${MAX_ITEMS} elementos`);
      const last = await db.get('SELECT MAX(pos) AS p FROM list_items WHERE list_id = ? AND deleted = 0', [row.id]);
      const pos = (last.p === null || last.p === undefined ? 0 : Number(last.p)) + 1024;
      await db.run('INSERT INTO list_items (id, list_id, pos, data, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [id, row.id, pos, JSON.stringify(data), botId, now, botId, now]);
      await db.run('UPDATE lists SET updated_at = ? WHERE id = ?', [now, row.id]);
      return db.get('SELECT id, list_id, pos, version, created_by, created_at, updated_by, updated_at FROM list_items WHERE id = ?', [id]);
    });
    const view = { id: it.id, listId: it.list_id, pos: it.pos, values: data, version: it.version, createdBy: it.created_by, createdAt: it.created_at,
      updatedBy: it.updated_by, updatedAt: it.updated_at, commentCount: 0 };
    try { L.rooms.emit(row.id, 'list:item', { listId: row.id, item: view, by: botId }); } catch (e) { console.error('[workflows] list emit', e.message); }
    return { id };
  }

  return { available, editableLists, addItem };
}

module.exports = { makeListsAdapter, validDate };
