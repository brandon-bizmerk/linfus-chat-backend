// Files service: uploads, snippets, clips, sharing (copies that point to the original), details, listing, deletion,
// avatars and storage usage. Every read goes through access.canSeeFile / visibleChannelsSql (guests: only their
// conversations). Denials that could reveal a private file answer "not found". Database calls are async (PostgreSQL).
const fs = require('fs');
const crypto = require('crypto');
const db = require('../../db');
const access = require('../../core/access');
const storage = require('../../core/storage');
const views = require('../../core/views');
const rt = require('../../core/realtime');
const bus = require('../../core/bus');
const messages = require('../../core/messages');
const audit = require('../../core/audit');
const { AppError, parseJson, clampStr } = require('../../core/util');
const policy = require('./policy');
const text = require('./text');

const MB = 1024 * 1024;
const notFound = () => new AppError('Este archivo no está disponible. Puede que lo hayan eliminado o que no tengas acceso.', { status: 404, code: 'file_not_found' });
const forbidden = (m = 'No tienes permiso para hacer esto') => new AppError(m, { status: 403, code: 'forbidden' });
const bad = (m, code = 'bad_request', status = 400) => new AppError(m, { status, code });
const noNul = (s) => String(s ?? '').replace(/\u0000/g, '');

const uploaderOf = (f) => f.uploaded_by || f.user_id;
const rootIdOf = (f) => f.source_id || f.id;
const groupRows = async (rootId) => db.all('SELECT * FROM files WHERE id = ? OR source_id = ?', [rootId, rootId]);
// Rows handed to listeners never carry the generated columns (seq, fts).
const plainRow = (r) => { const { seq, fts, ...rest } = r; return rest; };

// ---------- wire formats ----------
function fileItem(f, extra = {}) {
  return {
    id: f.id,
    name: f.name,
    title: f.title || '',
    size: f.size,
    mime: f.mime,
    width: f.width || null,
    height: f.height || null,
    subtype: f.subtype || null,
    clipType: f.clip_type || null,
    durationMs: f.duration_ms || null,
    waveform: f.waveform || null,
    language: f.language || null,
    lineCount: f.line_count ?? null,
    preview: f.preview ?? null,
    altText: f.alt_text || '',
    userId: uploaderOf(f),
    sharedBy: f.user_id,
    channelId: f.channel_id || null,
    messageId: f.message_id || null,
    sourceId: f.source_id || null,
    at: f.created_at,
    ...extra,
  };
}

// Attachment fields embedded in msgView.files (viewer independent).
const attachmentView = (f) => ({
  id: f.id, name: f.name, size: f.size, mime: f.mime, width: f.width || null, height: f.height || null,
  subtype: f.subtype || null, title: f.title || '', altText: f.alt_text || '', language: f.language || null,
  lineCount: f.line_count ?? null, preview: f.preview ?? null, durationMs: f.duration_ms || null, clipType: f.clip_type || null,
  waveform: f.waveform || null, uploaderId: uploaderOf(f), sourceId: f.source_id || null,
});

// Enrich message attachments with fresh file data; files that no longer exist become tombstones.
async function enrichMessages(list) {
  const ids = [];
  for (const m of list) for (const f of m.files || []) if (f && f.id && !f.deleted) ids.push(f.id);
  const rows = ids.length ? await db.all('SELECT * FROM files WHERE id IN (SELECT value FROM bz_each(?))', [JSON.stringify(ids)]) : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const m of list) {
    if (!Array.isArray(m.files) || !m.files.length) continue;
    m.files = m.files.map((f) => {
      if (!f || !f.id) return f;
      const r = byId.get(f.id);
      return r ? attachmentView(r) : { id: f.id, deleted: true };
    });
  }
}

// ---------- permissions ----------
async function readable(user, id) {
  const f = await storage.getFile(String(id || ''));
  if (!f || f.kind !== 'file' || !(await access.canSeeFile(user, f))) throw notFound();
  return f;
}
const canEdit = (user, f) => !!user && uploaderOf(f) === user.id;
const canDelete = async (user, f) => !!user && (uploaderOf(f) === user.id || (access.isAdmin(user) && await access.canSeeFile(user, f)));

