// Registro de auditoría: viewer with filters (actor, category/action, dates) + CSV. Private conversations are
// redacted for admins who are not in them (owners see everything). Also records deletions and exports.
const CATEGORIES = {
  auth: ['auth.', 'password.'],
  invites: ['invite.'],
  members: ['member.', 'user.', 'members.', 'workspace.ownership'],
  channels: ['channel.', 'group.'],
  messages: ['message.', 'retention.'],
  settings: ['workspace.settings', 'workspace.logo', 'workspace.default', 'workspace.setup', 'profile_field.', 'usergroup.'],
  exports: ['export.', 'analytics.exported', 'audit.exported', 'members.exported'],
};

async function register(ctx, kit) {
  const { app, db, auth, access, bus, audit, util } = ctx;
  const { h, bad, sendCsv } = kit;

  // Deletions: every deleted message (who deleted what, never the content) and deleted files.
  bus.on('message.deleted', async ({ message, previous, user, channel }) => {
    if (!message || !channel) return;
    await audit(user ? user.id : null, previous && user && previous.userId && previous.userId !== user.id ? 'message.deleted_by_admin' : 'message.deleted',
      { channelId: channel.id, messageId: message.id, authorId: previous ? previous.userId : message.userId });
  });

  function buildWhere(q) {
    const where = ['1 = 1']; const params = [];
    if (q.actor) { where.push('actor_id = ?'); params.push(String(q.actor)); }
    if (q.category && CATEGORIES[q.category]) {
      where.push(`(${CATEGORIES[q.category].map(() => 'action LIKE ?').join(' OR ')})`);
      params.push(...CATEGORIES[q.category].map((p) => `${p}%`));
    }
    if (q.action) { where.push('action = ?'); params.push(String(q.action).slice(0, 80)); }
    const from = Number(q.from); const to = Number(q.to);
    if (Number.isFinite(from) && from > 0) { where.push('created_at >= ?'); params.push(from); }
    if (Number.isFinite(to) && to > 0) { where.push('created_at <= ?'); params.push(to); }
    if (q.target) { where.push("(meta ILIKE ? ESCAPE '\\')"); params.push(`%${String(q.target).slice(0, 60).replace(/[\\%_]/g, (c) => `\\${c}`)}%`); }
    return { where: where.join(' AND '), params };
  }

  // caches the lookups (promises) for one page / export
  const nameCache = () => {
    const users = new Map();
    const chans = new Map();
    return {
      user: async (id) => { if (!id) return null; if (!users.has(id)) users.set(id, access.getUser(id)); return users.get(id); }, // await-ok: promise cache, returned and awaited by the caller
      channel: async (id) => { if (!id) return null; if (!chans.has(id)) chans.set(id, access.getChannel(id)); return chans.get(id); }, // await-ok: promise cache, returned and awaited by the caller
    };
  };

  async function present(row, viewer, cache) {
    const meta = util.parseJson(row.meta, {}) || {};
    const owner = access.isOwner(viewer);
    let target = null;
    if (meta.channelId) {
      const c = await cache.channel(meta.channelId);
      const hidden = c && c.type !== 'public' && !owner && !(await access.isMember(viewer, c));
      if (hidden) {
        for (const k of ['name', 'from', 'to', 'topic', 'description']) delete meta[k];
        target = { type: 'channel', id: null, label: c.type === 'private' ? 'Canal privado' : 'Conversación privada' };
      } else if (c) {
        target = { type: 'channel', id: c.id, label: c.type === 'dm' || c.type === 'group' ? 'Mensaje directo' : `#${c.name}`, private: c.type !== 'public' };
      } else if (!owner && meta.type && meta.type !== 'public') { // a deleted private conversation keeps its name hidden
        for (const k of ['name', 'from', 'to', 'topic', 'description']) delete meta[k];
        target = { type: 'channel', id: null, label: meta.type === 'private' ? 'Canal privado eliminado' : 'Conversación privada' };
      } else target = { type: 'channel', id: null, label: meta.name ? `#${meta.name}` : 'Canal eliminado' };
    } else if (meta.userId) {
      const u = await cache.user(meta.userId);
      target = { type: 'user', id: meta.userId, label: u ? u.name : 'Persona eliminada' };
    } else if (meta.groupId) {
      target = { type: 'usergroup', id: meta.groupId, label: meta.handle ? `@${meta.handle}` : 'Grupo de usuarios' };
    }
    const a = await cache.user(row.actor_id);
    const ip = typeof meta.ip === 'string' ? meta.ip : '';
    delete meta.ip;
    const ua = typeof meta.ua === 'string' ? meta.ua : '';
    delete meta.ua;
    return {
      id: row.id, at: row.created_at, action: row.action,
      actor: row.actor_id ? { id: row.actor_id, name: a ? a.name : 'Persona eliminada', avatarUrl: a && a.avatar_file_id ? `/files/${a.avatar_file_id}` : null, isBot: !!(a && a.is_bot) } : null,
      target, ip, userAgent: ua, meta,
    };
  }

  // The "target" search runs on the stored meta; for non-owners a row only matches on what they may see after
  // redaction (otherwise searching a private channel's name would reveal that it exists).
  const visibleMatch = (q, viewer) => {
    const needle = q.target ? String(q.target).slice(0, 60).toLowerCase() : '';
    if (!needle || access.isOwner(viewer)) return () => true;
    return (e) => `${e.target ? e.target.label : ''} ${JSON.stringify(e.meta)}`.toLowerCase().includes(needle);
  };

  const viewed = new Map(); // viewerId -> last audited view (1 per hour)
  app.get('/api/admin/audit', auth.requireAdmin, h(async (req) => {
    const q = req.query || {};
    const { where, params } = buildWhere(q);
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
    let cursor = '';
    if (q.before) {
      const [t, id] = String(q.before).split('|');
      if (!/^\d+$/.test(t || '')) throw bad('Cursor inválido');
      cursor = ' AND (created_at < ? OR (created_at = ? AND id < ?))';
      params.push(Number(t), Number(t), String(id || ''));
    }
    const rows = await db.all(`SELECT * FROM audit_log WHERE ${where}${cursor} ORDER BY created_at DESC, id DESC LIMIT ?`, [...params, limit + 1]);
    const more = rows.length > limit;
    const cache = nameCache();
    const page = [];
    for (const r of rows.slice(0, limit)) page.push(await present(r, req.user, cache));
    const events = page.filter(visibleMatch(q, req.user));
    if ((viewed.get(req.user.id) || 0) < Date.now() - 36e5) { viewed.set(req.user.id, Date.now()); await audit(req.user.id, 'audit.viewed', {}); }
    const last = page[page.length - 1];
    return { events, hasMore: more, next: more && last ? `${last.at}|${last.id}` : null };
  }));

  app.get('/api/admin/audit/actions', auth.requireAdmin, h(async () => ({
    actions: (await db.all('SELECT action, COUNT(*) AS n FROM audit_log GROUP BY action ORDER BY action')).map((r) => ({ action: r.action, count: r.n })),
    categories: Object.keys(CATEGORIES),
  })));

  app.get('/api/admin/audit.csv', auth.requireAdmin, async (req, res) => {
    const { where, params } = buildWhere(req.query || {});
    const rows = await db.all(`SELECT * FROM audit_log WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT 100000`, params);
    const cache = nameCache();
    const all = [];
    for (const r of rows) all.push(await present(r, req.user, cache));
    const events = all.filter(visibleMatch(req.query || {}, req.user));
    await audit(req.user.id, 'audit.exported', { count: events.length });
    sendCsv(res, 'registro-de-auditoria.csv', ['fecha', 'accion', 'actor_id', 'actor', 'objetivo', 'ip', 'navegador', 'detalles'],
      events.map((e) => {
        return [new Date(e.at).toISOString(), e.action, e.actor ? e.actor.id : '', e.actor ? e.actor.name : 'Sistema', e.target ? e.target.label : '', e.ip, e.userAgent, JSON.stringify(e.meta)];
      }));
  });
}

module.exports = { register, CATEGORIES };
