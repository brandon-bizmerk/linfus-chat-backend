// Block Kit subset + legacy attachments: validation / sanitising of what apps send (never trust shapes or URLs),
// plus helpers to find interactive elements and to derive plain text.
// Supported blocks: section (text, fields, accessory), header, divider, context, image, actions (button, static_select).
// Legacy attachments are stored inside the message blocks as {type:'attachment', ...} so they travel with the message.
const { AppError } = require('../../core/util');

const bad = (msg) => new AppError(msg || 'Formato de bloques inválido', { status: 400, code: 'invalid_blocks' });
const str = (v, max) => (v === undefined || v === null ? '' : String(v).replace(/\u0000/g, '').slice(0, max));
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function safeUrl(v, max = 3000) {
  const s = str(v, max).trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    return u.href;
  } catch { return ''; }
}

function textObj(t, max = 3000, { plainOnly = false } = {}) {
  if (typeof t === 'string') return { type: plainOnly ? 'plain_text' : 'mrkdwn', text: str(t, max) };
  if (!isObj(t)) return null;
  const type = !plainOnly && t.type === 'mrkdwn' ? 'mrkdwn' : 'plain_text';
  const out = { type, text: str(t.text, max) };
  if (type === 'plain_text' && t.emoji !== undefined) out.emoji = !!t.emoji;
  if (type === 'mrkdwn' && t.verbatim) out.verbatim = true;
  return out;
}

function confirmObj(c) {
  if (!isObj(c)) return undefined;
  return {
    title: textObj(c.title, 100, { plainOnly: true }) || { type: 'plain_text', text: '¿Seguro?' },
    text: textObj(c.text, 300) || { type: 'plain_text', text: '' },
    confirm: textObj(c.confirm, 30, { plainOnly: true }) || { type: 'plain_text', text: 'Confirmar' },
    deny: textObj(c.deny, 30, { plainOnly: true }) || { type: 'plain_text', text: 'Cancelar' },
    ...(c.style === 'danger' || c.style === 'primary' ? { style: c.style } : {}),
  };
}

function option(o) {
  if (!isObj(o)) return null;
  const text = textObj(o.text, 75, { plainOnly: true });
  if (!text) return null;
  return { text, value: str(o.value, 150) };
}

function element(e, i, ctx) {
  if (!isObj(e)) return null;
  const actionId = str(e.action_id, 255) || `a${ctx.n++}`;
  if (e.type === 'button') {
    const out = { type: 'button', action_id: actionId, text: textObj(e.text, 75, { plainOnly: true }) || { type: 'plain_text', text: 'Botón' } };
    if (e.value !== undefined) out.value = str(e.value, 2000);
    const url = safeUrl(e.url);
    if (url) out.url = url;
    if (e.style === 'primary' || e.style === 'danger') out.style = e.style;
    const c = confirmObj(e.confirm); if (c) out.confirm = c;
    return out;
  }
  if (e.type === 'static_select') {
    const out = { type: 'static_select', action_id: actionId };
    const ph = textObj(e.placeholder, 150, { plainOnly: true }); if (ph) out.placeholder = ph;
    if (Array.isArray(e.option_groups)) {
      out.option_groups = e.option_groups.slice(0, 100).filter(isObj).map((g) => ({
        label: textObj(g.label, 75, { plainOnly: true }) || { type: 'plain_text', text: '' },
        options: (Array.isArray(g.options) ? g.options : []).slice(0, 100).map(option).filter(Boolean),
      }));
    } else {
      out.options = (Array.isArray(e.options) ? e.options : []).slice(0, 100).map(option).filter(Boolean);
    }
    const init = option(e.initial_option); if (init) out.initial_option = init;
    const c = confirmObj(e.confirm); if (c) out.confirm = c;
    return out;
  }
  if (e.type === 'image') {
    const url = safeUrl(e.image_url);
    return url ? { type: 'image', image_url: url, alt_text: str(e.alt_text, 2000) } : null;
  }
  return { type: 'unsupported', original_type: str(e.type, 40) };
}

