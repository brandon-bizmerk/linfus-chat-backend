// Shared helpers for votaciones / encuestas: validation, CSV, bot and text sanitizing.
const crypto = require('crypto');

const EMOJI_RE = /^[^\s<>"'`]{1,16}$/u;
const MAX_OPTIONS = 20;
const MIN_OPTIONS = 2;
const DAY = 24 * 3600e3;

function makeHelpers(ctx) {
  const { util, bots } = ctx;
  const bad = (msg, code = 'bad_request') => util.userError(msg, 400, code);

  const str = (v, max) => String(v ?? '').replace(/\u0000/g, '').trim().slice(0, max);
  const bool = (v) => v === true || v === 1 || v === '1' || v === 'true';

  // Remove Slack-style tokens / angle brackets from user text re-posted by the bot (no mention injection).
  const safeText = (s) => String(s ?? '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();

  // Future timestamp or null. Rejects dates in the past or absurdly far away.
  function futureTime(v, label = 'La fecha de cierre') {
    if (v === undefined || v === null || v === '' || v === 0) return null;
    const n = Number(v);
    if (!Number.isFinite(n)) throw bad(`${label} no es válida`, 'bad_date');
    if (n <= Date.now() + 30e3) throw bad(`${label} debe estar en el futuro`, 'bad_date');
    if (n > Date.now() + 366 * DAY) throw bad(`${label} no puede ser en más de un año`, 'bad_date');
    return Math.floor(n);
  }

  let botCache = null;
  async function bot() {
    if (botCache) {
      const again = await ctx.access.getUser(botCache.id);
      if (again) return again;
    }
    botCache = await bots.ensure('bizmerk', { name: 'Bizmerk Bot' });
    return botCache;
  }

  return { bad, str, bool, safeText, futureTime, bot };
}

// ---------- CSV ----------
function csvCell(v) {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // spreadsheet formula injection
  return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const csvRow = (cells) => cells.map(csvCell).join(',');
const csvDoc = (rows) => `﻿${rows.map(csvRow).join('\r\n')}\r\n`;

function csvFilename(base) {
  const slug = String(base || 'resultados').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'resultados';
  return `${slug}.csv`;
}

function sendCsv(res, name, rows) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${csvFilename(name)}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(csvDoc(rows));
}

// Stable but non-chronological order for anonymous responses (hides who answered when).
const scrambleKey = (id) => crypto.createHash('sha256').update(`bizmerk-anon:${id}`).digest('hex');

const fmtDate = (ms) => {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

module.exports = {
  makeHelpers, EMOJI_RE, MAX_OPTIONS, MIN_OPTIONS, DAY, csvCell, csvRow, csvDoc, csvFilename, sendCsv, scrambleKey, fmtDate,
};
