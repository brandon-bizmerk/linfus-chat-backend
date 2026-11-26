// Administración > Resumen: activity tracking (one row per person per day) and workspace analytics — active members
// (7 / 30 days), messages per day by conversation type, most active PUBLIC channels (private ones are never listed:
// admins must not learn about private channels they are not in) and storage use.
async function register(ctx, kit) {
  const { app, io, db, auth, rt } = ctx;
  const { h, dayKey, tzOffsetMs, workspaceTz } = kit;

  // ---------- activity tracking ----------
  const touched = new Map(); // userId -> day already written by this process
  // Fire-and-forget (called on every socket packet): never blocks the packet, errors are only logged.
  async function record(userId) {
    const now = Date.now();
    const day = dayKey(now, await workspaceTz());
    const last = touched.get(userId);
    if (last && last.day === day && now - last.at < 5 * 60e3) return;
    touched.set(userId, { day, at: now });
    if (touched.size > 20000) touched.clear();
    await db.run('INSERT INTO activity_days (day, user_id, last_seen_at) VALUES (?, ?, ?) ON CONFLICT(day, user_id) DO UPDATE SET last_seen_at = excluded.last_seen_at', [day, userId, now]);
  }
  function touch(userId) {
    if (!userId) return;
    void record(userId).catch((e) => console.error('[admin activity]', e.message));
  }
  kit.touch = touch;
  io.on('connection', (socket) => {
    touch(socket.data.userId);
    socket.use((packet, next) => { touch(socket.data.userId); next(); });
  });

  // ---------- analytics ----------
  const DAY = 864e5;
  async function analytics(days) {
    const now = Date.now();
    const tz = await workspaceTz();
    const off = tzOffsetMs(tz, now);
    const todayStart = Math.floor((now + off) / DAY) * DAY - off; // local midnight today (UTC ms)
    const from = todayStart - (days - 1) * DAY;

    const members = await db.get(`SELECT
      SUM(CASE WHEN deactivated = 0 THEN 1 ELSE 0 END) AS total,
      SUM(CASE WHEN deactivated = 0 AND role <> 'guest' THEN 1 ELSE 0 END) AS full,
      SUM(CASE WHEN deactivated = 0 AND role = 'guest' THEN 1 ELSE 0 END) AS guests,
      SUM(CASE WHEN deactivated = 0 AND role IN ('owner', 'admin') THEN 1 ELSE 0 END) AS admins,
      SUM(CASE WHEN deactivated = 1 THEN 1 ELSE 0 END) AS deactivated
      FROM users WHERE is_bot = 0`);

    // Active = had a session / socket activity that day, or posted a message.
    const activeSince = async (since) => (await db.get(`SELECT COUNT(*) AS n FROM (
        SELECT user_id FROM activity_days WHERE day >= ?
        UNION SELECT user_id FROM messages WHERE created_at >= ? AND system = 0 AND user_id IS NOT NULL
      ) a JOIN users u ON u.id = a.user_id WHERE u.is_bot = 0`, [dayKey(since, tz), since])).n;
    const active7 = await activeSince(todayStart - 6 * DAY);
    const active30 = await activeSince(todayStart - 29 * DAY);

    const byDay = new Map();
    for (let i = 0; i < days; i++) {
      const t = from + i * DAY;
      byDay.set(Math.floor((t + off) / DAY), { day: dayKey(t + DAY / 2, tz), public: 0, private: 0, dm: 0, active: 0 });
    }
    for (const r of await db.all(`SELECT ((m.created_at + ?::bigint) / ${DAY})::bigint AS d, c.type AS type, COUNT(*) AS n
      FROM messages m JOIN channels c ON c.id = m.channel_id LEFT JOIN users u ON u.id = m.user_id
      WHERE m.created_at >= ? AND m.system = 0 AND m.deleted = 0 AND (u.is_bot IS NULL OR u.is_bot = 0)
      GROUP BY d, c.type`, [off, from])) {
      const b = byDay.get(r.d);
      if (!b) continue;
      if (r.type === 'public') b.public += r.n; else if (r.type === 'private') b.private += r.n; else b.dm += r.n;
    }
    const activeByDay = new Map((await db.all('SELECT day, COUNT(*) AS n FROM activity_days WHERE day >= ? GROUP BY day', [dayKey(from, tz)])).map((r) => [r.day, r.n]));
    const series = [...byDay.values()].map((b) => ({ ...b, total: b.public + b.private + b.dm, active: activeByDay.get(b.day) || 0 }));
    const totals = series.reduce((a, b) => ({ public: a.public + b.public, private: a.private + b.private, dm: a.dm + b.dm }), { public: 0, private: 0, dm: 0 });

    const topChannels = await db.all(`SELECT c.id, c.name, c.archived,
        (SELECT COUNT(*) FROM channel_members cm WHERE cm.channel_id = c.id) AS members,
        COUNT(m.id) AS messages, COUNT(DISTINCT m.user_id) AS posters, MAX(m.created_at) AS "lastAt"
      FROM channels c JOIN messages m ON m.channel_id = c.id AND m.created_at >= ? AND m.system = 0 AND m.deleted = 0
      WHERE c.type = 'public' GROUP BY c.id, c.name, c.archived ORDER BY messages DESC, c.name LIMIT 10`, [from]);

    const channels = await db.get(`SELECT
      SUM(CASE WHEN type = 'public' AND archived = 0 THEN 1 ELSE 0 END) AS public,
      SUM(CASE WHEN type = 'private' AND archived = 0 THEN 1 ELSE 0 END) AS private,
      SUM(CASE WHEN type IN ('public', 'private') AND archived = 1 THEN 1 ELSE 0 END) AS archived,
      SUM(CASE WHEN type IN ('dm', 'group') THEN 1 ELSE 0 END) AS dms FROM channels`);

    const storageRow = await db.get('SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM files');
    const cats = { images: 0, video: 0, audio: 0, documents: 0, other: 0 };
    for (const r of await db.all('SELECT mime, SUM(size) AS bytes FROM files GROUP BY mime')) {
      const m = String(r.mime || '');
      const k = m.startsWith('image/') ? 'images' : m.startsWith('video/') ? 'video' : m.startsWith('audio/') ? 'audio'
        : /pdf|word|excel|sheet|presentation|powerpoint|text|csv|opendocument|rtf|msword/.test(m) ? 'documents' : 'other';
      cats[k] += r.bytes || 0;
    }
    const filesInRange = (await db.get('SELECT COUNT(*) AS n FROM files WHERE created_at >= ? AND kind = \'file\'', [from])).n;

    return {
      days, from, to: now, tz,
      members: { total: members.total || 0, full: members.full || 0, guests: members.guests || 0, admins: members.admins || 0, deactivated: members.deactivated || 0 },
      active: { last7: active7, last30: active30, online: (await rt.onlineIdsFor({ role: 'member' })).length },
      messages: { total: totals.public + totals.private + totals.dm, ...totals },
      series,
      topChannels: topChannels.map((c) => ({ id: c.id, name: c.name, archived: !!c.archived, members: c.members, messages: c.messages, posters: c.posters, lastAt: c.lastAt })),
      channels: { public: channels.public || 0, private: channels.private || 0, archived: channels.archived || 0, dms: channels.dms || 0 },
      storage: { files: storageRow.files, bytes: storageRow.bytes, byType: cats, uploadedInRange: filesInRange },
    };
  }
  kit.analytics = analytics;

  app.get('/api/admin/analytics', auth.requireAdmin, h(async (req) => {
    const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
    return analytics(days);
  }));

  app.get('/api/admin/analytics.csv', auth.requireAdmin, async (req, res) => {
    const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
    const a = await analytics(days);
    await ctx.audit(req.user.id, 'analytics.exported', { days });
    kit.sendCsv(res, `estadisticas-${days}-dias.csv`, ['dia', 'personas_activas', 'mensajes_canales_publicos', 'mensajes_canales_privados', 'mensajes_directos', 'total'],
      a.series.map((s) => [s.day, s.active, s.public, s.private, s.dm, s.total]));
  });

}

module.exports = { register };