// Can the user upload into this conversation (member, not archived, posting allowed, policy)?
async function uploadTarget(user, channelId, { parentId = null } = {}) {
  const ch = await access.getChannel(String(channelId || ''));
  if (!ch || !(await access.canSeeChannel(user, ch)) || !(await access.isMember(user, ch))) throw forbidden('No puedes subir archivos a esta conversación');
  if (ch.archived) throw new AppError('Este canal está archivado.', { status: 403, code: 'conversation_archived' });
  if (!(await access.canPost(user, ch, { threadReply: !!parentId }))) throw new AppError('Solo ciertas personas pueden publicar en este canal.', { status: 403, code: 'posting_restricted' });
  if (access.isGuest(user) && !policy.get().guestsCanUpload) throw new AppError('Los invitados no pueden subir archivos en este espacio de trabajo.', { status: 403, code: 'uploads_disabled_for_role' });
  return ch;
}

// ---------- creation ----------
async function setExtras(id, extras) {
  const cols = Object.keys(extras);
  if (!cols.length) return;
  await db.run(`UPDATE files SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => extras[c]), id]);
}

function textExtras(full, name, mime, size) {
  if (!text.isTextLike(name, mime)) return {};
  const ex = text.extract(full, size);
  if (!ex) return {};
  return { preview: noNul(ex.preview), line_count: ex.lineCount, language: text.languageFor(name) || 'plaintext' };
}

// Voice notes: the real container must be audio we can play inline (WebM/Opus from Chrome/Firefox, Ogg, MP4/AAC from
// Safari); the browser's claimed type is never trusted.
const VOICE_MAX_SECONDS = 300;
function voiceMime(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(12);
    fs.readSync(fd, b, 0, 12, 0);
    if (b.readUInt32BE(0) === 0x1a45dfa3) return 'audio/webm';
    if (b.toString('ascii', 0, 4) === 'OggS') return 'audio/ogg';
    if (b.toString('ascii', 4, 8) === 'ftyp') return 'audio/mp4';
  } catch { /* unreadable */ } finally { if (fd !== undefined) fs.closeSync(fd); }
  return null;
}
// Waveform for the player: up to 64 bars as digits 0-9; anything else is dropped.
function cleanWaveform(v) {
  const w = String(v ?? '').slice(0, 64);
  return /^[0-9]+$/.test(w) ? w : null;
}

/**
 * Register files already written by multer. meta: {subtype, clipType, durationMs, title, waveform}
 * Resolves to the created rows (as fileItems).
 */
async function registerUploads(user, ch, uploaded, meta = {}) {
  const pol = policy.get();
  const isClip = meta.subtype === 'clip';
  const isVoice = isClip && meta.clipType === 'voice';
  if (isClip && !pol.clipsEnabled) throw forbidden('Los clips están desactivados en este espacio de trabajo.');
  if (isVoice && uploaded.length !== 1) throw bad('Una nota de voz es un solo archivo de audio.', 'too_many_files');
  let pending = 0;
  for (const f of uploaded) {
    const name = storage.fixName(f.originalname);
    await policy.check(user, { name, size: f.size }, { pendingBytes: pending });
    pending += f.size;
    if (isClip && !/^(audio|video)\//.test(String(f.mimetype || ''))) throw bad('Los clips deben ser de audio o video.', 'file_type_not_allowed', 415);
    if (isVoice && !voiceMime(storage.pathOf(f.filename))) throw bad('La nota de voz no es un audio válido.', 'file_type_not_allowed', 415);
  }
  let durationMs = null;
  if (meta.durationMs !== undefined && meta.durationMs !== null && meta.durationMs !== '') {
    durationMs = Math.round(Number(meta.durationMs));
    if (!Number.isFinite(durationMs) || durationMs < 0) durationMs = null;
    else durationMs = Math.min(durationMs, 24 * 3600 * 1000);
  }
  if (isVoice && !durationMs) throw bad('Falta la duración de la nota de voz.', 'bad_duration');
  if (isVoice && durationMs > Math.min(pol.clipMaxSeconds, VOICE_MAX_SECONDS) * 1000 + 3000) {
    throw bad(`Las notas de voz pueden durar como máximo ${Math.round(Math.min(pol.clipMaxSeconds, VOICE_MAX_SECONDS) / 60)} min.`, 'clip_too_long');
  }
  if (isClip && durationMs && durationMs > pol.clipMaxSeconds * 1000 + 3000) {
    throw bad(`Los clips pueden durar como máximo ${Math.round(pol.clipMaxSeconds / 60)} min.`, 'clip_too_long');
  }
  const out = [];
  await db.tx(async () => {
    for (const f of uploaded) {
      const row = await storage.createFile({ disk: f.filename, name: f.originalname, size: f.size, mime: f.mimetype, userId: user.id, channelId: ch.id, kind: 'file' });
      const extras = {
        origin: isClip ? 'clip' : 'upload', uploaded_by: user.id, checked: 1,
        ...textExtras(storage.pathOf(row.disk), row.name, row.mime, row.size),
      };
      if (isClip) Object.assign(extras, { subtype: 'clip', clip_type: ['audio', 'video', 'screen', 'voice'].includes(meta.clipType) ? meta.clipType : (row.mime.startsWith('audio/') ? 'audio' : 'video') });
      if (isVoice) {
        row.mime = voiceMime(storage.pathOf(row.disk));
        Object.assign(extras, { mime: row.mime, waveform: cleanWaveform(meta.waveform), title: 'Nota de voz' });
      }
      if (durationMs !== null && /^(audio|video)\//.test(row.mime)) extras.duration_ms = durationMs;
      if (meta.title) extras.title = noNul(clampStr(meta.title, 255)).trim();
      await setExtras(row.id, extras);
      out.push(await storage.getFile(row.id));
    }
  });
  return out.map((r) => fileItem(r));
}

const LANG_EXT = {
  plaintext: 'txt', bash: 'sh', shell: 'sh', c: 'c', cpp: 'cpp', csharp: 'cs', css: 'css', dart: 'dart', diff: 'diff', dockerfile: 'dockerfile',
  go: 'go', graphql: 'graphql', ini: 'ini', java: 'java', javascript: 'js', json: 'json', kotlin: 'kt', lua: 'lua', makefile: 'mk',
  markdown: 'md', objectivec: 'm', perl: 'pl', php: 'php', powershell: 'ps1', python: 'py', r: 'r', ruby: 'rb', rust: 'rs', scala: 'scala',
  scss: 'scss', sql: 'sql', swift: 'swift', typescript: 'ts', vbnet: 'vb', xml: 'xml', yaml: 'yaml',
};

function snippetFields({ title, language, content }) {
  const body = noNul(content);
  if (!body.trim()) throw bad('Agrega contenido a tu fragmento.', 'empty_snippet');
  const buf = Buffer.from(body, 'utf8');
  if (buf.length > text.SNIPPET_MAX_BYTES) throw bad('Los fragmentos pueden tener hasta 1 MB. Súbelo como archivo.', 'snippet_too_large', 413);
  const lang = text.cleanLang(language) || 'plaintext';
  const t = noNul(clampStr(title, 255)).replace(/[\r\n]+/g, ' ').trim();
  const base = storage.fixName(t || 'Sin título').replace(/\.[a-z0-9]{1,8}$/i, '') || 'Sin título';
  const { preview, lineCount } = text.previewOf(body);
  return { buf, lang, title: t, name: `${base}.${LANG_EXT[lang] || 'txt'}`, preview, lineCount };
}

async function createSnippet(user, { channelId, parentId, title, language, content }) {
  const ch = await uploadTarget(user, channelId, { parentId });
  const s = snippetFields({ title, language, content });
  await policy.check(user, { name: s.name, size: s.buf.length }, { skipType: true });
  const row = await db.tx(async () => {
    const r = await storage.saveBuffer(s.buf, { name: s.name, mime: 'text/plain', userId: user.id, channelId: ch.id, kind: 'file' });
    await setExtras(r.id, { origin: 'snippet', subtype: 'snippet', uploaded_by: user.id, title: s.title, language: s.lang, preview: s.preview, line_count: s.lineCount, checked: 1 });
    return r;
  });
  return fileItem(await storage.getFile(row.id));
}

// Emit fresh views of the messages carrying these file rows.
async function refreshMessages(rows) {
  const seen = new Set();
  for (const r of rows) {
    if (!r.message_id || seen.has(r.message_id)) continue;
    seen.add(r.message_id);
    const m = await db.get('SELECT * FROM messages WHERE id = ?', [r.message_id]);
    if (m) rt.toChannel(m.channel_id, 'message:updated', await views.msgView(m));
  }
}

async function updateSnippet(user, id, { title, language, content }) {
  const f = await readable(user, id);
  if (f.subtype !== 'snippet') throw bad('Este archivo no es un fragmento.');
  if (!canEdit(user, f)) throw forbidden('Solo quien creó el fragmento puede editarlo.');
  const s = snippetFields({ title, language, content });
  const rows = await groupRows(rootIdOf(f));
  const old = [];
  const written = [];
  try {
    await db.tx(async () => {
      for (const r of rows) {
        const disk = crypto.randomBytes(16).toString('hex');
        fs.writeFileSync(storage.pathOf(disk), s.buf);
        written.push(disk);
        old.push(r.disk);
        await db.run(`UPDATE files SET disk = ?, size = ?, name = ?, title = ?, language = ?, preview = ?, line_count = ? WHERE id = ?`,
          [disk, s.buf.length, s.name, s.title, s.lang, s.preview, s.lineCount, r.id]);
      }
    });
  } catch (e) {
    written.forEach((d) => storage.remove(d));
    throw e;
  }
  old.forEach((d) => storage.remove(d));
  await refreshMessages(rows);
  return fileItem(await storage.getFile(f.id));
}

async function editDetails(user, id, { title, altText }) {
  const f = await readable(user, id);
  if (!canEdit(user, f)) throw forbidden('Solo quien subió el archivo puede editar sus detalles.');
  const rows = await groupRows(rootIdOf(f));
  const t = title === undefined ? f.title : noNul(clampStr(title, 255)).replace(/[\r\n]+/g, ' ').trim();
  const a = altText === undefined ? f.alt_text : noNul(clampStr(altText, 1000)).trim();
  await db.run('UPDATE files SET title = ?, alt_text = ? WHERE id = ? OR source_id = ?', [t, a, rootIdOf(f), rootIdOf(f)]);
  await refreshMessages(rows);
  return fileItem(await storage.getFile(f.id));
}

// ---------- deletion ----------
// Remove file rows: scrub them from their messages (tombstones), delete blobs, notify conversations.
async function purgeRows(rows) {
  if (!rows.length) return;
  const byMsg = new Map();
  for (const r of rows) if (r.message_id) (byMsg.get(r.message_id) || byMsg.set(r.message_id, new Set()).get(r.message_id)).add(r.id);
  await db.tx(async () => {
    for (const [mid, ids] of byMsg) {
      const m = await db.get('SELECT files FROM messages WHERE id = ?', [mid]);
      if (!m) continue;
      const list = parseJson(m.files, []).map((x) => (x && ids.has(x.id) ? { id: x.id, deleted: true } : x));
      await db.run('UPDATE messages SET files = ? WHERE id = ?', [list.length ? JSON.stringify(list) : null, mid]);
    }
    for (const r of rows) await db.run('DELETE FROM files WHERE id = ?', [r.id]);
  });
  rows.forEach((r) => storage.remove(r.disk));
  await refreshMessages(rows);
  for (const r of rows) {
    if (r.channel_id && r.message_id) rt.toChannel(r.channel_id, 'file:deleted', { id: r.id, rootId: rootIdOf(r), channelId: r.channel_id, messageId: r.message_id });
    await bus.emit('file.deleted', { file: plainRow(r) });
  }
}

async function deleteFile(user, id) {
  const f = await storage.getFile(String(id || ''));
  if (!f || f.kind !== 'file') throw notFound();
  // Own upload that was never sent (cancel from the composer tray).
  if (!f.message_id && f.user_id === user.id) { await purgeRows([f]); return { ok: true }; }
  if (!(await access.canSeeFile(user, f))) throw notFound();
  if (!(await canDelete(user, f))) throw forbidden('Solo quien subió el archivo o un administrador puede eliminarlo.');
  const rows = await groupRows(rootIdOf(f));
  await purgeRows(rows);
  if (uploaderOf(f) !== user.id) await audit(user.id, 'file.deleted', { fileId: rootIdOf(f), name: f.name, uploaderId: uploaderOf(f) });
  return { ok: true, deleted: rows.length };
}

// Shares whose original upload is gone (its message was deleted) are removed too — Slack: deleting the message of
// your upload deletes the file everywhere.
async function cascadeOrphans() {
  const rows = await db.all('SELECT c.* FROM files c WHERE c.source_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM files r WHERE r.id = c.source_id)');
  await purgeRows(rows);
  return rows.length;
}

// ---------- sharing ----------
async function shareFile(user, id, { channelId, text: body, parentId }) {
  const f = await readable(user, id);
  if (!f.message_id && f.user_id !== user.id) throw notFound();
  const ch = await access.getChannel(String(channelId || ''));
  if (!ch || !(await access.canSeeChannel(user, ch))) throw forbidden('No puedes publicar en esa conversación.');
  if (!(await access.canPost(user, ch, { threadReply: !!parentId }))) {
    throw forbidden(ch.archived ? 'Este canal está archivado.' : `No puedes publicar en ${ch.type === 'public' || ch.type === 'private' ? `#${ch.name}` : 'esta conversación'}.`);
  }
  let src;
  try { src = storage.pathOf(f.disk); fs.statSync(src); } catch { throw notFound(); }
  const disk = crypto.randomBytes(16).toString('hex');
  const dst = storage.pathOf(disk);
  try { fs.linkSync(src, dst); } catch { fs.copyFileSync(src, dst); }
  const copyId = `fil_${Date.now().toString(36)}${crypto.randomBytes(5).toString('hex')}`;
  try {
    await db.run(`INSERT INTO files (id, channel_id, message_id, user_id, kind, name, size, mime, disk, width, height, created_at, subtype, origin, source_id,
        uploaded_by, title, alt_text, language, line_count, preview, duration_ms, clip_type, waveform, checked)
      VALUES (?, ?, NULL, ?, 'file', ?, ?, ?, ?, ?, ?, ?, ?, 'share', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    [copyId, ch.id, user.id, f.name, f.size, f.mime, disk, f.width, f.height, Date.now(), f.subtype, rootIdOf(f), uploaderOf(f), f.title || '',
      f.alt_text || '', f.language, f.line_count, f.preview, f.duration_ms, f.clip_type, f.waveform || null]);
  } catch (e) { storage.remove(disk); throw e; }
  try {
    const message = await messages.createMessage({ user }, { channelId: ch.id, userId: user.id, text: clampStr(body, messages.MAX_TEXT), parentId: parentId || null, files: [copyId] });
    return { ok: true, message, fileId: copyId };
  } catch (e) {
    await db.run('DELETE FROM files WHERE id = ?', [copyId]);
    storage.remove(disk);
    throw e;
  }
}

