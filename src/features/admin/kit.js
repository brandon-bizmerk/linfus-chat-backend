// Shared helpers for the admin feature modules (errors, guards, CSV, day buckets in the workspace time zone).
function makeKit(ctx, policies) {
  const { util, auth, access, db } = ctx;
  const { AppError } = util;
  const bad = (msg, code = 'bad_request') => new AppError(msg, { status: 400, code });
  const forbid = (msg = 'No tienes permiso para hacer esto') => new AppError(msg, { status: 403, code: 'forbidden' });
  const notFound = (msg = 'No encontrado') => new AppError(msg, { status: 404, code: 'not_found' });
  const limited = (lim, key) => { if (lim(key)) throw new AppError('Demasiados intentos, espera un minuto', { status: 429, code: 'rate_limited' }); };
  const h = ctx.http.handler;

  const requireAdmin = auth.requireAdmin;
  function requireOwner(req, res, next) {
    return auth.requireAuth(req, res, () => {
      if (!access.isOwner(req.user)) return res.status(403).json({ error: 'Solo el propietario del espacio puede hacer esto', code: 'forbidden' });
      next();
    });
  }

  // CSV with formula-injection protection and a UTF-8 BOM so Excel shows accents correctly.
  function csv(header, rows) {
    const cell = (v) => {
      let s = v === null || v === undefined ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
      return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    return `﻿${[header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;
  }
  function sendCsv(res, filename, header, rows) {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(csv(header, rows));
  }

  // Workspace time zone (General settings), used for analytics days and export day files.
  // Cached for a minute (activity tracking asks on every socket packet); invalidateTz() after a change.
  let tzCache = null;
  const workspaceTz = async () => {
    if (tzCache && tzCache.at > Date.now() - 60e3) return tzCache.tz;
    const ws = (await db.getSetting('workspace', null)) || {};
    let tz = ws.tz;
    if (!tz) {
      const owner = await db.get("SELECT tz FROM users WHERE role = 'owner' AND tz <> '' ORDER BY created_at LIMIT 1");
      tz = (owner && owner.tz) || 'America/Bogota';
    }
    tzCache = { tz, at: Date.now() };
    return tz;
  };
  const invalidateTz = () => { tzCache = null; };
  const dayFmt = new Map();
  // tz: the workspace time zone (await workspaceTz()).
  function dayKey(ts, tz = 'UTC') {
    let f = dayFmt.get(tz);
    if (!f) {
      try { f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }); } catch { f = new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }); }
      dayFmt.set(tz, f);
    }
    return f.format(new Date(ts));
  }
  // Current UTC offset (ms) of the workspace time zone — for SQL day bucketing.
  function tzOffsetMs(tz = 'UTC', at = Date.now()) {
    try {
      const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
        .formatToParts(new Date(at)).map((p) => [p.type, p.value]));
      const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
      return asUtc - Math.floor(at / 1000) * 1000;
    } catch { return 0; }
  }
  const isValidTz = (tz) => { try { new Intl.DateTimeFormat('es', { timeZone: tz }); return true; } catch { return false; } };

  const cleanLine = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  const cleanText = (s, max) => String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);

  return { policies, bad, forbid, notFound, limited, h, requireAdmin, requireOwner, csv, sendCsv, workspaceTz, invalidateTz, dayKey, tzOffsetMs, isValidTz, cleanLine, cleanText };
}

module.exports = { makeKit };
