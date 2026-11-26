// Administración > Miembros: list/filter people, change account type (incl. transfer of ownership), deactivate /
// reactivate, guest expiration date, sign out of every device, password reset links, CSV export.
const ROLES = ['owner', 'admin', 'member', 'guest'];
const ROLE_LABEL = { owner: 'Propietario', admin: 'Administrador', member: 'Miembro', guest: 'Invitado' };

async function register(ctx, kit) {
  const { app, db, auth, access, rt, bus, views, conversations, jobs, audit, on } = ctx;
  const { h, bad, forbid, notFound, sendCsv } = kit;

  // ---------- rules ----------
  // Owners manage everyone except other owners; admins manage members and guests (and may promote to admin).
  function checkManage(actor, target) {
    if (!access.isAdmin(actor)) throw forbid('Solo los administradores pueden hacer esto');
    if (!target || target.is_bot) throw notFound('Esa persona no existe');
    if (target.id === actor.id) throw forbid('No puedes cambiar tu propia cuenta desde aquí');
    if (target.role === 'owner') throw forbid('Nadie puede modificar la cuenta del propietario');
    if (target.role === 'admin' && !access.isOwner(actor)) throw forbid('Solo el propietario puede modificar a otros administradores');
  }

  const lastActive = async (ids) => {
    const m = new Map();
    if (!ids.length) return m;
    for (const r of await db.all(`SELECT user_id, MAX(last_seen_at) AS t FROM sessions WHERE user_id IN (SELECT value FROM bz_each(?)) GROUP BY user_id`, [JSON.stringify(ids)])) m.set(r.user_id, r.t);
    for (const r of await db.all(`SELECT user_id, MAX(last_seen_at) AS t FROM activity_days WHERE user_id IN (SELECT value FROM bz_each(?)) GROUP BY user_id`, [JSON.stringify(ids)])) {
      m.set(r.user_id, Math.max(m.get(r.user_id) || 0, r.t));
    }
    return m;
  };

  async function memberRows(viewer, { q = '', role = '', status = 'active' } = {}) {
    const where = ['1 = 1']; const params = [];
    if (role === 'bot') where.push('is_bot = 1');
    else {
      where.push('is_bot = 0');
      if (ROLES.includes(role)) { where.push('role = ?'); params.push(role); }
    }
    if (status === 'active') where.push('deactivated = 0');
    else if (status === 'deactivated') where.push('deactivated = 1');
    const needle = String(q || '').trim().toLowerCase().slice(0, 80);
    if (needle) {
      where.push("(lower(name) LIKE ? ESCAPE '\\' OR lower(display_name) LIKE ? ESCAPE '\\' OR lower(email) LIKE ? ESCAPE '\\' OR lower(company) LIKE ? ESCAPE '\\')");
      const like = `%${needle.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      params.push(like, like, like, like);
    }
    const rows = await db.all(`SELECT ${access.USER_COLS} FROM users WHERE ${where.join(' AND ')} ORDER BY deactivated, lower(name) LIMIT 2000`, params);
    const la = await lastActive(rows.map((r) => r.id));
    const sessions = new Map((await db.all('SELECT user_id, COUNT(*) AS n FROM sessions GROUP BY user_id')).map((r) => [r.user_id, r.n]));
    const channels = new Map((await db.all(`SELECT cm.user_id, COUNT(*) AS n FROM channel_members cm JOIN channels c ON c.id = cm.channel_id
      WHERE c.type IN ('public', 'private') AND c.archived = 0 GROUP BY cm.user_id`)).map((r) => [r.user_id, r.n]));
    return rows.map((u) => ({
      ...views.publicUser(u, viewer),
      email: u.is_bot ? '' : u.email,
      guestExpiresAt: u.guest_expires_at || null,
      lastActiveAt: la.get(u.id) || null,
      sessions: sessions.get(u.id) || 0,
      channelCount: channels.get(u.id) || 0,
      online: rt.isOnline(u.id),
    }));
  }

  app.get('/api/admin/members', auth.requireAdmin, h(async (req) => {
    const counts = await db.get(`SELECT
      SUM(CASE WHEN is_bot = 0 AND deactivated = 0 THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN is_bot = 0 AND deactivated = 1 THEN 1 ELSE 0 END) AS deactivated,
      SUM(CASE WHEN is_bot = 0 AND deactivated = 0 AND role = 'guest' THEN 1 ELSE 0 END) AS guests,
      SUM(CASE WHEN is_bot = 0 AND deactivated = 0 AND role IN ('owner', 'admin') THEN 1 ELSE 0 END) AS admins,
      SUM(CASE WHEN is_bot = 1 THEN 1 ELSE 0 END) AS bots FROM users`);
    return { members: await memberRows(req.user, req.query), counts };
  }));

  app.get('/api/admin/members.csv', auth.requireAdmin, async (req, res) => {
    const rows = await memberRows(req.user, { ...req.query, status: req.query.status || 'all' });
    const iso = (t) => (t ? new Date(t).toISOString() : '');
    await audit(req.user.id, 'members.exported', { count: rows.length });
    sendCsv(res, 'miembros-bizmerk.csv',
      ['id', 'nombre_completo', 'nombre_visible', 'correo', 'tipo_de_cuenta', 'estado', 'empresa', 'cargo', 'se_unio', 'ultima_actividad', 'invitado_vence'],
      rows.map((u) => [u.id, u.name, u.displayName, u.email, ROLE_LABEL[u.role] || u.role, u.deactivated ? 'Desactivada' : 'Activa', u.company, u.title,
        iso(u.createdAt), iso(u.lastActiveAt), iso(u.guestExpiresAt)]));
  });

  // ---------- role change / deactivate / guest expiry ----------
  async function scheduleGuestExpiry(u) {
    const key = `admin.guestExpiry:${u.id}`;
    if (u.role === 'guest' && u.guest_expires_at && !u.deactivated) await jobs.schedule('admin.guestExpiry', u.guest_expires_at, { userId: u.id }, { dedupeKey: key });
    else await jobs.cancel(key);
  }
  jobs.define('admin.guestExpiry', async ({ userId }) => {
    const u = await access.getUser(userId);
    if (!u || u.role !== 'guest' || !u.guest_expires_at || u.guest_expires_at > Date.now()) return;
    rt.disconnectUser(u.id);
    await rt.userChanged(u.id);
    await audit(null, 'member.guest_expired', { userId: u.id });
  });

  async function removeFromGroups(userId) {
    const gone = await db.run('DELETE FROM user_group_members WHERE user_id = ? RETURNING group_id', [userId]);
    const groups = (gone.rows || []).map((r) => r.group_id);
    if (!groups.length) return [];
    if (kit.groupsChanged) await kit.groupsChanged(groups);
    return groups;
  }
  kit.removeFromGroups = removeFromGroups;

  const joinDefaults = async (userId, actorId) => {
    for (const c of await db.all("SELECT * FROM channels WHERE is_default = 1 AND archived = 0 AND type = 'public'")) {
      try { await conversations.addMembers(c, [userId], { actorId, silent: false }); } catch (e) { if (!e.expose) throw e; }
    }
  };

  /**
   * updateMember(actor, targetId, {role?, deactivated?, guestExpiresAt?, keepChannelIds?})
   * keepChannelIds: when turning a member into a guest, the channels they keep (all others are left silently).
   */
  async function updateMember(actor, targetId, d = {}) {
    const t = await access.getUser(String(targetId || ''));
    checkManage(actor, t);
    const changes = {};
    const from = t.role;
    if (d.role !== undefined && d.role !== null && d.role !== t.role) {
      if (!['admin', 'member', 'guest'].includes(d.role)) throw bad('Tipo de cuenta inválido', 'bad_role');
      changes.role = d.role;
    }
    if (d.deactivated !== undefined && !!d.deactivated !== !!t.deactivated) changes.deactivated = !!d.deactivated;
    let expires;
    if (d.guestExpiresAt !== undefined) {
      expires = d.guestExpiresAt === null || d.guestExpiresAt === '' || d.guestExpiresAt === 0 ? null : Number(d.guestExpiresAt);
      if (expires !== null && (!Number.isFinite(expires) || expires < Date.now() - 60e3)) throw bad('Elige una fecha de vencimiento futura', 'bad_expiry');
      if ((changes.role || t.role) !== 'guest') expires = null;
      if (expires !== (t.guest_expires_at || null)) changes.guestExpiresAt = expires;
    }
    if ((changes.role || t.role) !== 'guest' && t.guest_expires_at && changes.role) changes.guestExpiresAt = null;
    if (!Object.keys(changes).length) return { ok: true, changed: false };

    let keep = null;
    if (changes.role === 'guest') {
      // Clients never stay in #general / default channels (the guests feature drops them); guestType 'single' keeps exactly one.
      const guestType = d.guestType === undefined || d.guestType === null ? 'multi' : d.guestType;
      if (!['multi', 'single'].includes(guestType)) throw bad('Tipo de invitado inválido', 'bad_guest_type');
      if (Array.isArray(d.keepChannelIds)) {
        keep = new Set(d.keepChannelIds.map(String));
        const mine = await db.all("SELECT c.id, c.is_default FROM channels c JOIN channel_members m ON m.channel_id = c.id WHERE m.user_id = ? AND c.type IN ('public', 'private')", [t.id]);
        if (mine.some((c) => c.is_default && keep.has(c.id))) throw bad('Los invitados no pueden estar en #general ni en los canales predeterminados', 'guest_not_allowed_in_default');
        const kept = mine.filter((c) => keep.has(c.id));
        if (!kept.length) throw bad('Elige al menos un canal que conservará como invitado', 'no_channels');
        if (guestType === 'single' && kept.length !== 1) throw bad('Un invitado de un solo canal debe tener exactamente un canal', 'single_channel_guest_requires_one_channel');
      } else if (guestType === 'single') {
        throw bad('Elige el canal que conservará como invitado de un solo canal', 'single_channel_guest_requires_one_channel');
      }
      changes.guestType = guestType;
    }

    await db.tx(async () => {
      if (changes.role) await db.run('UPDATE users SET role = ? WHERE id = ?', [changes.role, t.id]);
      if (changes.deactivated !== undefined) await db.run('UPDATE users SET deactivated = ? WHERE id = ?', [changes.deactivated ? 1 : 0, t.id]);
      if (changes.guestExpiresAt !== undefined) await db.run('UPDATE users SET guest_expires_at = ? WHERE id = ?', [changes.guestExpiresAt, t.id]);
      if (changes.deactivated) await auth.revokeSessions(t.id); // in the same transaction: no session survives a deactivation
    });

    if (changes.deactivated) { rt.disconnectUser(t.id); await removeFromGroups(t.id); }
    if (changes.role === 'guest') {
      await removeFromGroups(t.id);
      if (keep) {
        const leave = (await db.all("SELECT c.* FROM channels c JOIN channel_members m ON m.channel_id = c.id WHERE m.user_id = ? AND c.type IN ('public', 'private')", [t.id]))
          .filter((c) => !keep.has(c.id));
        for (const c of leave) await conversations.removeMember(c, t.id, { actorId: actor.id, silent: true });
      }
    }
    if (from === 'guest' && changes.role && changes.role !== 'guest') await joinDefaults(t.id, actor.id);
    if (changes.deactivated === false && t.role !== 'guest') await joinDefaults(t.id, actor.id);

    const fresh = await access.getUser(t.id);
    await scheduleGuestExpiry(fresh);
    if (changes.role || changes.deactivated !== undefined) { await rt.syncRooms(t.id); await rt.sendChannels(t.id); rt.refreshUsers('*'); }
    await rt.userChanged(t.id);
    if (changes.guestExpiresAt !== undefined && fresh.guest_expires_at && fresh.guest_expires_at <= Date.now()) rt.disconnectUser(t.id);

    if (changes.role) await audit(actor.id, 'member.role_changed', { userId: t.id, from, to: changes.role });
    if (changes.deactivated === true) await audit(actor.id, 'member.deactivated', { userId: t.id });
    if (changes.deactivated === false) await audit(actor.id, 'member.reactivated', { userId: t.id });
    if (changes.guestExpiresAt !== undefined) await audit(actor.id, 'member.guest_expiry_changed', { userId: t.id, expiresAt: changes.guestExpiresAt });
    await bus.emit('user.updated', { user: fresh, changes, actorId: actor.id });
    if (changes.role) rt.toUser(t.id, 'workspace:role_changed', { role: changes.role });
    return { ok: true, changed: true, user: views.publicUser(fresh, actor) };
  }
  kit.updateMember = updateMember;

  // Legacy socket event (kept): admin:users {userId, role?, deactivated?, guestExpiresAt?, keepChannelIds?}
  on('admin:users', (user, d) => updateMember(user, d.userId, d));

  app.post('/api/admin/members/:id', auth.requireAdmin, h((req) => updateMember(req.user, req.params.id, req.body || {})));

  // Sign the person out of every device.
  app.post('/api/admin/members/:id/revoke-sessions', auth.requireAdmin, h(async (req) => {
    const t = await access.getUser(String(req.params.id));
    checkManage(req.user, t);
    const n = (await db.run('DELETE FROM sessions WHERE user_id = ?', [t.id])).changes;
    rt.disconnectUser(t.id);
    await audit(req.user.id, 'user.sessions_reset_by_admin', { userId: t.id, count: n });
    return { ok: true, count: n };
  }));

  // Transfer ownership: the owner (confirming with their password) hands the workspace to an active full member/admin
  // and becomes an admin.
  app.post('/api/admin/transfer-ownership', auth.requireAuth, h(async (req) => {
    const actor = req.user;
    if (!access.isOwner(actor)) throw forbid('Solo el propietario puede transferir la propiedad del espacio');
    const b = req.body || {};
    if (!(await auth.verifyPassword(actor.id, String(b.password || '')))) throw bad('La contraseña no es correcta', 'bad_password');
    const t = await access.getUser(String(b.userId || ''));
    if (!t || t.is_bot || t.id === actor.id || !access.isActive(t) || !['admin', 'member'].includes(t.role)) {
      throw bad('Elige a un miembro activo del equipo (no un invitado)', 'bad_target');
    }
    await db.tx(async () => {
      // the actor must still be the owner when the transaction runs (two transfers at once cannot both apply)
      const still = await db.get("SELECT 1 AS x FROM users WHERE id = ? AND role = 'owner'", [actor.id]);
      if (!still) throw forbid('Solo el propietario puede transferir la propiedad del espacio');
      await db.run("UPDATE users SET role = 'owner' WHERE id = ?", [t.id]);
      await db.run("UPDATE users SET role = 'admin' WHERE id = ?", [actor.id]);
    });
    for (const id of [t.id, actor.id]) { await rt.userChanged(id); rt.toUser(id, 'workspace:role_changed', { role: (await access.getUser(id)).role }); }
    await audit(actor.id, 'workspace.ownership_transferred', { from: actor.id, to: t.id });
    await bus.emit('user.updated', { user: await access.getUser(t.id), changes: { role: 'owner' }, actorId: actor.id });
    await bus.emit('user.updated', { user: await access.getUser(actor.id), changes: { role: 'admin' }, actorId: actor.id });
    return { ok: true };
  }));

  // Keep guest-expiry jobs in sync at start (e.g. dates imported from the legacy MVP).
  for (const u of await db.all("SELECT id, role, guest_expires_at, deactivated FROM users WHERE role = 'guest' AND guest_expires_at IS NOT NULL AND guest_expires_at > ?", [Date.now()])) {
    await scheduleGuestExpiry(u);
  }
}

module.exports = { register, ROLE_LABEL };
