// Canvas content model: ordered blocks, each with inline "runs" (never HTML), strictly validated on the server.
//   block = {id, type, content: runs, checked, attrs}
//   run   = {t: 'text', b?, i?, s?, c?, a?: 'https://…'} | {m: 'usr_x'} (mention) | {ch: 'cnv_x'} (channel link)
const BLOCK_TYPES = new Set(['p', 'h1', 'h2', 'h3', 'ul', 'ol', 'check', 'quote', 'code', 'divider', 'image']);
const MAX_BLOCK_TEXT = 20000;
const MAX_RUNS = 1000;
const BLOCK_ID_RE = /^b[a-z0-9]{6,32}$/;
const USER_RE = /^usr_[a-z0-9]{4,40}$/i;
const CHANNEL_RE = /^cnv_[a-z0-9]{4,40}$/i;
const LANG_RE = /^[a-z0-9+#.-]{1,20}$/i;

function safeHref(v) {
  let s = String(v || '').trim().slice(0, 2000);
  if (!s) return null;
  if (/^www\./i.test(s)) s = `https://${s}`;
  if (!/^(https?:\/\/|mailto:)/i.test(s)) return null;
  if (/[\s<>"`]/.test(s)) return null;
  try { const u = new URL(s); if (!['http:', 'https:', 'mailto:'].includes(u.protocol)) return null; } catch { return null; }
  return s;
}

const sameMarks = (a, b) => a.t !== undefined && b.t !== undefined && !!a.b === !!b.b && !!a.i === !!b.i && !!a.s === !!b.s && !!a.c === !!b.c && (a.a || '') === (b.a || '');

/**
 * Validate inline runs. opts.plain: code blocks keep text only. opts.mentionOk(id) / channelOk(id) filter tokens
 * the author may reference (they may be async: they are awaited). Adjacent runs with identical marks are merged.
 * Async: always await.
 */
async function cleanRuns(v, { plain = false, mentionOk = () => true, channelOk = () => true } = {}) {
  if (typeof v === 'string') v = [{ t: v }];
  if (!Array.isArray(v)) return [];
  const out = [];
  let total = 0;
  for (const r of v.slice(0, MAX_RUNS)) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    if (!plain && typeof r.m === 'string' && USER_RE.test(r.m)) { if (await mentionOk(r.m)) out.push({ m: r.m }); continue; }
    if (!plain && typeof r.ch === 'string' && CHANNEL_RE.test(r.ch)) { if (await channelOk(r.ch)) out.push({ ch: r.ch }); continue; }
    if (typeof r.t !== 'string' || !r.t) continue;
    const t = r.t.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/\r\n?/g, '\n').slice(0, MAX_BLOCK_TEXT - total);
    if (!t) continue;
    total += t.length;
    const seg = { t };
    if (!plain) {
      for (const k of ['b', 'i', 's', 'c']) if (r[k]) seg[k] = 1;
      if (r.a) { const h = safeHref(r.a); if (h) seg.a = h; }
    }
    const prev = out[out.length - 1];
    if (prev && sameMarks(prev, seg)) prev.t += seg.t; else out.push(seg);
    if (total >= MAX_BLOCK_TEXT) break;
  }
  return out;
}

// userName / channelName are synchronous lookups: preload the names first (see refsOf).
const runsText = (runs, { userName = () => 'usuario', channelName = () => 'canal' } = {}) => (runs || [])
  .map((r) => (r.m ? `@${userName(r.m)}` : r.ch ? `#${channelName(r.ch)}` : r.t || '')).join(''); // await-ok: userName/channelName are synchronous, preloaded lookups (shared.namesFor)

// Ids referenced by these runs lists (mentions, channel links): {users: Set, channels: Set}.
function refsOf(runsLists) {
  const users = new Set(); const channels = new Set();
  for (const runs of runsLists) {
    for (const r of Array.isArray(runs) ? runs : []) {
      if (r && typeof r.m === 'string') users.add(r.m);
      if (r && typeof r.ch === 'string') channels.add(r.ch);
    }
  }
  return { users, channels };
}

/**
 * Validate a block's fields. `prev` = the stored block (for partial updates). opts.fileOk(fileId) -> file row|null
 * (may be async). Returns {type, content (JSON string), checked (0|1), attrs (JSON string|null)} — only the fields
 * present in `input` when `partial` is true. Async: always await.
 */
async function cleanBlock(input, { partial = false, prev = null, fileOk = () => null, mentionOk, channelOk } = {}) {
  const out = {};
  const type = input.type !== undefined ? String(input.type) : (prev ? prev.type : 'p');
  if (!BLOCK_TYPES.has(type)) { const e = new Error('Tipo de bloque inválido'); e.expose = true; e.status = 400; e.code = 'bad_block'; throw e; }
  if (!partial || input.type !== undefined) out.type = type;
  if (!partial || input.content !== undefined || input.type !== undefined) {
    const src = input.content !== undefined ? input.content : (prev ? JSON.parse(prev.content || '[]') : []);
    const runs = type === 'divider' || type === 'image' ? [] : await cleanRuns(src, { plain: type === 'code', mentionOk, channelOk });
    out.content = JSON.stringify(runs);
  }
  if (!partial || input.checked !== undefined) out.checked = type === 'check' && input.checked ? 1 : 0;
  if (!partial || input.attrs !== undefined || input.type !== undefined) {
    const a = input.attrs !== undefined ? (input.attrs && typeof input.attrs === 'object' ? input.attrs : {}) : (prev ? JSON.parse(prev.attrs || '{}') : {});
    const attrs = {};
    if (['ul', 'ol', 'check'].includes(type)) {
      const n = Math.trunc(Number(a.indent) || 0);
      if (n > 0) attrs.indent = Math.min(n, 4);
    }
    if (type === 'code' && typeof a.lang === 'string' && LANG_RE.test(a.lang)) attrs.lang = a.lang.toLowerCase();
    if (type === 'image') {
      const f = typeof a.fileId === 'string' ? await fileOk(a.fileId) : null;
      if (!f) { const e = new Error('Esa imagen no está disponible en este canvas'); e.expose = true; e.status = 400; e.code = 'bad_file'; throw e; }
      attrs.fileId = f.id;
      attrs.name = f.name;
      if (f.width) attrs.w = f.width;
      if (f.height) attrs.h = f.height;
      const size = Math.round(Number(a.size) || 100);
      if (size >= 20 && size < 100) attrs.size = size;
      if (typeof a.alt === 'string' && a.alt.trim()) attrs.alt = a.alt.trim().slice(0, 300);
    }
    out.attrs = Object.keys(attrs).length ? JSON.stringify(attrs) : null;
  }
  return out;
}

// Stored row -> wire format.
function blockView(r) {
  let content = []; let attrs = {};
  try { content = JSON.parse(r.content || '[]'); } catch { /* keep */ }
  try { attrs = r.attrs ? JSON.parse(r.attrs) : {}; } catch { /* keep */ }
  return { id: r.id, type: r.type, content, checked: !!r.checked, attrs, pos: r.pos, version: r.version, updatedBy: r.updated_by || null, updatedAt: r.updated_at };
}

// ---------- Markdown export (userName / channelName: synchronous, preloaded lookups) ----------
function mdEscape(s) { return String(s).replace(/([\\`*_~[\]#>|])/g, '\\$1'); }
function runsToMd(runs, names) {
  return (runs || []).map((r) => {
    if (r.m) return `@${names.userName(r.m)}`; // await-ok: synchronous preloaded lookup
    if (r.ch) return `#${names.channelName(r.ch)}`; // await-ok: synchronous preloaded lookup
    let t = r.c ? `\`${String(r.t).replace(/`/g, 'ˋ')}\`` : mdEscape(r.t);
    if (r.b) t = `**${t}**`;
    if (r.i) t = `_${t}_`;
    if (r.s) t = `~~${t}~~`;
    if (r.a) t = `[${t}](${r.a})`;
    return t;
  }).join('').replace(/\n/g, '  \n');
}

