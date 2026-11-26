// Canvases: channel / DM / group canvases (one per conversation, created on first open) and standalone canvases.
// Realtime collaboration over the room 'cv:<id>' with block-level operations and per-block last-writer-wins
// (every block carries a version counter), live presence, version history, block comments, sharing and export.
//
// PostgreSQL: everything that reads the database is async. Read-modify-write of versions (ops, restore, snapshots)
// runs inside db.tx, which serialises writers like the old single SQLite writer did — last writer still wins.
const fs = require('fs');
const crypto = require('crypto');
const { makePerm } = require('./perm');
const C = require('./content');
const filePolicy = require('../files/policy');
const { CANVAS_TEMPLATES, canvasTemplates } = require('./templates');

const MAX_BLOCKS = 5000;
const MAX_OPS = 200;
const SNAPSHOT_EVERY_MS = 10 * 60e3;
const SNAPSHOT_IDLE_MS = 90e3;
const MAX_VERSIONS = 200;
const blockId = () => `b${crypto.randomBytes(6).toString('hex')}`;
const parseRuns = (s) => { try { const v = JSON.parse(s || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };

function registerCanvases(ctx, shared) {
  const { app, db, access, rt, bus, jobs, storage, views, util, http, auth, audit, config, mentions } = ctx;
  const { AppError, newId, isObj, clampStr, uniq } = util;
  const err = (msg, code = 'bad_request', status = 400) => new AppError(msg, { status, code });
  const denied = (msg = 'No tienes permiso para editar este canvas') => err(msg, 'forbidden', 403);
  const perm = makePerm(ctx, { table: 'canvases', shareTable: 'canvas_shares', fk: 'canvas_id' });
  const rooms = shared.makeRooms({ prefix: 'cv', perm, table: 'canvases', event: 'canvas' });
  const isUniqueViolation = (e) => !!e && (e.code === '23505' || /unique|duplicate key/i.test(String(e.message)));

  // ---------- reading ----------
  async function loadFor(user, id) {
    const row = await perm.load(id);
    const r = row && (await perm.resolve(user, row));
    if (!r) throw err('Este canvas no existe o no tienes acceso', 'not_found', 404);
    return { row, r };
  }
  const liveRows = (canvasId) => db.all('SELECT * FROM canvas_blocks WHERE canvas_id = ? AND deleted = 0 ORDER BY pos, id', [canvasId]);
  const fileOf = async (canvasId, fileId) => (await db.get(`SELECT f.id, f.name, f.mime, f.size, f.width, f.height, f.disk, f.kind, f.user_id, f.channel_id, f.created_at
    FROM files f JOIN canvas_files cf ON cf.file_id = f.id
    WHERE f.id = ? AND cf.canvas_id = ? AND f.mime LIKE 'image/%'`, [String(fileId), canvasId])) || null;

  async function snippet(viewer, canvasId) {
    const rows = await db.all(`SELECT content FROM canvas_blocks WHERE canvas_id = ? AND deleted = 0 AND type NOT IN ('divider', 'image')
      ORDER BY pos, id LIMIT 6`, [canvasId]);
    for (const r of rows) {
      const runs = parseRuns(r.content);
      // mentions / channel links always render as text, so the first non-empty block is known before loading names
      if (!C.runsText(runs).trim()) continue;
      const names = await shared.namesFor(viewer, C.refsOf([runs]));
      const t = C.runsText(runs, names).trim();
      if (t) return t.slice(0, 160);
    }
    return '';
  }

  async function summary(user, row, r) {
    if (r === undefined) r = await perm.resolve(user, row);
    return {
      id: row.id,
      title: row.title || '',
      kind: row.kind,
      channelId: row.channel_id || null,
      ownerId: row.owner_id || null,
      permission: row.permission,
      guestAccess: row.guest_access,
      template: row.template || null,
      version: row.version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by || null,
      canEdit: !!r && r.level === 'edit',
      canManage: !!r && r.manage,
      snippet: await snippet(user, row.id),
    };
  }
  const meta = (row) => ({ id: row.id, title: row.title || '', permission: row.permission, guestAccess: row.guest_access, updatedAt: row.updated_at, updatedBy: row.updated_by || null });

  function commentView(c) {
    return {
      id: c.id, canvasId: c.canvas_id, blockId: c.block_id, parentId: c.parent_id || null, userId: c.user_id,
      text: c.deleted ? '' : c.text, createdAt: c.created_at, editedAt: c.edited_at || null, deleted: !!c.deleted,
      resolvedAt: c.resolved_at || null, resolvedBy: c.resolved_by || null,
    };
  }

  // ---------- creation ----------
  async function insertBlocks(canvasId, blocks, userId, now) {
    let i = 0;
    for (const b of blocks) {
      i += 1;
      await db.run(`INSERT INTO canvas_blocks (canvas_id, id, pos, type, content, checked, attrs, version, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      [canvasId, b.id || blockId(), i * 1024, b.type, typeof b.content === 'string' ? b.content : JSON.stringify(b.content || []),
        b.checked ? 1 : 0, b.attrs && Object.keys(b.attrs).length ? (typeof b.attrs === 'string' ? b.attrs : JSON.stringify(b.attrs)) : null, userId, now]);
    }
  }

  function templateBlocks(key) {
    const t = key && CANVAS_TEMPLATES[key];
    if (!t) return { title: '', blocks: [{ type: 'p', content: [] }] };
    const blocks = t.blocks();
    if (blocks[0] && blocks[0].type === 'h1') blocks.shift(); // the template name becomes the canvas title
    return { title: t.name, blocks };
  }

  const channelCanvas = (channelId) => db.get("SELECT * FROM canvases WHERE kind = 'channel' AND channel_id = ? AND deleted = 0", [channelId]);

  async function createCanvas(user, { title = '', kind = 'standalone', channelId = null, template = null }) {
    const tpl = templateBlocks(template);
    const id = newId('cvs');
    const now = Date.now();
    const finalTitle = clampStr(String(title || '').trim(), 150) || (kind === 'standalone' ? tpl.title : '');
    let existing = null;
    try {
      existing = await db.tx(async () => {
        // one canvas per conversation: re-checked inside the serialised transaction
        if (kind === 'channel') { const again = await channelCanvas(channelId); if (again) return again; }
        await db.run(`INSERT INTO canvases (id, title, kind, channel_id, owner_id, template, version, created_at, updated_at, updated_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, finalTitle, kind, channelId, user.id, CANVAS_TEMPLATES[template] ? template : null, tpl.blocks.length, now, now, user.id]);
        await insertBlocks(id, tpl.blocks, user.id, now);
        await snapshot(id, 'created', user.id);
        return null;
      });
    } catch (e) {
      if (kind === 'channel' && isUniqueViolation(e)) { // created concurrently by someone else
        const again = await channelCanvas(channelId);
        if (again) return again;
      }
      throw e;
    }
    if (existing) return existing;
    const row = await db.get('SELECT * FROM canvases WHERE id = ?', [id]);
    if (channelId) await rt.emitChannel(channelId); // the channel header now shows the Canvas tab
    await bus.emit('canvas.created', { canvas: row, user });
    await audit(user.id, 'canvas.create', { canvasId: id, kind, channelId });
    return row;
  }

  // ---------- history ----------
  async function snapshot(canvasId, reason, byUserId = null) {
    return db.tx(async () => {
      const cv = await db.get('SELECT * FROM canvases WHERE id = ?', [canvasId]);
      if (!cv) return null;
      if (reason === 'auto' && cv.version <= cv.snapshot_version) return null;
      const blocks = (await liveRows(canvasId)).map((b) => { const v = C.blockView(b); return { id: v.id, type: v.type, content: v.content, checked: v.checked, attrs: v.attrs }; });
      const editors = (await db.all('SELECT DISTINCT updated_by AS id FROM canvas_blocks WHERE canvas_id = ? AND updated_at >= ? AND updated_by IS NOT NULL ORDER BY updated_by',
        [canvasId, cv.snapshot_at])).map((r) => r.id);
      const now = Date.now();
      const id = newId('cvv');
      await db.run(`INSERT INTO canvas_versions (id, canvas_id, version, title, blocks, reason, created_by, editors, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id, canvasId, cv.version, cv.title, JSON.stringify(blocks), reason, byUserId || cv.updated_by, JSON.stringify(editors.slice(0, 50)), now]);
      await db.run('UPDATE canvases SET snapshot_version = ?, snapshot_at = ? WHERE id = ?', [cv.version, now, canvasId]);
      await db.run(`DELETE FROM canvas_versions WHERE canvas_id = ? AND id NOT IN (
        SELECT id FROM canvas_versions WHERE canvas_id = ? ORDER BY created_at DESC, version DESC, id DESC LIMIT ${MAX_VERSIONS})`, [canvasId, canvasId]);
      return id;
    });
  }
  jobs.define('canvases.snapshot', async ({ canvasId }) => { if (canvasId) await snapshot(canvasId, 'auto'); });
  async function afterEdit(canvasId) {
    const cv = await db.get('SELECT snapshot_at FROM canvases WHERE id = ?', [canvasId]);
    if (cv && Date.now() - cv.snapshot_at > SNAPSHOT_EVERY_MS) await snapshot(canvasId, 'auto');
    await jobs.schedule('canvases.snapshot', Date.now() + SNAPSHOT_IDLE_MS, { canvasId }, { dedupeKey: `canvas-snap:${canvasId}` });
  }

  // ---------- operations ----------
  async function renormalize(canvasId) {
    const rows = await db.all('SELECT id FROM canvas_blocks WHERE canvas_id = ? ORDER BY pos, id', [canvasId]);
    let i = 0;
    for (const r of rows) { i += 1; await db.run('UPDATE canvas_blocks SET pos = ? WHERE canvas_id = ? AND id = ?', [i * 1024, canvasId, r.id]); }
  }
  // Position right after `after` (null/'' = at the top). Returns {pos, renormalized}.
  async function posAfter(canvasId, after, selfId, retried = false) {
    if (after === null || after === undefined || after === '') {
      const first = await db.get('SELECT MIN(pos) AS p FROM canvas_blocks WHERE canvas_id = ? AND id <> ?', [canvasId, selfId]);
      return { pos: first.p === null ? 1024 : first.p - 1024, renormalized: false };
    }
    const a = await db.get('SELECT pos FROM canvas_blocks WHERE canvas_id = ? AND id = ? AND id <> ?', [canvasId, String(after), selfId]);
    if (!a) {
      const last = await db.get('SELECT MAX(pos) AS p FROM canvas_blocks WHERE canvas_id = ? AND id <> ?', [canvasId, selfId]);
      return { pos: (last.p === null ? 0 : last.p) + 1024, renormalized: false };
    }
    const next = await db.get('SELECT MIN(pos) AS p FROM canvas_blocks WHERE canvas_id = ? AND id <> ? AND pos > ?', [canvasId, selfId, a.pos]);
    if (next.p === null) return { pos: a.pos + 1024, renormalized: false };
    const mid = (a.pos + next.p) / 2;
    if (next.p - a.pos < 1e-6 || mid <= a.pos || mid >= next.p) {
      if (retried) return { pos: a.pos + (next.p - a.pos) / 2, renormalized: true };
      await renormalize(canvasId);
      return { ...(await posAfter(canvasId, after, selfId, true)), renormalized: true };
    }
    return { pos: mid, renormalized: false };
  }

  async function applyOps(user, row, ops) {
    const changes = [];
    const rejected = [];
    let reordered = false;
    const now = Date.now();
    const opts = {
      mentionOk: (id) => access.canSeeUser(user, id),
      channelOk: (id) => access.canSeeChannel(user, id),
      fileOk: (id) => fileOf(row.id, id),
    };
    const get = (id) => db.get('SELECT * FROM canvas_blocks WHERE canvas_id = ? AND id = ?', [row.id, id]);
    // the whole batch is one serialised transaction: versions are read and bumped atomically (last writer wins)
    const version = await db.tx(async () => {
      const cvNow = await db.get('SELECT version, deleted FROM canvases WHERE id = ?', [row.id]);
      if (!cvNow || cvNow.deleted) throw err('Este canvas no existe o no tienes acceso', 'not_found', 404);
      let v = cvNow.version;
      let liveCount = (await db.get('SELECT COUNT(*) AS n FROM canvas_blocks WHERE canvas_id = ? AND deleted = 0', [row.id])).n;
      for (const raw of ops) {
        if (!isObj(raw)) continue;
        const op = String(raw.op || '');
        const id = String(raw.id || '');
        if (!C.BLOCK_ID_RE.test(id)) { rejected.push({ id, reason: 'bad_id' }); continue; }
        const cur = await get(id);
        try {
          if (op === 'insert' && !cur) {
            if (liveCount >= MAX_BLOCKS) throw err('Este canvas llegó al máximo de bloques', 'too_large');
            const f = await C.cleanBlock(raw, opts);
            const p = await posAfter(row.id, raw.after, id);
            reordered = reordered || p.renormalized;
            await db.run(`INSERT INTO canvas_blocks (canvas_id, id, pos, type, content, checked, attrs, version, updated_by, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`, [row.id, id, p.pos, f.type, f.content, f.checked, f.attrs, user.id, now]);
            liveCount++;
          } else if (op === 'insert' || op === 'update') {
            if (!cur || cur.deleted) { rejected.push({ id, reason: cur ? 'deleted' : 'missing' }); continue; }
            const f = await C.cleanBlock(raw, { ...opts, partial: op === 'update', prev: cur });
            const cols = Object.keys(f);
            if (!cols.length) continue;
            await db.run(`UPDATE canvas_blocks SET ${cols.map((c) => `${c} = ?`).join(', ')}, version = version + 1, updated_by = ?, updated_at = ?
              WHERE canvas_id = ? AND id = ?`, [...cols.map((c) => f[c]), user.id, now, row.id, id]);
          } else if (op === 'move') {
            if (!cur || cur.deleted) { rejected.push({ id, reason: cur ? 'deleted' : 'missing' }); continue; }
            if (String(raw.after || '') === id) { rejected.push({ id, reason: 'bad_after' }); continue; }
            const p = await posAfter(row.id, raw.after, id);
            reordered = reordered || p.renormalized;
            await db.run('UPDATE canvas_blocks SET pos = ?, version = version + 1, updated_by = ?, updated_at = ? WHERE canvas_id = ? AND id = ?',
              [p.pos, user.id, now, row.id, id]);
          } else if (op === 'delete') {
            if (!cur || cur.deleted) continue;
            if (liveCount <= 1) { // a canvas always keeps one (empty) paragraph
              await db.run(`UPDATE canvas_blocks SET type = 'p', content = '[]', checked = 0, attrs = NULL, version = version + 1, updated_by = ?, updated_at = ?
                WHERE canvas_id = ? AND id = ?`, [user.id, now, row.id, id]);
            } else {
              await db.run('UPDATE canvas_blocks SET deleted = 1, version = version + 1, updated_by = ?, updated_at = ? WHERE canvas_id = ? AND id = ?',
                [user.id, now, row.id, id]);
              liveCount--;
            }
          } else {
            rejected.push({ id, reason: 'bad_op' });
            continue;
          }
          v++;
          const after = await get(id);
          changes.push(after.deleted ? { op: 'delete', id, version: after.version } : { op: 'upsert', block: C.blockView(after) });
        } catch (e) {
          if (!e.expose) throw e;
          rejected.push({ id, reason: e.code || 'invalid', error: e.message });
        }
      }
      if (changes.length) await db.run('UPDATE canvases SET version = ?, updated_at = ?, updated_by = ? WHERE id = ?', [v, now, user.id, row.id]);
      return v;
    });
    const order = reordered ? await db.all('SELECT id, pos FROM canvas_blocks WHERE canvas_id = ? AND deleted = 0 ORDER BY pos, id', [row.id]) : null;
    if (reordered) { // positions of blocks in this batch changed with the renormalization
      const pos = new Map(order.map((o) => [o.id, o.pos]));
      for (const c of changes) if (c.block && pos.has(c.block.id)) c.block.pos = pos.get(c.block.id);
    }
    return { version, changes, rejected, order };
  }

  // ---------- presence ----------
  const presence = new Map(); // canvasId -> Map(socketId -> {tag, userId, blockId, at})
  const viewersOf = (id) => [...(presence.get(id) || new Map()).values()].map((p) => ({ tag: p.tag, userId: p.userId, blockId: p.blockId || null }));
  function dropPresence(id, socket) {
    const m = presence.get(id);
    if (!m || !m.has(socket.id)) return;
    const p = m.get(socket.id);
    m.delete(socket.id);
    if (!m.size) presence.delete(id);
    rooms.emit(id, 'canvas:presence', { id, tag: p.tag, userId: p.userId, left: true });
  }
  rooms.onLeave.push(dropPresence);
  function hookDisconnect(socket) {
    if (socket.data.cvHooked) return;
    socket.data.cvHooked = true;
    socket.on('disconnect', () => { for (const [id, m] of presence) if (m.has(socket.id)) dropPresence(id, socket); });
  }

  // ---------- socket events ----------
  const on = (ev, fn, rl) => ctx.on(ev, fn, rl ? { rateLimit: rl } : {});

  on('canvas:templates', () => ({ templates: canvasTemplates() }));

  // canvas:list {channelId?} -> {canvases: [summary]} — what the Canvases view shows.
  on('canvas:list', async (user, { channelId }) => {
    if (channelId && !(await access.canSeeChannel(user, String(channelId)))) throw err('No tienes acceso a esta conversación', 'forbidden', 403);
    const out = [];
    for (const row of await perm.candidates(user, { channelId: channelId ? String(channelId) : null })) {
      const r = await perm.resolve(user, row);
      if (r) out.push(await summary(user, row, r));
    }
    return { canvases: out };
  });

  // canvas:create {title?, template?, channelId?} — standalone canvas (optionally shared right away to a conversation).
  on('canvas:create', async (user, d) => {
    if (access.isGuest(user)) throw denied('Los invitados solo pueden usar los canvas de sus canales');
    const row = await createCanvas(user, { title: d.title, template: d.template ? String(d.template) : null });
    return { canvas: await summary(user, row) };
  }, { max: 20, windowMs: 60e3 });

  // canvas:channel {channelId, create?} -> {canvas|null}: the conversation's canvas, created on first open by a member.
  on('canvas:channel', async (user, { channelId, create, template }) => {
    const ch = await access.getChannel(String(channelId || ''));
    if (!ch || !(await access.canSeeChannel(user, ch))) throw err('No tienes acceso a esta conversación', 'forbidden', 403);
    let row = await channelCanvas(ch.id);
    if (!row && create) {
      if (!(await access.isMember(user, ch))) throw denied('Únete al canal para crear su canvas');
      if (ch.archived) throw denied('Canal archivado');
      if (!(await perm.canWrite(user, ch))) throw denied('No puedes crear el canvas de esta conversación');
      row = await createCanvas(user, { kind: 'channel', channelId: ch.id, template: template ? String(template) : null });
    }
    const r = row && (await perm.resolve(user, row));
    return { canvas: r ? await summary(user, row, r) : null };
  }, { max: 30, windowMs: 10e3 });

  // canvas:open {id} -> {canvas, blocks, comments, viewers, tag}; joins the live room.
  on('canvas:open', async (user, { id }, ack, socket) => {
    const { row, r: first } = await loadFor(user, String(id || ''));
    // join the room before reading the blocks (no op is missed between the read and the join) ...
    rooms.join(socket, row.id, first);
    hookDisconnect(socket);
    let m = presence.get(row.id);
    if (!m) { m = new Map(); presence.set(row.id, m); }
    const prev = m.get(socket.id);
    const tag = prev ? prev.tag : crypto.randomBytes(4).toString('hex');
    m.set(socket.id, { tag, userId: user.id, blockId: null, at: Date.now() });
    if (!prev) rooms.emit(row.id, 'canvas:presence', { id: row.id, tag, userId: user.id, blockId: null }, { except: socket.id });
    const out = async () => {
      const comments = [];
      for (const c of await db.all('SELECT * FROM canvas_comments WHERE canvas_id = ? ORDER BY created_at, id LIMIT 3000', [row.id])) {
        if (c.deleted && !(await db.get('SELECT 1 AS x FROM canvas_comments WHERE parent_id = ? AND deleted = 0', [c.id]))) continue;
        comments.push(commentView(c));
      }
      const blocks = (await liveRows(row.id)).map(C.blockView);
      // ... and re-check access once joined: a revocation that landed while we were checking never leaves us inside
      const fresh = await perm.load(row.id);
      const r = fresh && (await perm.resolve(user, fresh));
      if (!r || !socket.connected) throw err('Este canvas no existe o no tienes acceso', 'not_found', 404);
      rooms.join(socket, row.id, r);
      return { canvas: await summary(user, fresh, r), blocks, comments, viewers: viewersOf(row.id), tag };
    };
    try { return await out(); } catch (e) { dropPresence(row.id, socket); rooms.leave(socket, row.id); throw e; }
  });

  on('canvas:close', (user, { id }, ack, socket) => {
    const cid = String(id || '');
    dropPresence(cid, socket);
    rooms.leave(socket, cid);
    return { ok: true };
  });

  // canvas:ops {id, ops:[{op:'insert'|'update'|'move'|'delete', id, after?, type?, content?, checked?, attrs?}], clientId}
  on('canvas:ops', async (user, { id, ops, clientId }, ack, socket) => {
    const { row, r } = await loadFor(user, String(id || ''));
    if (r.level !== 'edit') throw denied('Solo tienes permiso para ver este canvas');
    if (!Array.isArray(ops) || !ops.length) throw err('No hay cambios para guardar', 'empty');
    if (ops.length > MAX_OPS) throw err('Demasiados cambios a la vez', 'too_large');
    const res = await applyOps(user, row, ops);
    if (res.changes.length) {
      rooms.emit(row.id, 'canvas:ops', { id: row.id, version: res.version, by: user.id, clientId: clampStr(clientId, 64), changes: res.changes, order: res.order }, { except: socket.id });
      await afterEdit(row.id);
    }
    return { version: res.version, changes: res.changes, rejected: res.rejected, order: res.order };
  }, { max: 150, windowMs: 10e3 });

  // canvas:presence {id, blockId} — where my cursor is (relayed to the room, throttled by the client).
  on('canvas:presence', (user, { id, blockId }, ack, socket) => {
    const cid = String(id || '');
    const m = presence.get(cid);
    const p = m && m.get(socket.id);
    if (!p) return { ok: false };
    p.blockId = typeof blockId === 'string' && C.BLOCK_ID_RE.test(blockId) ? blockId : null;
    p.at = Date.now();
    rooms.emit(cid, 'canvas:presence', { id: cid, tag: p.tag, userId: user.id, blockId: p.blockId }, { except: socket.id });
    return { ok: true };
  }, { max: 60, windowMs: 10e3 });

  // canvas:update {id, title?, permission?, guestAccess?}
  on('canvas:update', async (user, d) => {
    const { row, r } = await loadFor(user, String(d.id || ''));
    const sets = {};
    if (d.title !== undefined) {
      if (r.level !== 'edit') throw denied();
      sets.title = clampStr(String(d.title || '').replace(/[\r\n]+/g, ' ').replace(/\u0000/g, '').trim(), 150);
    }
    if (d.permission !== undefined || d.guestAccess !== undefined) {
      if (!r.manage) throw denied('Solo quien creó el canvas o un administrador puede cambiar el acceso');
      if (d.permission !== undefined) sets.permission = d.permission === 'view' ? 'view' : 'edit';
      if (d.guestAccess !== undefined) sets.guest_access = d.guestAccess === 'view' ? 'view' : 'edit';
    }
    const cols = Object.keys(sets);
    if (!cols.length) return { canvas: await summary(user, row, r) };
    const now = Date.now();
    await db.run(`UPDATE canvases SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ?, updated_by = ?, version = version + 1 WHERE id = ?`,
      [...cols.map((c) => sets[c]), now, user.id, row.id]);
    const fresh = await db.get('SELECT * FROM canvases WHERE id = ?', [row.id]);
    rooms.emit(row.id, 'canvas:meta', meta(fresh));
    if (sets.permission || sets.guest_access) { await rooms.recheck(row.id); await audit(user.id, 'canvas.access', { canvasId: row.id, ...sets }); }
    if (sets.title !== undefined) await afterEdit(row.id);
    return { canvas: await summary(user, fresh) };
  }, { max: 60, windowMs: 10e3 });

  // canvas:delete {id}
  on('canvas:delete', async (user, { id }) => {
    const { row, r } = await loadFor(user, String(id || ''));
    if (!r.manage) throw denied('Solo quien creó el canvas o un administrador puede eliminarlo');
    const files = await db.tx(async () => {
      const list = await db.all('SELECT f.id, f.disk FROM files f JOIN canvas_files cf ON cf.file_id = f.id WHERE cf.canvas_id = ?', [row.id]);
      await db.run('UPDATE canvases SET deleted = 1, updated_at = ?, updated_by = ? WHERE id = ?', [Date.now(), user.id, row.id]);
      await db.run('DELETE FROM canvas_blocks WHERE canvas_id = ?', [row.id]);
      await db.run('DELETE FROM canvas_versions WHERE canvas_id = ?', [row.id]);
      await db.run('DELETE FROM canvas_comments WHERE canvas_id = ?', [row.id]);
      await db.run('DELETE FROM canvas_shares WHERE canvas_id = ?', [row.id]);
      for (const f of list) await db.run('DELETE FROM files WHERE id = ?', [f.id]);
      await db.run('DELETE FROM canvas_files WHERE canvas_id = ?', [row.id]);
      return list;
    });
    files.forEach((f) => storage.remove(f.disk));
    await jobs.cancel(`canvas-snap:${row.id}`);
    presence.delete(row.id);
    await rooms.recheck(row.id);
    if (row.channel_id) await rt.emitChannel(row.channel_id);
    await audit(user.id, 'canvas.delete', { canvasId: row.id });
    await bus.emit('canvas.deleted', { canvas: row, user });
    return { ok: true };
  });

  // ---------- sharing ----------
  const card = (row) => ({ type: 'canvas', canvasId: row.id, title: row.title || '' });
  on('canvas:shares', async (user, { id }) => {
    const { row } = await loadFor(user, String(id || ''));
    return { shares: await perm.sharesFor(user, row) };
  });

  // canvas:share {id, channelIds?, userIds?, level:'edit'|'view', text?} — grants access and posts a card.
  on('canvas:share', async (user, d) => {
    const { row, r } = await loadFor(user, String(d.id || ''));
    if (r.level !== 'edit') throw denied('Necesitas permiso de edición para compartir este canvas');
    const level = d.level === 'view' ? 'view' : 'edit';
    const t = await shared.shareTargets(user, d);
    const now = Date.now();
    await db.tx(async () => {
      for (const ch of t.channels) {
        if (ch.id === row.channel_id) continue;
        await db.run(`INSERT INTO canvas_shares (canvas_id, target_type, target_id, level, created_by, created_at) VALUES (?, 'channel', ?, ?, ?, ?)
          ON CONFLICT(canvas_id, target_type, target_id) DO UPDATE SET level = excluded.level`, [row.id, ch.id, level, user.id, now]);
      }
      for (const u of t.users) {
        await db.run(`INSERT INTO canvas_shares (canvas_id, target_type, target_id, level, created_by, created_at) VALUES (?, 'user', ?, ?, ?, ?)
          ON CONFLICT(canvas_id, target_type, target_id) DO UPDATE SET level = excluded.level`, [row.id, u.id, level, user.id, now]);
      }
    });
    const text = clampStr(d.text, 4000);
    for (const ch of t.channels) await shared.postCard(user, ch.id, card(row), text);
    for (const u of t.users) await shared.dmCard(user, u.id, card(row), text);
    await rooms.recheck(row.id);
    await audit(user.id, 'canvas.share', { canvasId: row.id, channelIds: t.channels.map((c) => c.id), userIds: t.users.map((u) => u.id), level });
    return { ok: true, shares: await perm.sharesFor(user, row) };
  }, { max: 20, windowMs: 60e3 });

  // canvas:unshare {id, targetType, targetId}
  on('canvas:unshare', async (user, { id, targetType, targetId }) => {
    const { row, r } = await loadFor(user, String(id || ''));
    if (!r.manage) throw denied('Solo quien creó el canvas o un administrador puede quitar el acceso');
    await db.run('DELETE FROM canvas_shares WHERE canvas_id = ? AND target_type = ? AND target_id = ?', [row.id, String(targetType || ''), String(targetId || '')]);
    await rooms.recheck(row.id);
    await audit(user.id, 'canvas.unshare', { canvasId: row.id, targetType, targetId });
    return { ok: true, shares: await perm.sharesFor(user, row) };
  });

  // ---------- history ----------
  on('canvas:versions', async (user, { id }) => {
    const { row } = await loadFor(user, String(id || ''));
    await snapshot(row.id, 'auto'); // the latest state is always listed
    const list = [];
    for (const v of await db.all(`SELECT id, version, title, reason, created_by, editors, created_at FROM canvas_versions WHERE canvas_id = ?
      ORDER BY created_at DESC, version DESC, id DESC LIMIT 100`, [row.id])) {
      const editors = [];
      const ids = util.parseJson(v.editors, []);
      for (const uid of Array.isArray(ids) ? ids : []) if (await access.canSeeUser(user, uid)) editors.push(uid);
      list.push({ id: v.id, version: v.version, title: v.title, reason: v.reason, createdBy: v.created_by, createdAt: v.created_at, editors });
    }
    return { versions: list };
  });
  on('canvas:version', async (user, { id, versionId }) => {
    const { row } = await loadFor(user, String(id || ''));
    const v = await db.get('SELECT * FROM canvas_versions WHERE id = ? AND canvas_id = ?', [String(versionId || ''), row.id]);
    if (!v) throw err('Esa versión ya no existe', 'not_found', 404);
    return { version: { id: v.id, title: v.title, createdAt: v.created_at, createdBy: v.created_by, blocks: util.parseJson(v.blocks, []) } };
  });
  on('canvas:restore', async (user, { id, versionId }) => {
    const { row, r } = await loadFor(user, String(id || ''));
    if (r.level !== 'edit') throw denied();
    const v = await db.get('SELECT * FROM canvas_versions WHERE id = ? AND canvas_id = ?', [String(versionId || ''), row.id]);
    if (!v) throw err('Esa versión ya no existe', 'not_found', 404);
    const blocks = [];
    const saved = util.parseJson(v.blocks, []);
    for (const b of Array.isArray(saved) ? saved : []) {
      if (!b || !C.BLOCK_TYPES.has(b.type) || !C.BLOCK_ID_RE.test(b.id)) continue;
      if (b.type === 'image' && !(b.attrs && (await fileOf(row.id, b.attrs.fileId)))) continue;
      blocks.push(b);
    }
    if (!blocks.length) blocks.push({ id: blockId(), type: 'p', content: [] });
    const now = Date.now();
    await db.tx(async () => {
      await snapshot(row.id, 'auto');
      await db.run('DELETE FROM canvas_blocks WHERE canvas_id = ?', [row.id]);
      await insertBlocks(row.id, blocks, user.id, now);
      await db.run('UPDATE canvases SET title = ?, version = version + 1, updated_at = ?, updated_by = ? WHERE id = ?', [v.title, now, user.id, row.id]);
      await snapshot(row.id, 'restore', user.id);
    });
    rooms.emit(row.id, 'canvas:reload', { id: row.id, by: user.id, reason: 'restore' });
    await audit(user.id, 'canvas.restore', { canvasId: row.id, versionId: v.id });
    return { ok: true, canvas: await summary(user, await db.get('SELECT * FROM canvases WHERE id = ?', [row.id])) };
  });

  // ---------- comments ----------
  const COMMENT_MAX = 4000;
  async function notifyComment(user, row, c, root) {
    const title = row.title || 'un canvas';
    const mentioned = mentions.parse(c.text).users; // await-ok: core mentions.parse is synchronous
    // only people the author may see (a guest never pings someone outside their channels through a comment)
    const targets = new Set();
    for (const uid of mentioned) if (await access.canSeeUser(user, uid)) targets.add(uid);
    if (root && root.user_id !== user.id) targets.add(root.user_id);
    targets.delete(user.id);
    for (const uid of targets) {
      const target = await access.getUser(uid);
      if (!target || !(await perm.canView(target, row))) continue;
      const verb = mentioned.includes(uid) ? 'te mencionó en un comentario' : 'respondió a tu comentario';
      await shared.notify(uid, `*${await shared.userNameFor(target, user.id)}* ${verb} en *${title}*:\n>${String(c.text).slice(0, 300).replace(/\n/g, '\n>')}`,
        [{ type: 'canvas', canvasId: row.id, title: row.title || '', commentId: c.id, blockId: c.block_id }]);
    }
  }
  const noComments = (r) => { if (r.muted) throw denied('No puedes comentar en este canvas'); };
  on('canvas:comment:add', async (user, { id, blockId: bid, parentId, text }) => {
    const { row, r } = await loadFor(user, String(id || ''));
    noComments(r);
    const body = String(text || '').replace(/\u0000/g, '').trim().slice(0, COMMENT_MAX);
    if (!body) throw err('Escribe un comentario', 'empty');
    let root = null;
    let block = String(bid || '');
    if (parentId) {
      root = await db.get('SELECT * FROM canvas_comments WHERE id = ? AND canvas_id = ?', [String(parentId), row.id]);
      if (root && root.parent_id) root = await db.get('SELECT * FROM canvas_comments WHERE id = ?', [root.parent_id]);
      if (!root) throw err('Ese comentario ya no existe', 'not_found', 404);
      block = root.block_id;
    } else if (!(await db.get('SELECT 1 AS x FROM canvas_blocks WHERE canvas_id = ? AND id = ? AND deleted = 0', [row.id, block]))) {
      throw err('Ese bloque ya no existe', 'not_found', 404);
    }
    const c = { id: newId('cvc'), canvas_id: row.id, block_id: block, parent_id: root ? root.id : null, user_id: user.id, text: body, created_at: Date.now() };
    await db.run('INSERT INTO canvas_comments (id, canvas_id, block_id, parent_id, user_id, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [c.id, c.canvas_id, c.block_id, c.parent_id, c.user_id, c.text, c.created_at]);
    if (root && root.resolved_at) await db.run('UPDATE canvas_comments SET resolved_at = NULL, resolved_by = NULL WHERE id = ?', [root.id]);
    const view = commentView(await db.get('SELECT * FROM canvas_comments WHERE id = ?', [c.id]));
    rooms.emit(row.id, 'canvas:comment', { id: row.id, comment: view });
    if (root && root.resolved_at) rooms.emit(row.id, 'canvas:comment', { id: row.id, comment: commentView(await db.get('SELECT * FROM canvas_comments WHERE id = ?', [root.id])) });
    await notifyComment(user, row, c, root);
    await bus.emit('canvas.comment', { canvas: row, comment: view, user });
    return { comment: view };
  }, { max: 30, windowMs: 10e3 });

  const loadComment = async (user, commentId) => {
    const c = await db.get('SELECT * FROM canvas_comments WHERE id = ?', [String(commentId || '')]);
    if (!c || c.deleted) throw err('Ese comentario ya no existe', 'not_found', 404);
    const { row, r } = await loadFor(user, c.canvas_id);
    return { c, row, r };
  };
  on('canvas:comment:edit', async (user, { commentId, text }) => {
    const { c, row, r } = await loadComment(user, commentId);
    noComments(r);
    if (c.user_id !== user.id) throw denied('Solo puedes editar tus propios comentarios');
    const body = String(text || '').replace(/\u0000/g, '').trim().slice(0, COMMENT_MAX);
    if (!body) throw err('Escribe un comentario', 'empty');
    await db.run('UPDATE canvas_comments SET text = ?, edited_at = ? WHERE id = ?', [body, Date.now(), c.id]);
    const view = commentView(await db.get('SELECT * FROM canvas_comments WHERE id = ?', [c.id]));
    rooms.emit(row.id, 'canvas:comment', { id: row.id, comment: view });
    return { comment: view };
  });
  on('canvas:comment:delete', async (user, { commentId }) => {
    const { c, row, r } = await loadComment(user, commentId);
    if (c.user_id !== user.id && !r.manage) throw denied('Solo puedes eliminar tus propios comentarios');
    await db.run("UPDATE canvas_comments SET deleted = 1, text = '' WHERE id = ?", [c.id]);
    const view = commentView(await db.get('SELECT * FROM canvas_comments WHERE id = ?', [c.id]));
    rooms.emit(row.id, 'canvas:comment', { id: row.id, comment: view });
    return { comment: view };
  });
  on('canvas:comment:resolve', async (user, { commentId, resolved = true }) => {
    const { c, row } = await loadComment(user, commentId);
    if (c.parent_id) throw err('Solo se resuelve el comentario principal', 'bad_request');
    await db.run('UPDATE canvas_comments SET resolved_at = ?, resolved_by = ? WHERE id = ?', resolved ? [Date.now(), user.id, c.id] : [null, null, c.id]);
    const view = commentView(await db.get('SELECT * FROM canvas_comments WHERE id = ?', [c.id]));
    rooms.emit(row.id, 'canvas:comment', { id: row.id, comment: view });
    return { comment: view };
  });

  // ---------- images ----------
  async function linkImage(canvasId, fileRow) {
    await db.run('INSERT INTO canvas_files (file_id, canvas_id) VALUES (?, ?) ON CONFLICT DO NOTHING', [fileRow.id, canvasId]);
    return storage.fileView(fileRow);
  }
  access.registerFileRule('canvas', async (user, file) => {
    const link = await db.get('SELECT canvas_id FROM canvas_files WHERE file_id = ?', [file.id]);
    const row = link && (await perm.load(link.canvas_id));
    return !!row && (await perm.canView(user, row));
  });

  // canvas:attach {id, fileId}: insert an image the user can already see (a channel file) — it is copied into the
  // canvas so everyone with access to the canvas can see it (never widening access to the original conversation).
  on('canvas:attach', async (user, { id, fileId }) => {
    const { row, r } = await loadFor(user, String(id || ''));
    if (r.level !== 'edit') throw denied();
    const f = await storage.getFile(String(fileId || ''));
    if (!f || !(await access.canSeeFile(user, f))) throw err('Ese archivo no está disponible', 'not_found', 404);
    if (!/^image\/(png|jpeg|gif|webp)$/.test(f.mime)) throw err('Solo se pueden insertar imágenes', 'bad_file');
    if (f.kind === 'canvas' && (await fileOf(row.id, f.id))) return { file: storage.fileView(f) };
    let buf;
    try { buf = fs.readFileSync(storage.pathOf(f.disk)); } catch { throw err('Ese archivo ya no está disponible', 'not_found', 404); }
    const copy = await storage.saveBuffer(buf, { name: f.name, mime: f.mime, userId: user.id, kind: 'canvas' });
    return { file: await linkImage(row.id, copy) };
  }, { max: 20, windowMs: 60e3 });

  // canvas:images {id} -> recent images from the user's conversations (for the "insert image from files" picker)
  on('canvas:images', async (user, { id }) => {
    await loadFor(user, String(id || ''));
    const rows = await db.all(`SELECT * FROM files WHERE kind = 'file' AND mime IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp') AND message_id IS NOT NULL
      AND channel_id IN (SELECT channel_id FROM channel_members WHERE user_id = ?) ORDER BY created_at DESC, id LIMIT 60`, [user.id]);
    const files = [];
    for (const f of rows) if (await access.canSeeFile(user, f)) files.push({ ...storage.fileView(f), channelId: f.channel_id, createdAt: f.created_at });
    return { files };
  });

  // Guests upload only where they could attach files to a message: workspace rule (06 files) + shared-channel policy.
  async function guestsCanUpload(user, row) {
    if (!(await filePolicy.get()).guestsCanUpload) return false;
    if (!row.channel_id) return true;
    const p = await db.get('SELECT can_upload FROM channel_guest_policy WHERE channel_id = ?', [row.channel_id]);
    return !p || !!p.can_upload;
  }
  const upload = storage.uploader({ maxFiles: 5, maxBytes: 20 * 1024 * 1024 });
  // POST /api/canvases/:id/images (multipart files[]) -> {files}
  app.post('/api/canvases/:id/images', auth.requireAuth, async (req, res, next) => {
    const row = await perm.load(req.params.id);
    if (!row || !(await perm.canEdit(req.user, row))) return res.status(403).json({ error: 'No puedes insertar imágenes en este canvas', code: 'forbidden' });
    if (access.isGuest(req.user) && !(await guestsCanUpload(req.user, row))) {
      return res.status(403).json({ error: 'Los invitados no pueden subir archivos aquí.', code: 'uploads_disabled_for_role' });
    }
    req.canvas = row;
    return next();
  }, (req, res, next) => upload.array('files', 5)(req, res, (e) => (e ? http.sendError(res, e) : next())), http.handler(async (req) => {
    const files = req.files || [];
    if (!files.length) throw err('No llegó ninguna imagen', 'empty');
    const out = [];
    for (const f of files) {
      const mime = storage.sniffMime(storage.pathOf(f.filename), f.mimetype);
      if (!/^image\/(png|jpeg|gif|webp)$/.test(mime)) { storage.remove(f.filename); continue; }
      const rowF = await storage.createFile({ disk: f.filename, name: f.originalname, size: f.size, mime, userId: req.user.id, kind: 'canvas' });
      out.push(await linkImage(req.canvas.id, rowF));
    }
    if (!out.length) throw err('Solo se pueden insertar imágenes (PNG, JPG, GIF o WebP)', 'bad_file');
    return { files: out };
  }));

  // GET /api/canvases/:id/export.md — Markdown download.
  app.get('/api/canvases/:id/export.md', auth.requireAuth, http.handler(async (req, res) => {
    const row = await perm.load(req.params.id);
    if (!row || !(await perm.canView(req.user, row))) throw err('Este canvas no existe o no tienes acceso', 'not_found', 404);
    const base = config.baseUrl(req);
    const title = row.title || (row.channel_id ? `Canvas de ${await shared.channelNameFor(req.user, row.channel_id)}` : 'Canvas sin título');
    const blocks = (await liveRows(row.id)).map(C.blockView);
    const names = await shared.namesFor(req.user, C.refsOf(blocks.map((b) => b.content)));
    const md = C.toMarkdown(title, blocks, {
      userName: names.userName,
      channelName: names.channelName,
      fileUrl: (id) => `${base}/files/${encodeURIComponent(id || '')}`,
    });
    const fname = `${title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').trim().slice(0, 80) || 'canvas'}.md`;
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fname)}`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(md);
  }));

  // ---------- conversation views: header tab ----------
  views.extendChannel(async (user, list) => {
    if (!list.length) return;
    const ids = JSON.stringify(list.map((c) => c.id));
    const cv = new Map((await db.all(`SELECT channel_id, id FROM canvases WHERE kind = 'channel' AND deleted = 0
      AND channel_id IN (SELECT value FROM bz_each(?))`, [ids])).map((r) => [r.channel_id, r.id]));
    for (const v of list) v.canvasId = cv.get(v.id) || null;
  });

  // ---------- access re-checks ----------
  const recheckChannel = async (channelId) => { for (const id of await rooms.idsForChannel(channelId, 'canvas_shares', 'canvas_id')) await rooms.recheck(id); };
  bus.on('member.left', async ({ channel }) => { if (channel) await recheckChannel(channel.id); });
  bus.on('channel.updated', async ({ channel }) => { if (channel) await recheckChannel(channel.id); });
  bus.on('user.updated', async ({ user }) => { if (user) for (const id of rooms.idsForUserSockets(user.id)) await rooms.recheck(id); });

  return { perm, rooms, summary, snapshot, createCanvas, applyOps, uniq };
}

module.exports = { registerCanvases };
