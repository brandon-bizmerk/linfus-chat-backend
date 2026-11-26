// Sidebar & per-person conversation preferences (feature #03):
//   chView extras  starred, muted, sectionId, closed, bookmarks
//   bootstrap      payload.sidebar = {sections:[…custom], state:{collapsed:{starred,channels,dms,apps}, sort:{…}}}
//   events         'sidebar' (same shape) to all the person's devices whenever sections/state change
const db = require('../../db');

const SYSTEM = ['starred', 'channels', 'dms', 'apps'];
const SORTS = ['alpha', 'recent'];
const MAX_SECTIONS = 50;
const MAX_BOOKMARKS = 100;
let rtRef = null;
let viewsRef = null;
let accessRef = null;

const inList = (ids) => JSON.stringify([...ids]);

// ---------- prefs rows ----------
async function prefsFor(userId, channelIds) {
  const out = new Map();
  if (!channelIds.length) return out;
  for (const r of await db.all('SELECT * FROM channel_prefs WHERE user_id = ? AND channel_id IN (SELECT value FROM bz_each(?))', [userId, inList(channelIds)])) {
    out.set(r.channel_id, r);
  }
  return out;
}
async function setPrefs(userId, channelId, patch) {
  const cols = Object.keys(patch);
  if (!cols.length) return;
  const now = Date.now();
  await db.run(`INSERT INTO channel_prefs (user_id, channel_id, ${cols.join(', ')}, updated_at) VALUES (?, ?, ${cols.map(() => '?').join(', ')}, ?)
    ON CONFLICT (user_id, channel_id) DO UPDATE SET ${cols.map((c) => `${c} = excluded.${c}`).join(', ')}, updated_at = excluded.updated_at`,
  [userId, channelId, ...cols.map((c) => patch[c]), now]);
}
// Person left / was removed: drop their prefs for that conversation.
async function forget(userId, channelId) { await db.run('DELETE FROM channel_prefs WHERE user_id = ? AND channel_id = ?', [userId, channelId]); }
// Opened / joined again: a closed DM comes back to the sidebar.
async function reopen(userId, channelId) {
  const r = await db.run('UPDATE channel_prefs SET closed = 0, updated_at = ? WHERE user_id = ? AND channel_id = ? AND closed = 1', [Date.now(), userId, channelId]);
  if (r.changes) await pushChannel(userId, channelId);
}
async function pushChannel(userId, channelId) {
  const u = await accessRef.getUser(userId);
  const ch = await accessRef.getChannel(channelId);
  if (u && ch && rtRef) rtRef.toUser(userId, 'channel:updated', await viewsRef.chView(u, ch));
}

// ---------- sections & state ----------
function sectionView(s) {
  return { id: s.id, name: s.name, emoji: s.emoji || '', sortKey: s.sort_key, collapsed: !!s.collapsed, sort: s.sort };
}
async function rawState(userId) {
  const r = await db.get('SELECT data FROM sidebar_state WHERE user_id = ?', [userId]);
  try { return (r && JSON.parse(r.data)) || {}; } catch { return {}; }
}
async function stateOf(userId) {
  const data = await rawState(userId);
  const collapsed = {}; const sort = {};
  for (const k of SYSTEM) {
    collapsed[k] = !!(data.collapsed && data.collapsed[k]);
    sort[k] = SORTS.includes(data.sort && data.sort[k]) ? data.sort[k] : (k === 'dms' ? 'recent' : 'alpha');
  }
  return { collapsed, sort };
}
async function saveState(userId, state) {
  await db.run(`INSERT INTO sidebar_state (user_id, data, updated_at) VALUES (?, ?, ?)
    ON CONFLICT (user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`, [userId, JSON.stringify(state), Date.now()]);
}
async function sidebarOf(userId) {
  return {
    sections: (await db.all('SELECT * FROM sidebar_sections WHERE user_id = ? ORDER BY sort_key, created_at', [userId])).map(sectionView),
    state: await stateOf(userId),
  };
}
async function pushSidebar(userId) {
  const s = await sidebarOf(userId);
  if (rtRef) rtRef.toUser(userId, 'sidebar', s);
  return s;
}