function toMarkdown(title, blocks, { userName = () => 'usuario', channelName = () => 'canal', fileUrl = (id) => `/files/${id}` } = {}) {
  const names = { userName, channelName };
  const lines = [];
  if (title) lines.push(`# ${title}`, '');
  let olCount = [];
  let prevType = null;
  for (const b of blocks) {
    const runs = Array.isArray(b.content) ? b.content : [];
    const indent = '  '.repeat((b.attrs && b.attrs.indent) || 0);
    const listish = ['ul', 'ol', 'check'].includes(b.type);
    if (!listish && prevType && ['ul', 'ol', 'check'].includes(prevType)) lines.push('');
    if (b.type !== 'ol') olCount = [];
    switch (b.type) {
      case 'h1': lines.push(`# ${runsToMd(runs, names)}`, ''); break;
      case 'h2': lines.push(`## ${runsToMd(runs, names)}`, ''); break;
      case 'h3': lines.push(`### ${runsToMd(runs, names)}`, ''); break;
      case 'ul': lines.push(`${indent}- ${runsToMd(runs, names)}`); break;
      case 'ol': {
        const lvl = (b.attrs && b.attrs.indent) || 0;
        olCount = olCount.slice(0, lvl + 1);
        olCount[lvl] = (olCount[lvl] || 0) + 1;
        lines.push(`${indent}${olCount[lvl]}. ${runsToMd(runs, names)}`);
        break;
      }
      case 'check': lines.push(`${indent}- [${b.checked ? 'x' : ' '}] ${runsToMd(runs, names)}`); break;
      case 'quote': lines.push(...runsToMd(runs, names).split('\n').map((l) => `> ${l}`), ''); break;
      case 'code': lines.push(`\`\`\`${(b.attrs && b.attrs.lang) || ''}`, runs.map((r) => r.t || '').join(''), '```', ''); break;
      case 'divider': lines.push('---', ''); break;
      case 'image': lines.push(`![${mdEscape((b.attrs && (b.attrs.alt || b.attrs.name)) || 'imagen')}](${fileUrl(b.attrs && b.attrs.fileId)})`, ''); break;
      default: lines.push(runsToMd(runs, names), '');
    }
    prevType = b.type;
  }
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
}

module.exports = { BLOCK_TYPES, BLOCK_ID_RE, USER_RE, CHANNEL_RE, safeHref, cleanRuns, cleanBlock, blockView, runsText, refsOf, toMarkdown };