function block(b, i, ctx) {
  if (!isObj(b)) throw bad();
  const blockId = str(b.block_id, 255) || `b${i}`;
  if (ctx.ids.has(blockId)) throw bad('Hay bloques con el mismo block_id');
  ctx.ids.add(blockId);
  switch (b.type) {
    case 'section': {
      const out = { type: 'section', block_id: blockId };
      const t = textObj(b.text, 3000); if (t) out.text = t;
      if (Array.isArray(b.fields)) out.fields = b.fields.slice(0, 10).map((f) => textObj(f, 2000)).filter(Boolean);
      if (isObj(b.accessory)) { const a = element(b.accessory, 0, ctx); if (a) out.accessory = a; }
      if (!out.text && !(out.fields && out.fields.length)) throw bad('Una sección necesita texto o campos');
      return out;
    }
    case 'header': return { type: 'header', block_id: blockId, text: textObj(b.text, 150, { plainOnly: true }) || { type: 'plain_text', text: '' } };
    case 'divider': return { type: 'divider', block_id: blockId };
    case 'context': {
      const els = (Array.isArray(b.elements) ? b.elements : []).slice(0, 10).map((e) => {
        if (isObj(e) && e.type === 'image') { const url = safeUrl(e.image_url); return url ? { type: 'image', image_url: url, alt_text: str(e.alt_text, 2000) } : null; }
        return textObj(e, 2000);
      }).filter(Boolean);
      return { type: 'context', block_id: blockId, elements: els };
    }
    case 'image': {
      const url = safeUrl(b.image_url);
      if (!url) throw bad('La imagen necesita una URL https válida');
      const out = { type: 'image', block_id: blockId, image_url: url, alt_text: str(b.alt_text, 2000) };
      const t = textObj(b.title, 2000, { plainOnly: true }); if (t) out.title = t;
      return out;
    }
    case 'actions': {
      const els = (Array.isArray(b.elements) ? b.elements : []).slice(0, 25).map((e, j) => element(e, j, ctx)).filter(Boolean);
      return { type: 'actions', block_id: blockId, elements: els };
    }
    default:
      return { type: str(b.type, 40) || 'unknown', block_id: blockId, unsupported: true };
  }
}

