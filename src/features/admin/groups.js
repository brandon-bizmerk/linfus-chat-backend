// User groups (@ventas, @soporte…): name, @handle, description, members and default channels. Mentioning the group
// (<!subteam^ugr_x|@handle>) notifies its active members. Guests never see user groups.
const HANDLE_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const RESERVED = new Set(['channel', 'here', 'everyone', 'all', 'todos', 'canal', 'aqui', 'aquí', 'bizmerk', 'bizmerkbot', 'admin', 'admins', 'owner', 'owners']);
const MAX_GROUPS = 1000;
const MAX_DEFAULT_CHANNELS = 100;
const MAX_MEMBERS = 5000;

function slugify(s) {
  return String(s || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').replace(/-+$/, '').slice(0, 40);
}

async function register(ctx, kit) {
  const { app, db, auth, access, rt, views, conversations, mentions, audit, util } = ctx;
  const { h, bad, forbid, notFound, policies, cleanLine } = kit;

  const canManage = (u) => !!u && !access.isGuest(u) && policies.allows(policies.get().userGroups.manage, u);

  async function groupViews(rows) {
    if (!rows.length) return [];
    const ids = JSON.stringify(rows.map((g) => g.id));
    const members = new Map(rows.map((g) => [g.id, []]));
    for (const r of await db.all(`SELECT m.group_id, m.user_id FROM user_group_members m JOIN users u ON u.id = m.user_id
      WHERE m.group_id IN (SELECT value FROM bz_each(?)) AND u.deactivated = 0 ORDER BY m.added_at`, [ids])) members.get(r.group_id)?.push(r.user_id);
    const channels = new Map(rows.map((g) => [g.id, []]));
    for (const r of await db.all('SELECT group_id, channel_id FROM user_group_channels WHERE group_id IN (SELECT value FROM bz_each(?))', [ids])) channels.get(r.group_id)?.push(r.channel_id);
    return rows.map((g) => ({
      id: g.id, handle: g.handle, name: g.name, description: g.description || '', memberIds: members.get(g.id) || [],
      memberCount: (members.get(g.id) || []).length, channelIds: channels.get(g.id) || [], disabled: !!g.disabled_at,
      createdBy: g.created_by, createdAt: g.created_at, updatedAt: g.updated_at,
    }));
  }
  const getGroup = (id) => db.get('SELECT * FROM user_groups WHERE id = ?', [String(id || '')]);
  const groupView = async (id) => (await groupViews([await getGroup(id)].filter(Boolean)))[0] || null;
  // Channel ids a viewer may know about (private default channels are hidden from non-members).
  async function forViewer(g, viewer) {
    if (!g) return g;
    const channelIds = [];
    for (const cid of g.channelIds) if (await access.canSeeChannel(viewer, cid)) channelIds.push(cid);
    return { ...g, channelIds };
  }
  async function activeGroups(viewer) {
    if (access.isGuest(viewer)) return [];
    const out = [];
    for (const g of await groupViews(await db.all('SELECT * FROM user_groups WHERE disabled_at IS NULL ORDER BY handle'))) out.push(await forViewer(g, viewer));
    return out;
  }

  // Realtime: non-guests get fresh group views (per-user channel filtering).
  async function groupsChanged(ids) {
    for (const id of [].concat(ids)) {
      const g = await groupView(id);
      if (!g) continue;
      const online = (await db.all("SELECT id FROM users WHERE role <> 'guest' AND deactivated = 0 AND is_bot = 0")).map((r) => r.id).filter((uid) => rt.isOnline(uid));
      for (const uid of online) {
        const u = await access.getUser(uid);
        if (u) rt.toUser(uid, 'usergroup:updated', await forViewer(g, u));
      }
    }
  }
  kit.groupsChanged = groupsChanged;

  // Mentions: <!subteam^ugr_x> -> active, non-guest members of an enabled group.
  mentions.registerGroupResolver(async (groupId) => (await db.all(`SELECT m.user_id FROM user_group_members m JOIN user_groups g ON g.id = m.group_id
    JOIN users u ON u.id = m.user_id WHERE g.id = ? AND g.disabled_at IS NULL AND u.deactivated = 0 AND u.role <> 'guest'`, [groupId])).map((r) => r.user_id));

  views.extendBootstrap(async (user, payload) => { payload.userGroups = await activeGroups(user); payload.canManageUserGroups = canManage(user); });

  // ---------- validation ----------
  async function checkHandle(handle, exceptId = null) {
    if (!HANDLE_RE.test(handle)) throw bad('El identificador solo puede tener letras minúsculas, números, puntos, guiones y guiones bajos (máximo 40)', 'handle_invalid');
    if (RESERVED.has(handle)) throw bad('Ese identificador está reservado', 'handle_reserved');
    const taken = await db.get('SELECT id FROM user_groups WHERE lower(handle) = lower(?) AND id <> ?', [handle, exceptId || '']);
    if (taken) throw bad(`Ya existe un grupo con el identificador @${handle}`, 'handle_taken');
  }
  async function memberIdsFrom(list) {
    const ids = [...new Set((Array.isArray(list) ? list : []).map(String))].slice(0, MAX_MEMBERS);
    if (!ids.length) return [];
    const ok = (await db.all("SELECT id FROM users WHERE id IN (SELECT value FROM bz_each(?)) AND is_bot = 0 AND deactivated = 0 AND role <> 'guest'", [JSON.stringify(ids)])).map((r) => r.id);
    if (ok.length !== ids.length) throw bad('Los invitados y las cuentas desactivadas no pueden estar en grupos de usuarios', 'bad_members');
    return ok;
  }
  async function channelIdsFrom(list, actor) {
    const ids = [...new Set((Array.isArray(list) ? list : []).map(String))];
    if (ids.length > MAX_DEFAULT_CHANNELS) throw bad(`Máximo ${MAX_DEFAULT_CHANNELS} canales predeterminados`, 'too_many');
    const out = [];
    for (const cid of ids) {
      const c = await access.getChannel(cid);
      if (c && (c.type === 'public' || (c.type === 'private' && (await access.isMember(actor, c)))) && !c.archived) out.push(cid);
    }
    return out;
  }

  // Add people to the group's default channels (private ones only when the acting person is a member).
  async function joinChannels(groupId, userIds, actor, channelIds = null) {
    const ids = channelIds || (await db.all('SELECT channel_id FROM user_group_channels WHERE group_id = ?', [groupId])).map((r) => r.channel_id);
    let skipped = 0;
    for (const cid of ids) {
      const c = await access.getChannel(cid);
      if (!c || c.archived) continue;
      if (c.type === 'private' && !(await access.isMember(actor, c))) { skipped++; continue; }
      if (c.type !== 'public' && c.type !== 'private') continue;
      try { await conversations.addMembers(c, userIds, { actorId: actor.id }); } catch (e) { if (!e.expose) throw e; skipped++; }
    }
    return skipped;
  }

  // ---------- routes ----------
  app.get('/api/usergroups', auth.requireAuth, h(async (req) => {
    if (access.isGuest(req.user)) throw forbid('Los invitados no pueden ver los grupos de usuarios');
    const all = req.query.all === '1' && canManage(req.user);
    const rows = await db.all(`SELECT * FROM user_groups ${all ? '' : 'WHERE disabled_at IS NULL'} ORDER BY disabled_at IS NOT NULL, handle`);
    const groups = [];
    for (const g of await groupViews(rows)) groups.push(await forViewer(g, req.user));
    return { groups, canManage: canManage(req.user) };
  }));

  app.get('/api/usergroups/:id', auth.requireAuth, h(async (req) => {
    if (access.isGuest(req.user)) throw notFound('Este grupo de usuarios no está disponible');
    const g = await groupView(req.params.id);
    if (!g || (g.disabled && !canManage(req.user))) throw notFound('Este grupo de usuarios no está disponible');
    return { group: await forViewer(g, req.user), canManage: canManage(req.user) };
  }));

  app.post('/api/usergroups', auth.requireAuth, h(async (req) => {
    const actor = req.user;
    if (!canManage(actor)) throw forbid('No tienes permiso para crear grupos de usuarios');
    if ((await db.get('SELECT COUNT(*) AS n FROM user_groups')).n >= MAX_GROUPS) throw bad('Llegaste al máximo de grupos de usuarios', 'limit');
    const b = req.body || {};
    const name = cleanLine(b.name, 80);
    if (!name) throw bad('Escribe un nombre para el grupo', 'bad_name');
    const handle = String(b.handle || slugify(name)).trim().replace(/^@/, '').toLowerCase();
    await checkHandle(handle);
    const memberIds = await memberIdsFrom(b.memberIds);
    const channelIds = await channelIdsFrom(b.channelIds, actor);
    const id = util.newId('ugr');
    const now = Date.now();
    await db.tx(async () => {
      // limit and @handle checked inside the (serialised) transaction so two creations cannot both pass
      if ((await db.get('SELECT COUNT(*) AS n FROM user_groups')).n >= MAX_GROUPS) throw bad('Llegaste al máximo de grupos de usuarios', 'limit');
      await checkHandle(handle);
      await db.run('INSERT INTO user_groups (id, handle, name, description, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, handle, name, kit.cleanText(b.description, 250), actor.id, now, now]);
      for (const uid of memberIds) await db.run('INSERT INTO user_group_members (group_id, user_id, added_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [id, uid, now]);
      for (const cid of channelIds) await db.run('INSERT INTO user_group_channels (group_id, channel_id) VALUES (?, ?) ON CONFLICT DO NOTHING', [id, cid]);
    });
    const skipped = memberIds.length ? await joinChannels(id, memberIds, actor) : 0;
    await audit(actor.id, 'usergroup.created', { groupId: id, handle, members: memberIds.length });
    await groupsChanged(id);
    return { ok: true, group: await forViewer(await groupView(id), actor), skippedChannels: skipped };
  }));

  app.patch('/api/usergroups/:id', auth.requireAuth, h(async (req) => {
    const actor = req.user;
    if (!canManage(actor)) throw forbid('No tienes permiso para editar grupos de usuarios');
    const g = await getGroup(req.params.id);
    if (!g) throw notFound('Ese grupo no existe');
    const b = req.body || {};
    const sets = []; const params = [];
    let newHandle = null;
    if (b.name !== undefined) { const n = cleanLine(b.name, 80); if (!n) throw bad('Escribe un nombre para el grupo', 'bad_name'); sets.push('name = ?'); params.push(n); }
    if (b.handle !== undefined) {
      const hd = String(b.handle || '').trim().replace(/^@/, '').toLowerCase();
      if (hd !== g.handle) { await checkHandle(hd, g.id); newHandle = hd; sets.push('handle = ?'); params.push(hd); }
    }
    if (b.description !== undefined) { sets.push('description = ?'); params.push(kit.cleanText(b.description, 250)); }
    const added = []; const newChannels = [];
    const before = new Set((await db.all('SELECT user_id FROM user_group_members WHERE group_id = ?', [g.id])).map((r) => r.user_id));
    const beforeCh = new Set((await db.all('SELECT channel_id FROM user_group_channels WHERE group_id = ?', [g.id])).map((r) => r.channel_id));
    const now = Date.now();
    let memberIds = null; let channelIds = null;
    if (b.memberIds !== undefined) memberIds = await memberIdsFrom(b.memberIds);
    if (b.channelIds !== undefined) {
      // private channels the actor can't see stay as they are
      const hidden = [];
      for (const cid of beforeCh) if (!(await access.canSeeChannel(actor, cid))) hidden.push(cid);
      channelIds = [...new Set([...(await channelIdsFrom(b.channelIds, actor)), ...hidden])];
    }
    await db.tx(async () => {
      if (newHandle) await checkHandle(newHandle, g.id); // re-check inside the serialised transaction
      if (sets.length) await db.run(`UPDATE user_groups SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`, [...params, now, g.id]);
      if (memberIds) {
        const want = new Set(memberIds);
        for (const uid of before) if (!want.has(uid)) await db.run('DELETE FROM user_group_members WHERE group_id = ? AND user_id = ?', [g.id, uid]);
        for (const uid of memberIds) if (!before.has(uid)) { await db.run('INSERT INTO user_group_members (group_id, user_id, added_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [g.id, uid, now]); added.push(uid); }
      }
      if (channelIds) {
        const want = new Set(channelIds);
        for (const cid of beforeCh) if (!want.has(cid)) await db.run('DELETE FROM user_group_channels WHERE group_id = ? AND channel_id = ?', [g.id, cid]);
        for (const cid of channelIds) if (!beforeCh.has(cid)) { await db.run('INSERT INTO user_group_channels (group_id, channel_id) VALUES (?, ?) ON CONFLICT DO NOTHING', [g.id, cid]); newChannels.push(cid); }
      }
      if (memberIds || channelIds) await db.run('UPDATE user_groups SET updated_at = ? WHERE id = ?', [now, g.id]);
    });
    let skipped = 0;
    if (added.length) skipped += await joinChannels(g.id, added, actor);
    const existing = [...before].filter((uid) => !added.includes(uid) && (!memberIds || memberIds.includes(uid)));
    if (newChannels.length && existing.length) skipped += await joinChannels(g.id, existing, actor, newChannels);
    await audit(actor.id, 'usergroup.updated', { groupId: g.id, handle: b.handle || g.handle, added: added.length });
    await groupsChanged(g.id);
    return { ok: true, group: await forViewer(await groupView(g.id), actor), skippedChannels: skipped };
  }));

  const setDisabled = (disabled) => h(async (req) => {
    const actor = req.user;
    if (!canManage(actor)) throw forbid('No tienes permiso para editar grupos de usuarios');
    const g = await getGroup(req.params.id);
    if (!g) throw notFound('Ese grupo no existe');
    await db.run('UPDATE user_groups SET disabled_at = ?, updated_at = ? WHERE id = ?', [disabled ? Date.now() : null, Date.now(), g.id]);
    await audit(actor.id, disabled ? 'usergroup.disabled' : 'usergroup.enabled', { groupId: g.id, handle: g.handle });
    await groupsChanged(g.id);
    return { ok: true, group: await forViewer(await groupView(g.id), actor) };
  });
  app.post('/api/usergroups/:id/disable', auth.requireAuth, setDisabled(true));
  app.post('/api/usergroups/:id/enable', auth.requireAuth, setDisabled(false));

  // Archived / deleted channels stop being default channels of groups.
  ctx.bus.on('channel.updated', async ({ channel }) => {
    const c = channel && (await access.getChannel(channel.id));
    if (c && c.archived) {
      const gone = await db.run('DELETE FROM user_group_channels WHERE channel_id = ? RETURNING group_id', [c.id]);
      const groups = (gone.rows || []).map((r) => r.group_id);
      if (groups.length) await groupsChanged(groups);
    }
  });
}

module.exports = { register, slugify, HANDLE_RE };