// ---------- reading ----------
async function details(user, id) {
  const f = await readable(user, id);
  const vis = access.visibleChannelsSql(user, 'f.channel_id');
  const shares = (await db.all(`SELECT f.id, f.channel_id, f.message_id, f.user_id, f.created_at, m.parent_id FROM files f
      JOIN messages m ON m.id = f.message_id AND m.deleted = 0
      WHERE (f.id = ? OR f.source_id = ?) AND ${vis.sql} ORDER BY f.created_at, f.seq`, [rootIdOf(f), rootIdOf(f), ...vis.params]))
    .map((s) => ({ fileId: s.id, channelId: s.channel_id, messageId: s.message_id, parentId: s.parent_id || null, userId: s.user_id, at: s.created_at }));
  const root = f.source_id ? await storage.getFile(f.source_id) : f;
  const rootVisible = !!root && (root === f || await access.canSeeFile(user, root));
  return {
    file: fileItem(f, { uploadedAt: (rootVisible ? root : f).created_at }),
    shares,
    canEdit: canEdit(user, f),
    canDelete: await canDelete(user, f),
  };
}

async function textContent(user, id) {
  const f = await readable(user, id);
  let full;
  try { full = storage.pathOf(f.disk); } catch { throw notFound(); }
  const max = 1024 * 1024;
  let buf;
  try {
    const fd = fs.openSync(full, 'r');
    try {
      buf = Buffer.alloc(Math.min(max, f.size || max));
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      buf = buf.subarray(0, n);
    } finally { fs.closeSync(fd); }
  } catch { throw notFound(); }
  if (text.looksBinary(buf)) return { binary: true, text: '', truncated: false };
  let s = buf.toString('utf8').replace(/^﻿/, '');
  if (f.size > max) s = s.replace(/�$/, '');
  return { binary: false, text: s, truncated: f.size > max, language: f.language || text.languageFor(f.name) || 'plaintext', lineCount: f.line_count ?? null };
}

