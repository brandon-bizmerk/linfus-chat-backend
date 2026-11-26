// Bizmerk IA knowledge base: documents an admin uploads to "train" @Claude (policies, FAQs, price lists…).
// Text is extracted (txt/md/csv/json/html, docx, pdf), split into ~1200-character chunks and indexed with
// PostgreSQL full-text search. @Claude gets the best chunks with each question and can search for more.
// Visibility: 'team' docs reach only non-guests, and only in conversations without guests; 'all' docs reach everyone.
const db = require('../../db');
const access = require('../../core/access');
const search = require('../../core/search');
const { newId, AppError } = require('../../core/util');
const cx = require('./context');

const MAX_BYTES = 20 * 1024 * 1024;
const MAX_CHARS = 2_000_000; // per document, after extraction
const MAX_XML_BYTES = 30 * 1024 * 1024; // uncompressed word/document.xml
const MAX_PDF_PAGES = 1000;
const CHUNK = 1200;
const VIS = ['team', 'all'];

const userError = (msg, code = 'bad_request') => new AppError(msg, { status: 400, code });

// ---------- extraction ----------
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decodeEntities = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] === '#') {
    const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
  }
  return ENTITIES[e.toLowerCase()] ?? m;
});

// Single linear pass (no backtracking regexes: a hostile file full of "<script" must not freeze the server).
const SKIP = new Set(['script', 'style', 'noscript']);
const BREAK = new Set(['br', '/p', '/div', '/li', '/h1', '/h2', '/h3', '/h4', '/h5', '/h6', '/tr']);
function htmlToText(html) {
  const s = String(html);
  const low = s.toLowerCase();
  const out = [];
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt < 0) { out.push(s.slice(i)); break; }
    out.push(s.slice(i, lt));
    const gt = s.indexOf('>', lt + 1);
    if (gt < 0) break; // unclosed tag: the rest is markup
    const name = (/^<(\/?[a-z0-9]+)/.exec(low.slice(lt, lt + 12)) || [])[1] || '';
    i = gt + 1;
    if (SKIP.has(name)) {
      const end = low.indexOf(`</${name}`, i);
      const close = end < 0 ? -1 : low.indexOf('>', end);
      if (close < 0) break;
      i = close + 1;
      out.push(' ');
    } else out.push(BREAK.has(name) ? '\n' : ' ');
  }
  return decodeEntities(out.join(''));
}

// Removes <…> tags in one linear pass (a regex like /<[^>]+>/ backtracks on "<<<<…" without closing ">").
function stripTags(s) {
  const out = [];
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt < 0) { out.push(s.slice(i)); break; }
    out.push(s.slice(i, lt));
    const gt = s.indexOf('>', lt + 1);
    if (gt < 0) break;
    i = gt + 1;
  }
  return out.join('');
}

function docxToText(buf) {
  const { unzipSync, strFromU8 } = require('fflate');
  let files;
  let tooBig = false;
  let xml;
  try {
    files = unzipSync(new Uint8Array(buf), {
      filter: (f) => {
        if (f.name !== 'word/document.xml') return false;
        if (f.originalSize > MAX_XML_BYTES) { tooBig = true; return false; } // zip bomb guard
        return true;
      },
    });
    if (files['word/document.xml']) xml = strFromU8(files['word/document.xml']);
  } catch { throw userError('No se pudo leer el archivo .docx.', 'bad_file'); }
  if (tooBig) throw userError('El documento .docx es demasiado grande.', 'doc_too_long');
  if (!xml) throw userError('El archivo .docx no tiene texto.', 'bad_file');
  return decodeEntities(stripTags(xml.replace(/<w:tab\/>/g, '\t').replace(/<w:br\/>|<\/w:p>/g, '\n')));
}