const COLORS = { good: '#2EB67D', warning: '#ECB22E', danger: '#E01E5A' };
function attachment(a) {
  if (!isObj(a)) return null;
  let color = str(a.color, 20).trim();
  color = COLORS[color] || (/^#?[0-9a-f]{6}$/i.test(color) ? (color.startsWith('#') ? color : `#${color}`) : (/^#?[0-9a-f]{3}$/i.test(color) ? (color.startsWith('#') ? color : `#${color}`) : ''));
  const out = { type: 'attachment' };
  const set = (k, v) => { if (v !== '' && v !== undefined && v !== null) out[k] = v; };
  set('color', color);
  set('fallback', str(a.fallback, 3000));
  set('pretext', str(a.pretext, 3000));
  set('author_name', str(a.author_name, 256));
  set('author_link', safeUrl(a.author_link));
  set('author_icon', safeUrl(a.author_icon));
  set('title', str(a.title, 3000));
  set('title_link', safeUrl(a.title_link));
  set('text', str(a.text, 8000));
  set('image_url', safeUrl(a.image_url));
  set('thumb_url', safeUrl(a.thumb_url));
  set('footer', str(a.footer, 300));
  set('footer_icon', safeUrl(a.footer_icon));
  const ts = Number(a.ts);
  if (Number.isFinite(ts) && ts > 0) out.ts = ts > 1e12 ? Math.floor(ts) : Math.floor(ts * 1000); // stored in ms
  if (Array.isArray(a.fields)) {
    const fields = a.fields.slice(0, 20).filter(isObj).map((f) => ({ title: str(f.title, 300), value: str(f.value, 2000), short: !!f.short }));
    if (fields.length) out.fields = fields;
  }
  if (Array.isArray(a.mrkdwn_in)) out.mrkdwn_in = a.mrkdwn_in.filter((x) => typeof x === 'string').slice(0, 10).map((x) => x.slice(0, 20));
  if (Array.isArray(a.blocks) && a.blocks.length) out.blocks = sanitizeBlocks(a.blocks);
  return Object.keys(out).length > 1 ? out : null;
}

/** Validate + sanitise Block Kit (array or JSON string). Returns an array (possibly empty) or null when absent. */
function sanitizeBlocks(input) {
  let arr = input;
  if (arr === undefined || arr === null || arr === '') return null;
  if (typeof arr === 'string') { try { arr = JSON.parse(arr); } catch { throw bad(); } }
  if (!Array.isArray(arr)) throw bad();
  if (arr.length > 50) throw bad('Máximo 50 bloques por mensaje');
  const ctx = { ids: new Set(), n: 0 };
  return arr.map((b, i) => block(b, i, ctx));
}

function sanitizeAttachments(input) {
  let arr = input;
  if (arr === undefined || arr === null || arr === '') return [];
  if (typeof arr === 'string') { try { arr = JSON.parse(arr); } catch { throw bad('Formato de attachments inválido'); } }
  if (!Array.isArray(arr)) throw bad('Formato de attachments inválido');
  return arr.slice(0, 20).map(attachment).filter(Boolean);
}

/** Combine blocks + attachments into what is stored in messages.blocks (null when both are empty). */
function combine(blocks, attachments) {
  const out = [...(blocks || []), ...(attachments || [])];
  return out.length ? out : null;
}

/** Split stored blocks back into Slack {blocks, attachments}. */
function split(stored) {
  const blocks = []; const attachments = [];
  for (const b of Array.isArray(stored) ? stored : []) (b && b.type === 'attachment' ? attachments : blocks).push(b);
  return {
    blocks, attachments: attachments.map((a) => {
      const { type, ts, ...rest } = a; // eslint-disable-line no-unused-vars
      return { ...rest, ...(ts ? { ts: Math.floor(ts / 1000) } : {}) };
    }),
  };
}

/** Find an interactive element in stored blocks. Returns {block, element} or null. */
function findAction(stored, blockId, actionId) {
  const scan = (list) => {
    for (const b of Array.isArray(list) ? list : []) {
      if (!b) continue;
      if (b.type === 'attachment') { const r = scan(b.blocks); if (r) return r; continue; }
      if (b.block_id !== blockId) continue;
      const els = b.type === 'actions' ? b.elements || [] : (b.accessory ? [b.accessory] : []);
      const el = els.find((e) => e && e.action_id === actionId);
      if (el) return { block: b, element: el };
    }
    return null;
  };
  return scan(stored);
}

function optionsOf(el) {
  if (Array.isArray(el.options)) return el.options;
  return (el.option_groups || []).flatMap((g) => g.options || []);
}

/** Plain-text summary of blocks/attachments (for notifications, previews and fallbacks). */
function plainText(stored) {
  const parts = [];
  const walk = (list) => {
    for (const b of Array.isArray(list) ? list : []) {
      if (!b) continue;
      if (b.type === 'attachment') { parts.push(b.pretext, b.title, b.text, b.fallback); walk(b.blocks); continue; }
      if (b.text && b.text.text) parts.push(b.text.text);
      if (Array.isArray(b.fields)) parts.push(...b.fields.map((f) => f && f.text));
      if (b.type === 'context') parts.push(...(b.elements || []).map((e) => e && e.text));
    }
  };
  walk(stored);
  return parts.filter(Boolean).join('\n').slice(0, 4000);
}

// Slack clients escape &, < and > in text as &amp; &lt; &gt;. Our store keeps real characters (the web client
// escapes on render), so decode the three entities on the way in.
const decodeEntities = (s) => String(s ?? '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

module.exports = { sanitizeBlocks, sanitizeAttachments, combine, split, findAction, optionsOf, plainText, decodeEntities, safeUrl };