// ---------- bookmarks ----------
function bookmarkView(b) {
  return { id: b.id, channelId: b.channel_id, title: b.title, url: b.url, emoji: b.emoji || '', createdBy: b.created_by, createdAt: b.created_at };
}
function cleanUrl(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 2048) return null;
  let u;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`); } catch { return null; }
  if (!['http:', 'https:', 'mailto:'].includes(u.protocol)) return null;
  if (u.protocol !== 'mailto:' && !u.hostname.includes('.') && u.hostname !== 'localhost') return null;
  return u.href;
}

function register(ctx, { visibleChannel, memberChannel, err }) {
  const { on, access, views, rt, bus, util, conversations } = ctx;
  rtRef = rt; viewsRef = views; accessRef = access;
  const clip = (v, n) => String(v ?? '').replace(/[\u0000\r\n]+/g, ' ').trim().slice(0, n);

  // Per-person fields on every conversation view + bookmarks (shared).
  views.extendChannel(async (user, list) => {
    if (!list.length) return;
    const prefs = await prefsFor(user.id, list.map((c) => c.id));
    const marks = new Map();
    for (const b of await db.all('SELECT * FROM channel_bookmarks WHERE channel_id IN (SELECT value FROM bz_each(?)) ORDER BY sort_key, created_at', [inList(list.map((c) => c.id))])) {
      (marks.get(b.channel_id) || marks.set(b.channel_id, []).get(b.channel_id)).push(bookmarkView(b));
    }
    for (const c of list) {
      const p = prefs.get(c.id);
      c.starred = !!(p && p.starred && c.isMember);
      c.muted = !!(p && p.muted && c.isMember);
      c.sectionId = (p && c.isMember && p.section_id) || null;
      c.closed = !!(p && p.closed);
      c.bookmarks = marks.get(c.id) || [];
    }
  });

  // Bootstrap: sidebar sections + state. (The "(tú)" self-DM row is drawn by the client and created on first open.)
  views.extendBootstrap(async (user, payload) => { payload.sidebar = await sidebarOf(user.id); });

  // New activity in a closed DM / group brings it back for everyone who had closed it.
  bus.on('message.created', async ({ channel }) => {
    if (!channel || (channel.type !== 'dm' && channel.type !== 'group')) return;
    const { rows } = await db.run('UPDATE channel_prefs SET closed = 0, updated_at = ? WHERE channel_id = ? AND closed = 1 RETURNING user_id', [Date.now(), channel.id]);
    for (const r of rows) await pushChannel(r.user_id, channel.id);
  });
  bus.on('member.left', async ({ channel, userId }) => { if (channel && userId) await forget(userId, channel.id); });

  // channel:prefs {channelId, starred?, muted?, sectionId? ('starred' | 'default' | sec_…)} -> {channel}
  on('channel:prefs', async (user, d) => {
    const ch = await memberChannel(user, d.channelId);
    const patch = {};
    if (d.muted !== undefined) patch.muted = d.muted ? 1 : 0;
    if (d.starred !== undefined) patch.starred = d.starred ? 1 : 0;
    if (d.sectionId !== undefined) {
      const sid = d.sectionId === null ? 'default' : String(d.sectionId);
      if (sid === 'starred') patch.starred = 1;
      else if (sid === 'default' || SYSTEM.includes(sid)) { patch.starred = 0; patch.section_id = null; }
      else {
        if (!(await db.get('SELECT 1 AS x FROM sidebar_sections WHERE id = ? AND user_id = ?', [sid, user.id]))) throw err('Esa sección no existe', 'not_found', 404);
        patch.starred = 0; patch.section_id = sid;
      }
    }
    await setPrefs(user.id, ch.id, patch);
    await pushChannel(user.id, ch.id);
    return { ok: true, channel: await views.chView(user, await access.getChannel(ch.id)) };
  }, { rateLimit: { max: 60, windowMs: 10e3 } });

  // dm:close {channelId} — hide a DM / group from your sidebar until something new arrives
  on('dm:close', async (user, { channelId }) => {
    const ch = await memberChannel(user, channelId);
    if (ch.type !== 'dm' && ch.type !== 'group') throw err('Solo puedes cerrar mensajes directos', 'kind_mismatch', 400);
    await setPrefs(user.id, ch.id, { closed: 1 });
    await pushChannel(user.id, ch.id);
    return { ok: true };
  }, { rateLimit: { max: 60, windowMs: 10e3 } });

  // ---------- sections ----------
  on('sidebar:get', (user) => sidebarOf(user.id));

  // section:create {name, emoji?, channelId?} -> {section, sidebar}
  on('section:create', async (user, d) => {
    const nm = clip(d.name, 80);
    if (!nm) throw err('Escribe un nombre para la sección', 'bad_name', 400);
    const ch = d.channelId ? await memberChannel(user, d.channelId) : null;
    const id = util.newId('sec');
    await db.tx(async () => {
      const n = await db.get('SELECT COUNT(*) AS n, MAX(sort_key) AS mx FROM sidebar_sections WHERE user_id = ?', [user.id]);
      if (n.n >= MAX_SECTIONS) throw err(`Puedes tener hasta ${MAX_SECTIONS} secciones`, 'too_many', 400);
      await db.run('INSERT INTO sidebar_sections (id, user_id, name, emoji, sort_key, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [id, user.id, nm, clip(d.emoji, 64), (n.mx ?? -1) + 1, Date.now()]);
      if (ch) await setPrefs(user.id, ch.id, { starred: 0, section_id: id });
    });
    if (ch) await pushChannel(user.id, ch.id);
    const sidebar = await pushSidebar(user.id);
    return { section: sidebar.sections.find((s) => s.id === id), sidebar };
  }, { rateLimit: { max: 20, windowMs: 60e3 } });

  // section:update {id, name?, emoji?, collapsed?, sort?} — id may be a system section (starred/channels/dms/apps)
  on('section:update', async (user, d) => {
    const id = String(d.id || '');
    const sort = SORTS.includes(d.sort) ? d.sort : undefined;
    if (SYSTEM.includes(id)) {
      if (d.name !== undefined || d.emoji !== undefined) throw err('Las secciones predeterminadas no se pueden renombrar', 'system_section', 400);
      await db.tx(async () => {
        const data = await rawState(user.id);
        data.collapsed = data.collapsed || {}; data.sort = data.sort || {};
        if (d.collapsed !== undefined) data.collapsed[id] = !!d.collapsed;
        if (sort) data.sort[id] = sort;
        await saveState(user.id, data);
      });
      return { sidebar: await pushSidebar(user.id) };
    }
    const s = await db.get('SELECT * FROM sidebar_sections WHERE id = ? AND user_id = ?', [id, user.id]);
    if (!s) throw err('Esa sección no existe', 'not_found', 404);
    const sets = []; const params = [];
    if (d.name !== undefined) {
      const nm = clip(d.name, 80);
      if (!nm) throw err('Escribe un nombre para la sección', 'bad_name', 400);
      sets.push('name = ?'); params.push(nm);
    }
    if (d.emoji !== undefined) { sets.push('emoji = ?'); params.push(clip(d.emoji, 64)); }
    if (d.collapsed !== undefined) { sets.push('collapsed = ?'); params.push(d.collapsed ? 1 : 0); }
    if (sort) { sets.push('sort = ?'); params.push(sort); }
    if (sets.length) await db.run(`UPDATE sidebar_sections SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
    return { sidebar: await pushSidebar(user.id) };
  }, { rateLimit: { max: 60, windowMs: 10e3 } });

  // section:delete {id} — its conversations go back to their default section
  on('section:delete', async (user, { id }) => {
    const s = await db.get('SELECT * FROM sidebar_sections WHERE id = ? AND user_id = ?', [String(id || ''), user.id]);
    if (!s) throw err('Esa sección no existe', 'not_found', 404);
    const moved = await db.tx(async () => {
      const r = await db.run('UPDATE channel_prefs SET section_id = NULL, updated_at = ? WHERE user_id = ? AND section_id = ? RETURNING channel_id', [Date.now(), user.id, s.id]);
      await db.run('DELETE FROM sidebar_sections WHERE id = ?', [s.id]);
      return r.rows.map((x) => x.channel_id);
    });
    for (const cid of moved) await pushChannel(user.id, cid);
    return { sidebar: await pushSidebar(user.id) };
  }, { rateLimit: { max: 20, windowMs: 60e3 } });

  // section:reorder {ids:[sec_…]} — custom sections in the given order
  on('section:reorder', async (user, { ids }) => {
    const list = (Array.isArray(ids) ? ids : []).map(String).slice(0, MAX_SECTIONS);
    await db.tx(async () => {
      for (const [i, id] of list.entries()) await db.run('UPDATE sidebar_sections SET sort_key = ? WHERE id = ? AND user_id = ?', [i, id, user.id]);
    });
    return { sidebar: await pushSidebar(user.id) };
  }, { rateLimit: { max: 30, windowMs: 10e3 } });

  // ---------- bookmarks ----------
  const writableChannel = async (user, channelId) => {
    const ch = await memberChannel(user, channelId);
    if (ch.archived) throw err('Este canal está archivado', 'archived', 409);
    return ch;
  };
  const bookmarkFor = async (user, id) => {
    const b = await db.get('SELECT * FROM channel_bookmarks WHERE id = ?', [String(id || '')]);
    if (!b) throw err('Ese marcador no existe', 'not_found', 404);
    return { b, ch: await writableChannel(user, b.channel_id) };
  };
  const changed = async (ch) => {
    const fresh = await access.getChannel(ch.id);
    if (fresh) await rt.emitChannel(fresh);
    await bus.emit('channel.updated', { channel: ch, changes: { bookmarks: true } });
  };

  // bookmark:add {channelId, url, title?, emoji?} -> {bookmark}
  on('bookmark:add', async (user, d) => {
    const ch = await writableChannel(user, d.channelId);
    const url = cleanUrl(d.url);
    if (!url) throw err('Escribe un enlace válido que empiece con http:// o https://', 'bad_url', 400);
    const title = clip(d.title, 100) || hostOf(url);
    const id = util.newId('bmk');
    await db.tx(async () => {
      const n = await db.get('SELECT COUNT(*) AS n, MAX(sort_key) AS mx FROM channel_bookmarks WHERE channel_id = ?', [ch.id]);
      if (n.n >= MAX_BOOKMARKS) throw err(`Una conversación puede tener hasta ${MAX_BOOKMARKS} marcadores`, 'too_many', 400);
      await db.run('INSERT INTO channel_bookmarks (id, channel_id, title, url, emoji, sort_key, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [id, ch.id, title, url, clip(d.emoji, 64), (n.mx ?? -1) + 1, user.id, Date.now()]);
    });
    await changed(ch);
    return { bookmark: bookmarkView(await db.get('SELECT * FROM channel_bookmarks WHERE id = ?', [id])) };
  }, { rateLimit: { max: 30, windowMs: 60e3 } });

  // bookmark:edit {id, url?, title?, emoji?}
  on('bookmark:edit', async (user, d) => {
    const { b, ch } = await bookmarkFor(user, d.id);
    const url = d.url !== undefined ? cleanUrl(d.url) : b.url;
    if (!url) throw err('Escribe un enlace válido que empiece con http:// o https://', 'bad_url', 400);
    const title = d.title !== undefined ? (clip(d.title, 100) || hostOf(url)) : b.title;
    const emoji = d.emoji !== undefined ? clip(d.emoji, 64) : b.emoji;
    await db.run('UPDATE channel_bookmarks SET url = ?, title = ?, emoji = ?, updated_at = ? WHERE id = ?', [url, title, emoji, Date.now(), b.id]);
    await changed(ch);
    return { bookmark: bookmarkView(await db.get('SELECT * FROM channel_bookmarks WHERE id = ?', [b.id])) };
  }, { rateLimit: { max: 30, windowMs: 60e3 } });

  // bookmark:remove {id}
  on('bookmark:remove', async (user, { id }) => {
    const { b, ch } = await bookmarkFor(user, id);
    await db.run('DELETE FROM channel_bookmarks WHERE id = ?', [b.id]);
    await changed(ch);
    return { ok: true };
  }, { rateLimit: { max: 30, windowMs: 60e3 } });

  // bookmark:reorder {channelId, ids}
  on('bookmark:reorder', async (user, { channelId, ids }) => {
    const ch = await writableChannel(user, channelId);
    const list = (Array.isArray(ids) ? ids : []).map(String).slice(0, MAX_BOOKMARKS);
    await db.tx(async () => {
      for (const [i, id] of list.entries()) await db.run('UPDATE channel_bookmarks SET sort_key = ? WHERE id = ? AND channel_id = ?', [i, id, ch.id]);
    });
    await changed(ch);
    return { ok: true };
  }, { rateLimit: { max: 30, windowMs: 10e3 } });

  void visibleChannel; void conversations;
}

function hostOf(url) {
  try { const u = new URL(url); return u.protocol === 'mailto:' ? u.pathname : u.hostname.replace(/^www\./, ''); } catch { return url.slice(0, 100); }
}

module.exports = { register, reopen, forget, sidebarOf, cleanUrl, SYSTEM };