async function pdfToText(buf) {
  let pdf = null;
  try {
    const { extractText, getDocumentProxy } = await import('unpdf');
    // no eval / no fonts from the PDF: text extraction only (pdf.js CVE-2024-4367 class of issues)
    pdf = await getDocumentProxy(new Uint8Array(buf), { isEvalSupported: false, disableFontFace: true, useSystemFonts: false });
    if (pdf.numPages > MAX_PDF_PAGES) throw userError(`El PDF tiene demasiadas páginas (máximo ${MAX_PDF_PAGES}).`, 'doc_too_long');
    const { text } = await extractText(pdf, { mergePages: true });
    return Array.isArray(text) ? text.join('\n') : String(text || '');
  } catch (e) {
    if (e && e.expose) throw e;
    throw userError('No se pudo leer el PDF (¿está protegido o es solo imagen?).', 'bad_file');
  } finally {
    if (pdf) { try { await pdf.destroy(); } catch { /* already gone */ } } // free pdf.js memory
  }
}

const extOf = (name) => (String(name || '').toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || '';
const TEXT_EXT = new Set(['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'html', 'htm', 'xml', 'yaml', 'yml', 'log']);

/** extract(buffer, fileName) -> plain text. Throws a 400 AppError for unsupported or unreadable files. */
async function extract(buf, fileName) {
  const ext = extOf(fileName);
  let text;
  if (ext === 'pdf') text = await pdfToText(buf);
  else if (ext === 'docx') text = docxToText(buf);
  else if (TEXT_EXT.has(ext)) {
    text = Buffer.from(buf).toString('utf8').replace(/^﻿/, '');
    if (ext === 'html' || ext === 'htm') text = htmlToText(text);
    else if (ext === 'json') { try { text = JSON.stringify(JSON.parse(text), null, 1); } catch { /* keep raw */ } }
  } else throw userError('Formato no soportado. Usa PDF, DOCX, TXT, MD, CSV, JSON o HTML.', 'bad_file_type');
  return text.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Paragraph-aware chunks of about `size` characters; long paragraphs are cut at sentence / word boundaries.
function chunk(text, size = CHUNK) {
  const out = [];
  let cur = '';
  const push = () => { if (cur.trim()) out.push(cur.trim()); cur = ''; };
  for (let para of String(text).split(/\n\s*\n/)) {
    para = para.trim();
    if (!para) continue;
    while (para.length > size) {
      let cut = para.lastIndexOf('. ', size);
      if (cut < size / 2) cut = para.lastIndexOf(' ', size);
      if (cut < size / 2) cut = size;
      if (cur) push();
      out.push(para.slice(0, cut + 1).trim());
      para = para.slice(cut + 1).trim();
    }
    if (cur && cur.length + para.length + 2 > size) push();
    cur = cur ? `${cur}\n\n${para}` : para;
  }
  push();
  return out;
}

// ---------- storage ----------
const view = (r) => ({ id: r.id, title: r.title, fileName: r.file_name, visibility: r.visibility, chars: Number(r.chars), createdBy: r.created_by, createdAt: Number(r.created_at), updatedAt: Number(r.updated_at) });

async function list() {
  return (await db.all('SELECT * FROM ai_knowledge ORDER BY created_at DESC, id')).map(view);
}

/** add({title, fileName, text, visibility}, actorId) -> doc view */
async function add({ title, fileName = '', text, visibility = 'team' }, actorId) {
  const body = String(text || '').trim();
  if (!body) throw userError('El documento no tiene texto que se pueda usar.', 'empty_doc');
  if (body.length > MAX_CHARS) throw userError('El documento es demasiado largo (máximo 2 millones de caracteres).', 'doc_too_long');
  const vis = VIS.includes(visibility) ? visibility : 'team';
  const name = String(title || fileName || '').trim().slice(0, 200) || 'Documento';
  const id = newId('kno');
  const now = Date.now();
  const parts = chunk(body);
  await db.tx(async () => {
    await db.run(`INSERT INTO ai_knowledge (id, title, file_name, visibility, chars, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [id, name, String(fileName).slice(0, 255), vis, body.length, actorId || null, now, now]);
    for (let i = 0; i < parts.length; i++) {
      await db.run('INSERT INTO ai_knowledge_chunks (doc_id, idx, text) VALUES (?, ?, ?)', [id, i, parts[i]]);
    }
  });
  return view(await db.get('SELECT * FROM ai_knowledge WHERE id = ?', [id]));
}

async function update(id, { title, visibility } = {}) {
  const row = await db.get('SELECT * FROM ai_knowledge WHERE id = ?', [String(id || '')]);
  if (!row) throw new AppError('Ese documento ya no existe.', { status: 404, code: 'not_found' });
  const t = title === undefined ? row.title : String(title).trim().slice(0, 200);
  if (!t) throw userError('El título no puede estar vacío.');
  const v = visibility === undefined ? row.visibility : visibility;
  if (!VIS.includes(v)) throw userError('Visibilidad no válida.');
  await db.run('UPDATE ai_knowledge SET title = ?, visibility = ?, updated_at = ? WHERE id = ?', [t, v, Date.now(), row.id]);
  return view(await db.get('SELECT * FROM ai_knowledge WHERE id = ?', [row.id]));
}

async function remove(id) {
  const r = await db.run('DELETE FROM ai_knowledge WHERE id = ?', [String(id || '')]);
  return !!(r && (r.changes || r.rowCount));
}

// ---------- access ----------
// May `requester` get 'team' docs in an answer that everyone in `dest` reads (dest null = only the requester)?
async function includeTeamFor(requester, dest) {
  if (!requester || access.isGuest(requester)) return false;
  if (!dest) return true;
  const ids = JSON.stringify(await access.channelAudienceIds(dest));
  // one query for the whole audience (not one per member)
  return !(await db.get("SELECT 1 AS x FROM users u JOIN bz_each(?) a ON a.value = u.id WHERE u.role = 'guest' AND u.is_bot = 0 LIMIT 1", [ids]));
}

const visSql = (includeTeam) => (includeTeam ? "k.visibility IN ('team','all')" : "k.visibility = 'all'");

async function hasDocs(includeTeam) {
  return !!(await db.get(`SELECT 1 AS x FROM ai_knowledge k WHERE ${visSql(includeTeam)} LIMIT 1`));
}

/** search(query, {includeTeam, limit}) -> [{docId, title, idx, text}] ranked (OR of the key terms). */
async function searchChunks(query, { includeTeam = false, limit = 4 } = {}) {
  const words = cx.terms(query).map((w) => (String(w).match(/[\p{L}\p{N}]+/gu) || []).join('')).filter(Boolean);
  if (!words.length) return [];
  const expr = words.map((w) => `${w}:*`).join(' | '); // letters/digits only: no tsquery injection
  try {
    return (await db.all(`SELECT c.doc_id AS "docId", k.title, c.idx, c.text, ts_rank(c.fts, q.q) AS rank
      FROM ai_knowledge_chunks c JOIN ai_knowledge k ON k.id = c.doc_id, ${search.TSQUERY} AS q(q)
      WHERE c.fts @@ q.q AND ${visSql(includeTeam)}
      ORDER BY ts_rank(c.fts, q.q) DESC, k.created_at DESC, c.idx LIMIT ?`, [expr, Math.min(Math.max(limit, 1), 20)]))
      .map(({ rank, ...r }) => ({ ...r, idx: Number(r.idx) }));
  } catch (e) {
    if (/tsquery|syntax/i.test(e.message)) return [];
    throw e;
  }
}

const format = (rows) => rows.map((r) => `«${r.title}» (parte ${r.idx + 1}):\n${r.text}`).join('\n\n---\n\n');

module.exports = { MAX_BYTES, extract, chunk, list, add, update, remove, includeTeamFor, hasDocs, searchChunks, format };