const DOC_EXTS = ['doc', 'docx', 'odt', 'rtf', 'txt', 'md', 'pages', 'xls', 'xlsx', 'ods', 'csv', 'tsv', 'numbers', 'ppt', 'pptx', 'odp', 'key'];
const TYPE_FILTERS = {
  images: { sql: "f.mime ILIKE 'image/%'", params: [] },
  videos: { sql: "f.mime ILIKE 'video/%'", params: [] },
  audio: { sql: "f.mime ILIKE 'audio/%'", params: [] },
  pdf: { sql: "f.mime = 'application/pdf'", params: [] },
  documents: { sql: `(f.subtype IS NULL AND (${DOC_EXTS.map(() => 'lower(f.name) LIKE ?').join(' OR ')}))`, params: DOC_EXTS.map((e) => `%.${e}`) },
  snippets: { sql: "f.subtype = 'snippet'", params: [] },
  clips: { sql: "f.subtype = 'clip'", params: [] },
};
const SORTS = {
  newest: 'f.created_at DESC, f.seq DESC',
  oldest: 'f.created_at ASC, f.seq ASC',
  name: "lower(COALESCE(NULLIF(f.title, ''), f.name)) ASC, f.created_at DESC",
  largest: 'f.size DESC, f.created_at DESC',
};
const likeEsc = (s) => `%${String(s).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * Files the user can read (one row per file: the most recent visible share), newest first.
 * filters: {type, channelId, userId, q, sort, offset, limit, mediaOnly}
 */
async function list(user, { type, channelId, userId, q, sort = 'newest', offset = 0, limit = 50, mediaOnly } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 100);
  const off = Math.min(Math.max(Number(offset) || 0, 0), 100000);
  const vis = access.visibleChannelsSql(user, 'f.channel_id');
  const where = ["f.kind = 'file'", 'f.message_id IS NOT NULL', vis.sql];
  const params = [...vis.params];
  if (channelId) {
    const ch = await access.getChannel(String(channelId));
    if (!ch || !(await access.canSeeChannel(user, ch))) throw notFound();
    where.push('f.channel_id = ?'); params.push(ch.id);
  }
  if (userId) { where.push('COALESCE(f.uploaded_by, f.user_id) = ?'); params.push(String(userId)); }
  const types = String(type || '').split(',').map((s) => s.trim()).filter((t) => TYPE_FILTERS[t]);
  if (types.length) {
    where.push(`(${types.map((t) => TYPE_FILTERS[t].sql).join(' OR ')})`);
    types.forEach((t) => params.push(...TYPE_FILTERS[t].params));
  }
  if (mediaOnly) where.push("(f.mime IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp') OR f.mime ILIKE 'video/%')");
  const query = noNul(q).trim().slice(0, 100);
  if (query) { where.push("(f.name ILIKE ? ESCAPE '\\' OR f.title ILIKE ? ESCAPE '\\')"); params.push(likeEsc(query), likeEsc(query)); }
  const order = SORTS[sort] || SORTS.newest;
  // One row per original upload: the newest visible share (DISTINCT ON keeps the first row of each group).
  const rows = await db.all(`SELECT * FROM (
      SELECT DISTINCT ON (COALESCE(f.source_id, f.id)) f.*, m.parent_id AS m_parent_id FROM files f
        JOIN messages m ON m.id = f.message_id AND m.deleted = 0
        WHERE ${where.join(' AND ')}
        ORDER BY COALESCE(f.source_id, f.id), f.created_at DESC, f.seq DESC
    ) f ORDER BY ${order} LIMIT ? OFFSET ?`, [...params, lim + 1, off]);
  const hasMore = rows.length > lim;
  return {
    files: rows.slice(0, lim).map((r) => fileItem(r, { parentId: r.m_parent_id || null })),
    hasMore,
    nextOffset: hasMore ? off + lim : null,
  };
}

// ---------- avatars ----------
async function setAvatar(user, up) {
  const full = storage.pathOf(up.filename);
  const mime = storage.sniffMime(full, up.mimetype);
  if (!/^image\/(png|jpeg|webp|gif)$/.test(mime)) { storage.remove(up.filename); throw bad('Sube una imagen PNG, JPG, GIF o WebP.', 'file_type_not_allowed', 415); }
  // The previous avatar is read inside the transaction (two uploads at once must not both keep / delete the same row).
  const { row, prev } = await db.tx(async () => {
    const cur = await db.get('SELECT avatar_file_id FROM users WHERE id = ?', [user.id]);
    const old = cur && cur.avatar_file_id ? await storage.getFile(cur.avatar_file_id) : null;
    const r = await storage.createFile({ disk: up.filename, name: up.originalname || 'avatar.png', size: up.size, mime: up.mimetype, userId: user.id, kind: 'avatar' });
    await db.run('UPDATE files SET checked = 1 WHERE id = ?', [r.id]);
    await db.run('UPDATE users SET avatar_file_id = ? WHERE id = ?', [r.id, user.id]);
    if (old && old.kind === 'avatar' && old.user_id === user.id) await db.run('DELETE FROM files WHERE id = ?', [old.id]);
    return { row: r, prev: old };
  });
  if (prev && prev.kind === 'avatar' && prev.user_id === user.id) storage.remove(prev.disk);
  await rt.userChanged(user.id);
  await bus.emit('user.updated', { user: await access.getUser(user.id), changes: ['avatar'] });
  return { ok: true, avatarUrl: `/files/${row.id}` };
}

async function removeAvatar(user) {
  const prev = await db.tx(async () => {
    const cur = await db.get('SELECT avatar_file_id FROM users WHERE id = ?', [user.id]);
    const old = cur && cur.avatar_file_id ? await storage.getFile(cur.avatar_file_id) : null;
    await db.run('UPDATE users SET avatar_file_id = NULL WHERE id = ?', [user.id]);
    if (old && old.kind === 'avatar' && old.user_id === user.id) await db.run('DELETE FROM files WHERE id = ?', [old.id]);
    return old;
  });
  if (prev && prev.kind === 'avatar' && prev.user_id === user.id) storage.remove(prev.disk);
  await rt.userChanged(user.id);
  await bus.emit('user.updated', { user: await access.getUser(user.id), changes: ['avatar'] });
  return { ok: true, avatarUrl: null };
}

// ---------- storage usage (admins) ----------
const CATEGORY_SQL = `CASE
  WHEN kind = 'avatar' THEN 'avatars'
  WHEN subtype = 'snippet' THEN 'snippets'
  WHEN subtype = 'clip' THEN 'clips'
  WHEN mime ILIKE 'image/%' THEN 'images'
  WHEN mime ILIKE 'video/%' THEN 'videos'
  WHEN mime ILIKE 'audio/%' THEN 'audio'
  WHEN mime = 'application/pdf' THEN 'pdf'
  ELSE 'other' END`;

async function storageUsage(user) {
  if (!access.isAdmin(user)) throw forbidden();
  const pol = policy.get();
  const total = await db.get('SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM files');
  const byType = await db.all(`SELECT ${CATEGORY_SQL} AS type, COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM files GROUP BY 1 ORDER BY bytes DESC`);
  const chans = await db.all(`SELECT channel_id, COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM files
    WHERE channel_id IS NOT NULL GROUP BY channel_id ORDER BY bytes DESC`);
  const topChannels = [];
  const hidden = { private: true, files: 0, bytes: 0 };
  for (const c of chans) {
    const ch = await access.getChannel(c.channel_id);
    const named = ch && ((ch.type === 'public') || await access.isMember(user, ch));
    if (named && topChannels.length < 10) topChannels.push({ channelId: ch.id, files: c.files, bytes: c.bytes });
    else if (!named) { hidden.files += c.files; hidden.bytes += c.bytes; }
  }
  if (hidden.files) topChannels.push(hidden);
  const topUploaders = (await db.all(`SELECT COALESCE(uploaded_by, user_id) AS user_id, COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM files
    WHERE kind = 'file' AND COALESCE(uploaded_by, user_id) IS NOT NULL GROUP BY 1 ORDER BY bytes DESC LIMIT 10`))
    .map((r) => ({ userId: r.user_id, files: r.files, bytes: r.bytes }));
  const vis = access.visibleChannelsSql(user, 'f.channel_id');
  const largest = (await db.all(`SELECT f.* FROM files f JOIN messages m ON m.id = f.message_id AND m.deleted = 0
    WHERE f.kind = 'file' AND ${vis.sql} ORDER BY f.size DESC, f.seq LIMIT 20`, vis.params)).map((r) => fileItem(r));
  return {
    usedBytes: total.bytes,
    files: total.files,
    quotaBytes: pol.quotaGb ? pol.quotaGb * 1024 * MB : null,
    calculatedAt: Date.now(),
    byType,
    topChannels,
    topUploaders,
    largest,
  };
}

// ---------- maintenance ----------
// Unsent uploads older than a day, blobs nobody references, legacy rows without sniffed type / dimensions / previews.
async function gc({ olderThanMs = 24 * 3600e3 } = {}) {
  const cut = Date.now() - olderThanMs;
  const stale = await db.all("SELECT * FROM files WHERE message_id IS NULL AND origin IN ('upload', 'snippet', 'clip', 'share') AND created_at < ?", [cut]);
  await purgeRows(stale);
  let orphans = 0;
  const known = new Set((await db.all('SELECT disk FROM files')).map((r) => r.disk));
  try {
    for (const name of fs.readdirSync(storage.dir())) {
      if (!/^[0-9a-f]{32}$/.test(name) || known.has(name)) continue;
      const full = storage.pathOf(name);
      const st = fs.statSync(full);
      if (st.mtimeMs < Date.now() - 2 * 24 * 3600e3) { storage.remove(name); orphans++; }
    }
  } catch { /* uploads dir missing */ }
  return { stale: stale.length, orphans };
}

async function backfill(limit = 200) {
  const rows = await db.all("SELECT * FROM files WHERE checked = 0 AND kind = 'file' LIMIT ?", [limit]);
  for (const r of rows) {
    const extras = { checked: 1 };
    try {
      const full = storage.pathOf(r.disk);
      if (fs.existsSync(full)) {
        const mime = storage.sniffMime(full, r.mime);
        if (mime !== r.mime) extras.mime = mime;
        if (mime.startsWith('image/') && (!r.width || !r.height)) {
          const d = storage.imageSize(full);
          if (d.width) { extras.width = d.width; extras.height = d.height; }
        }
        if (r.preview === null && !r.subtype) Object.assign(extras, textExtras(full, r.name, mime, r.size));
      }
    } catch { /* keep as is */ }
    await setExtras(r.id, extras);
  }
  return rows.length;
}

module.exports = {
  fileItem, attachmentView, enrichMessages, readable, canEdit, canDelete, uploadTarget, registerUploads, createSnippet, updateSnippet,
  editDetails, deleteFile, purgeRows, cascadeOrphans, shareFile, details, textContent, list, setAvatar, removeAvatar, storageUsage, gc, backfill,
  TYPE_FILTERS, SORTS, groupRows,
};
