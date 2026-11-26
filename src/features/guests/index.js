// Feature #09 — Clientes (invitados), organizaciones externas, canales compartidos y privacidad.
//
// Guests (users.role = 'guest') are the company's clients. They come in two kinds, like Slack:
//   · Invitado multicanal (guest_type 'multi') — only the channels they are added to.
//   · Invitado de un solo canal (guest_type 'single') — exactly one channel.
// Every guest can belong to a client organization (external_orgs, users.org_id) shown as "Cliente · ACME".
// Channels with guests (or linked orgs) are "Canales compartidos"; each has a policy for externals (post / upload)
// and an org can be revoked from a channel in one click (all its guests are removed). Guest accounts may expire
// (jobs 'guests.expire' + 'guests.expiry_warning'). Privacy itself lives in src/core/access.js; this module adds the
// guest-specific rules through core hooks (messages.addValidator, conversations.addGuard, views.extend*).
//
// PostgreSQL: every helper that reads the database is async. Every access check is `if (await …)` — an un-awaited
// Promise is truthy and would grant access.
const store = require('./store');

async function register(ctx) {
  const { app, db, auth, access, rt, bus, jobs, views, conversations, messages, bots, storage, audit, util, on, config } = ctx;
  const { AppError } = util;
  const h = ctx.http.handler;
  const bad = (msg, code = 'bad_request') => new AppError(msg, { status: 400, code });
  const forbid = (msg = 'No tienes permiso para hacer esto', code = 'forbidden') => new AppError(msg, { status: 403, code });
  const notFound = (msg) => new AppError(msg, { status: 404, code: 'not_found' });
  const name = (u) => conversations.displayName(u);
  const { DAY } = store;

  // ---------------------------------------------------------------- helpers
  const requireFull = (user) => { if (!user || access.isGuest(user)) throw forbid('Los invitados no pueden hacer esto'); };
  const mustBeAdmin = (user) => { if (!access.isAdmin(user)) throw forbid('Solo los administradores pueden hacer esto'); };
  const getGuest = async (id) => {
    const u = await access.getUser(String(id || ''));
    if (!u || u.is_bot || u.role !== 'guest') throw notFound('Ese invitado no existe');
    return u;
  };
  const shareableChannel = async (id) => {
    const ch = await access.getChannel(String(id || ''));
    if (!store.isShareable(ch)) throw notFound('Ese canal no existe');
    return ch;
  };
  // May `user` add guests to / share `ch` with clients? (admins always; members when allowed and in the channel)
  async function canShare(user, ch) {
    if (!user || access.isGuest(user) || !store.isShareable(ch) || ch.archived) return false;
    if (access.isAdmin(user)) return !!(await access.canSeeChannel(user, ch));
    if (!(await store.settings()).membersCanAddGuests) return false;
    return !!(await access.isMember(user, ch));
  }
  // May `user` change what externals can do / revoke clients? (admins, or whoever created the channel)
  async function canManage(user, ch) {
    if (!user || access.isGuest(user) || !store.isShareable(ch)) return false;
    if (access.isAdmin(user)) return !!(await access.canSeeChannel(user, ch));
    return ch.created_by === user.id && !!(await access.isMember(user, ch));
  }
  const orgLabel = async (u) => {
    const o = u && u.org_id ? await store.getOrg(u.org_id) : null;
    return (o && o.name) || (u && u.company) || '';
  };
  const guestTitle = async (u) => {
    const label = await orgLabel(u);
    return label ? `${name(u)} (${label})` : name(u);
  };

  function fmtDate(ts, tz) {
    try {
      return new Intl.DateTimeFormat('es-CO', { day: 'numeric', month: 'long', year: 'numeric', ...(tz ? { timeZone: tz } : {}) }).format(new Date(ts));
    } catch { return new Date(ts).toISOString().slice(0, 10); }
  }

  function onlineUserIds() {
    const io = rt.io;
    if (!io) return [];
    const ids = new Set();
    for (const [, s] of io.sockets.sockets) if (s.data && s.data.userId) ids.add(s.data.userId);
    return [...ids];
  }

  // Fresh org lists: full members get the whole list; each online guest gets only what it may see.
  async function broadcastOrgs() {
    if (!rt.io) return;
    rt.toWorkspaceMembers('guests:orgs', await store.visibleOrgs({ id: '', role: 'member' }));
    const ids = onlineUserIds();
    if (!ids.length) return;
    for (const g of await db.all(`SELECT ${access.USER_COLS} FROM users WHERE role = 'guest' AND id IN (SELECT value FROM bz_each(?))`, [JSON.stringify(ids)])) {
      rt.toUser(g.id, 'guests:orgs', await store.visibleOrgs(g));
    }
  }
  const emitChannels = async (ids) => { for (const id of new Set(ids)) await rt.emitChannel(id); };

  // System bot used for expiry notices.
  let bot = null;
  const getBot = async () => {
    if (bot && (await access.getUser(bot.id))) return bot;
    bot = await bots.ensure('bizmerk', { name: 'Bizmerk', title: 'Avisos del espacio de trabajo' });
    return bot;
  };
  async function notify(userId, text) {
    try {
      const u = await access.getUser(userId);
      if (!u || u.is_bot) return;
      const b = await getBot();
      const { channel } = await conversations.openDm(u, [b.id]);
      await bots.post(b.id, channel.id, { text });
    } catch (e) { console.error('[guests] notify', e.message); }
  }

  // ---------------------------------------------------------------- expiry
  async function scheduleExpiry(userId) {
    const u = await access.getUser(userId);
    await jobs.cancel(`guest-expire:${userId}`);
    await jobs.cancel(`guest-warn:${userId}`);
    if (!u || u.role !== 'guest' || !u.guest_expires_at) return;
    const at = u.guest_expires_at;
    await jobs.schedule('guests.expire', at, { userId, at }, { dedupeKey: `guest-expire:${userId}` });
    const row = await store.guestRow(userId);
    if (row && row.warned_at && row.warned_at >= at - 45 * DAY) return; // already warned about this date
    const { warnDays } = await store.settings();
    if (!warnDays) return;
    const warnAt = at - warnDays * DAY;
    const now = Date.now();
    if (at - now > 36e5) await jobs.schedule('guests.expiry_warning', Math.max(warnAt, now), { userId, at }, { dedupeKey: `guest-warn:${userId}` });
  }

  jobs.define('guests.expiry_warning', async ({ userId, at }) => {
    const u = await access.getUser(userId);
    if (!u || u.role !== 'guest' || u.guest_expires_at !== at || u.deactivated || at <= Date.now()) return;
    const ws = await db.getSetting('workspace', null);
    const wsName = (ws && ws.name) || config.APP_NAME;
    const row = await store.ensureGuestRow(userId);
    await db.run('UPDATE guest_accounts SET warned_at = ?, updated_at = ? WHERE user_id = ?', [at, Date.now(), userId]);
    const inviter = row.invited_by ? await access.getUser(row.invited_by) : null;
    const when = fmtDate(at, u.tz);
    await notify(u.id, `Hola ${name(u)}, tu acceso como invitado a *${wsName}* vence el *${when}*. Si necesitas más tiempo, pídele a ${inviter && access.isActive(inviter) ? name(inviter) : 'la persona que te invitó'} que lo renueve.`);
    const watchers = new Set();
    if (inviter && access.isActive(inviter) && !access.isGuest(inviter)) watchers.add(inviter.id);
    if (!watchers.size) for (const r of await db.all("SELECT id FROM users WHERE role IN ('owner','admin') AND deactivated = 0 AND is_bot = 0")) watchers.add(r.id);
    const title = await guestTitle(u);
    for (const id of watchers) {
      const w = await access.getUser(id);
      await notify(id, `El acceso de invitado de *${title}* vence el *${fmtDate(at, w?.tz)}*. Un administrador puede renovarlo desde *Administrar invitados*.`);
    }
    await audit(null, 'guest.expiry_warning', { userId, expiresAt: at });
  });

  // An expired guest is inactive by date (access.isActive) — the account is not flagged deactivated, so renewing the
  // date (here or from Administrar miembros) is enough to let them back in.
  async function expireNow(u, at) {
    await store.ensureGuestRow(u.id);
    await db.run('UPDATE guest_accounts SET expired_at = ?, updated_at = ? WHERE user_id = ?', [Date.now(), Date.now(), u.id]);
    await auth.revokeSessions(u.id);
    rt.disconnectUser(u.id);
    await rt.userChanged(u.id);
    await audit(null, 'guest.expired', { userId: u.id, expiresAt: at });
    await bus.emit('user.updated', { user: await access.getUser(u.id), changes: { guestExpired: true }, actorId: null });
    const row = await store.guestRow(u.id);
    const inviter = row && row.invited_by ? await access.getUser(row.invited_by) : null;
    if (inviter && access.isActive(inviter) && !access.isGuest(inviter)) {
      await notify(inviter.id, `El acceso de invitado de *${await guestTitle(u)}* venció y ya no puede entrar. Si todavía necesita entrar, un administrador puede renovarlo desde *Administrar invitados*.`);
    }
  }
  jobs.define('guests.expire', async ({ userId, at }) => {
    const u = await access.getUser(userId);
    if (!u || u.role !== 'guest' || u.guest_expires_at !== at || u.deactivated) return;
    if (at > Date.now()) { await scheduleExpiry(userId); return; }
    await expireNow(u, at);
  });

  // ---------------------------------------------------------------- one-time backfill / consistency at boot
  async function backfill() {
    const guests = await db.all(`SELECT ${access.USER_COLS} FROM users WHERE role = 'guest' AND is_bot = 0`);
    for (const g of guests) {
      await store.ensureGuestRow(g.id);
      if (!g.org_id && g.company && g.company.trim()) {
        const org = await store.createOrg({ name: g.company }, null);
        if (org) await db.run('UPDATE users SET org_id = ? WHERE id = ?', [org.id, g.id]);
      }
      if (g.guest_expires_at && !g.deactivated) await scheduleExpiry(g.id);
    }
  }
  try { await backfill(); } catch (e) { console.error('[guests] backfill', e); }

  // ---------------------------------------------------------------- views
  views.extendUser(async (viewer, out, rows) => {
    const guestIds = rows.filter((r) => r.role === 'guest' && !r.is_bot).map((r) => r.id);
    if (!guestIds.length) return;
    const types = new Map((await db.all('SELECT user_id, guest_type FROM guest_accounts WHERE user_id IN (SELECT value FROM bz_each(?))', [store.inList(guestIds)])).map((r) => [r.user_id, r.guest_type]));
    const orgIds = [...new Set(rows.filter((r) => r.org_id).map((r) => r.org_id))];
    const orgs = new Map(orgIds.length ? (await db.all('SELECT id, name FROM external_orgs WHERE id IN (SELECT value FROM bz_each(?))', [store.inList(orgIds)])).map((o) => [o.id, o.name]) : []);
    const full = viewer && !access.isGuest(viewer);
    rows.forEach((r, i) => {
      if (r.role !== 'guest' || r.is_bot) return;
      out[i].guest = {
        type: types.get(r.id) || 'multi',
        orgName: (r.org_id && orgs.get(r.org_id)) || r.company || '',
        ...(full || (viewer && viewer.id === r.id) ? { expiresAt: r.guest_expires_at || null } : {}),
      };
    });
  });

  views.extendChannel(async (user, out, rows) => {
    const ids = rows.filter(store.isShareable).map((c) => c.id);
    if (!ids.length) return;
    const info = await store.sharingFor(ids);
    const guest = access.isGuest(user);
    for (const v of out) {
      const e = info.get(v.id);
      if (!e) continue;
      const row = rows.find((r) => r.id === v.id);
      v.shared = e.orgIds.length > 0 || e.guestIds.length > 0;
      v.sharedOrgs = e.orgIds;
      v.guestCount = e.guestIds.length;
      v.guestPolicy = e.policy;
      if (guest) {
        v.guestCanPost = e.policy.canPost;
        v.guestCanUpload = e.policy.canUpload;
      } else {
        v.canShare = !!(v.isMember || access.isAdmin(user)) && (await canShare(user, row));
        v.canManageGuests = await canManage(user, row);
      }
    }
  });

  views.extendBootstrap(async (user, payload) => {
    payload.orgs = await store.visibleOrgs(user);
    const s = await store.settings();
    const p = await store.policy();
    payload.guestSettings = access.isGuest(user)
      ? { canBroadcast: store.allows(p.broadcast, user) }
      : { ...s, canInvite: store.allows(p.invite, user), canAddGuests: access.isAdmin(user) || s.membersCanAddGuests };
    if (access.isGuest(user)) {
      const row = await store.ensureGuestRow(user.id);
      payload.myGuest = { type: row.guest_type, orgId: user.org_id || null, expiresAt: user.guest_expires_at || null };
      if (payload.me) payload.me.guest = { type: row.guest_type, orgName: await orgLabel(user), expiresAt: user.guest_expires_at || null };
    }
  });

  // Org logos are files of kind 'org_logo': visible to whoever may see the org.
  access.registerFileRule('org_logo', async (user, file) => {
    const org = await db.get('SELECT id FROM external_orgs WHERE logo_file_id = ?', [file.id]);
    return !!org && (await store.canSeeOrg(user, org.id));
  });

  // ---------------------------------------------------------------- message rules for guests
  messages.addValidator(async ({ user, channel, files, edit }) => {
    if (!user || !access.isGuest(user)) {
      // A full member writing in a DM with a guest: they must still share a channel (Slack's guest DM rule).
      if (user && channel && (channel.type === 'dm' || channel.type === 'group') && !edit) await dmRule(user, channel);
      return;
    }
    if (store.isShareable(channel)) {
      const p = await store.policyOf(channel.id);
      if (!p.canPost) throw forbid('En este canal solo el equipo puede publicar. Puedes leer los mensajes y reaccionar.', 'guest_post_restricted');
      if (files && files.length && !p.canUpload) throw forbid('En este canal los invitados no pueden compartir archivos.', 'guest_upload_restricted');
    } else if (!edit) {
      await dmRule(user, channel);
    }
  });

  // @channel / @here / @everyone and group mentions by guests are enforced by the admin feature (workspace policies).

  // In a DM / group DM that includes a guest, every guest must still share a channel with every other person.
  // access.guestDmAllowed is a single aggregate query, so this stays cheap in 100-person groups.
  async function dmRule(author, channel) {
    const people = (await db.all('SELECT user_id FROM channel_members WHERE channel_id = ?', [channel.id])).map((r) => r.user_id);
    if (!(await access.guestDmAllowed(people))) {
      throw forbid('Ya no comparten ningún canal con esta persona, así que no pueden seguir escribiéndose por mensaje directo.', 'dm_not_allowed');
    }
  }

  // ---------------------------------------------------------------- membership rules for guests
  conversations.addGuard(async (ch, userIds, { actorId }) => {
    if (!userIds.length) return;
    // DMs / group DMs (new ones, or people added to a group): every guest in the resulting set must share a channel
    // with every other human in it — otherwise the guest would learn about people outside its channels.
    if (ch.type === 'dm' || ch.type === 'group') {
      const current = ch.id ? (await db.all('SELECT user_id FROM channel_members WHERE channel_id = ?', [ch.id])).map((r) => r.user_id) : [];
      const everyone = [...new Set([...current, ...userIds])];
      if (!(await access.guestDmAllowed(everyone))) {
        const guest = await db.get(`SELECT ${access.USER_COLS} FROM users WHERE role = 'guest' AND is_bot = 0 AND id IN (SELECT value FROM bz_each(?)) ORDER BY id LIMIT 1`, [JSON.stringify(everyone)]);
        throw forbid(`${guest ? name(guest) : 'Un invitado'} es cliente y no comparte canales con todas estas personas`, 'guest_dm_not_allowed');
      }
      return;
    }
    if (!store.isShareable(ch)) return;
    const rows = await db.all(`SELECT ${access.USER_COLS} FROM users WHERE role = 'guest' AND is_bot = 0 AND id IN (SELECT value FROM bz_each(?))
      AND id NOT IN (SELECT user_id FROM channel_members WHERE channel_id = ?)`, [JSON.stringify(userIds), ch.id]);
    if (!rows.length) return;
    const actor = actorId ? await access.getUser(actorId) : null;
    for (const g of rows) {
      // Invariants first: they hold even when a guest accepts its own invitation.
      if (ch.is_default) throw forbid('Los invitados no pueden estar en #general ni en los canales predeterminados', 'guest_not_allowed_in_default');
      if (!access.isActive(g)) throw forbid(`La cuenta de ${name(g)} está desactivada o venció`, 'user_deactivated');
      if ((await store.guestType(g.id)) === 'single' && (await store.memberChannels(g.id)).length >= 1) {
        throw forbid(`${name(g)} es invitado de un solo canal y ya está en otro canal. Cámbialo a invitado multicanal para agregarlo aquí.`, 'single_channel_guest_limit');
      }
      if (actorId && actorId === g.id) continue; // accepting an invitation: only the "who may add guests" check is skipped
      if (actor) {
        if (access.isGuest(actor)) throw forbid('Los invitados no pueden agregar personas a los canales');
        if (!access.isAdmin(actor) && !(await store.settings()).membersCanAddGuests) {
          throw forbid('Solo los administradores pueden agregar invitados a los canales', 'guest_requires_admin');
        }
      }
    }
  });

  // ---------------------------------------------------------------- lifecycle (bus)
  // New account from an invitation: attach guest type, organization and expiry.
  bus.on('user.created', async ({ user, invite }) => {
    try {
      if (!user || user.role !== 'guest' || user.is_bot) return;
      const gi = invite && invite.id ? await db.get('SELECT * FROM guest_invites WHERE invite_id = ?', [invite.id]) : null;
      await store.ensureGuestRow(user.id, { type: gi ? gi.guest_type : 'multi', invitedBy: invite ? invite.by : null });
      let org = gi && gi.org_id ? await store.getOrg(gi.org_id) : null;
      if (!org && user.company && user.company.trim()) org = await store.createOrg({ name: user.company }, invite ? invite.by : null);
      // Fail closed: an access date that already passed is kept, and the new guest is expired right away.
      const expiresAt = gi && gi.guest_expires_at ? gi.guest_expires_at : null;
      await db.run('UPDATE users SET org_id = ?, company = ?, guest_expires_at = ? WHERE id = ?',
        [org ? org.id : null, org ? org.name : (user.company || ''), expiresAt, user.id]);
      if (expiresAt && expiresAt <= Date.now()) await expireNow(await access.getUser(user.id), expiresAt);
      else if (expiresAt) await scheduleExpiry(user.id);
      await audit(invite ? invite.by : null, 'guest.joined', { userId: user.id, orgId: org ? org.id : null, guestType: gi ? gi.guest_type : 'multi', expiresAt });
      await rt.userChanged(user.id);
      await emitChannels((await store.memberChannels(user.id)).map((c) => c.id));
      await broadcastOrgs();
    } catch (e) { console.error('[guests] user.created', e); }
  });

  // Role changes made elsewhere (admin:users): keep guest data consistent.
  bus.on('user.updated', async ({ user, changes, actorId }) => {
    try {
      if (!user || !changes) return;
      if (!changes.role && changes.guestExpiresAt !== undefined && user.role === 'guest') {
        await db.run('UPDATE guest_accounts SET warned_at = NULL, expired_at = NULL, updated_at = ? WHERE user_id = ?', [Date.now(), user.id]);
        await scheduleExpiry(user.id);
        return;
      }
      if (!changes.role) return;
      if (user.role === 'guest') {
        const row = await store.ensureGuestRow(user.id);
        // Clients never stay in #general / default channels, whatever the path that made them a guest.
        for (const c of (await store.memberChannels(user.id)).filter((x) => x.is_default)) {
          await conversations.removeMember(c, user.id, { actorId: actorId || null, silent: true });
        }
        // Guest type: as requested ('single' was validated to keep exactly one channel); never a stale 'single'.
        const left = (await store.memberChannels(user.id)).length;
        const type = changes.guestType === 'single' || (changes.guestType === undefined && row.guest_type === 'single' && left === 1) ? 'single' : 'multi';
        if (type !== row.guest_type) await db.run('UPDATE guest_accounts SET guest_type = ?, updated_at = ? WHERE user_id = ?', [type, Date.now(), user.id]);
        if (!user.org_id && user.company) {
          const org = await store.createOrg({ name: user.company }, null);
          if (org) { await db.run('UPDATE users SET org_id = ? WHERE id = ?', [org.id, user.id]); await rt.userChanged(user.id); }
        }
        await scheduleExpiry(user.id);
      } else {
        await jobs.cancel(`guest-expire:${user.id}`);
        await jobs.cancel(`guest-warn:${user.id}`);
        await db.run('UPDATE users SET guest_expires_at = NULL WHERE id = ?', [user.id]);
      }
      await emitChannels((await store.memberChannels(user.id)).map((c) => c.id));
    } catch (e) { console.error('[guests] user.updated', e); }
  });

  // ---------------------------------------------------------------- settings
  on('guests:settings', async (user) => {
    requireFull(user);
    const s = await store.settings();
    return { settings: s, canEdit: access.isAdmin(user) };
  });
  on('guests:settings:update', async (user, d) => {
    mustBeAdmin(user);
    const before = await store.settings();
    const next = await store.saveSettings(d || {});
    const changed = Object.keys(next).filter((k) => next[k] !== before[k]);
    if (changed.length) {
      await audit(user.id, 'guests.settings', { changed: Object.fromEntries(changed.map((k) => [k, next[k]])) });
      rt.toWorkspaceMembers('guests:settings', next);
      if (changed.includes('warnDays')) {
        for (const r of await db.all("SELECT id FROM users WHERE role = 'guest' AND guest_expires_at IS NOT NULL AND deactivated = 0")) await scheduleExpiry(r.id);
      }
    }
    return { ok: true, settings: next };
  });

  // ---------------------------------------------------------------- guests directory (admins)
  async function guestList(viewer) {
    const rows = await db.all(`SELECT ${access.USER_COLS} FROM users WHERE role = 'guest' AND is_bot = 0 ORDER BY deactivated, lower(name), id`);
    if (!rows.length) return [];
    const ids = store.inList(rows.map((r) => r.id));
    const meta = new Map((await db.all('SELECT * FROM guest_accounts WHERE user_id IN (SELECT value FROM bz_each(?))', [ids])).map((r) => [r.user_id, r]));
    const chans = new Map();
    for (const r of await db.all(`SELECT cm.user_id, c.id, c.name, c.type, c.archived FROM channel_members cm JOIN channels c ON c.id = cm.channel_id
        WHERE cm.user_id IN (SELECT value FROM bz_each(?)) AND c.type IN ('public','private') ORDER BY c.name, c.id`, [ids])) {
      const list = chans.get(r.user_id) || chans.set(r.user_id, { visible: [], hidden: 0 }).get(r.user_id);
      // private channels the viewer is not in stay hidden (even from admins): only counted
      if (await access.canSeeChannel(viewer, r.id)) list.visible.push({ id: r.id, name: r.name, type: r.type, archived: !!r.archived });
      else list.hidden += 1;
    }
    const lastSeen = new Map((await db.all('SELECT user_id, MAX(last_seen_at) AS t FROM sessions WHERE user_id IN (SELECT value FROM bz_each(?)) GROUP BY user_id', [ids])).map((r) => [r.user_id, r.t]));
    return rows.map((u) => {
      const m = meta.get(u.id) || {};
      return {
        userId: u.id,
        name: u.name,
        displayName: u.display_name || '',
        email: u.email,
        orgId: u.org_id || null,
        company: u.company || '',
        type: m.guest_type || 'multi',
        expiresAt: u.guest_expires_at || null,
        expired: !!(u.guest_expires_at && u.guest_expires_at <= Date.now()),
        deactivated: !!u.deactivated,
        invitedBy: m.invited_by || null,
        createdAt: u.created_at,
        lastSeenAt: lastSeen.get(u.id) || null,
        channels: (chans.get(u.id) || { visible: [] }).visible,
        hiddenChannels: (chans.get(u.id) || { hidden: 0 }).hidden,
      };
    });
  }
  on('guests:list', async (user) => {
    requireFull(user);
    if (!access.isAdmin(user)) {
      // Members get the list limited to guests they share a channel with (channels they can see only).
      const mine = new Set((await db.all(`SELECT DISTINCT b.user_id AS id FROM channel_members a JOIN channel_members b ON b.channel_id = a.channel_id
        JOIN users u ON u.id = b.user_id WHERE a.user_id = ? AND u.role = 'guest'`, [user.id])).map((r) => r.id));
      return { guests: (await guestList(user)).filter((g) => mine.has(g.userId)), canManage: false };
    }
    return { guests: await guestList(user), canManage: true };
  });

  // guests:update {userId, type?, keepChannelId?, expiresAt? (ms|null), orgId? (id|null), company?}
  on('guests:update', async (user, d) => {
    mustBeAdmin(user);
    const g = await getGuest(d.userId);
    const changes = {};
    const touched = new Set((await store.memberChannels(g.id)).map((c) => c.id));
    await db.tx(async () => {
      await store.ensureGuestRow(g.id);
      if (d.type !== undefined) {
        const type = d.type === 'single' ? 'single' : d.type === 'multi' ? 'multi' : null;
        if (!type) throw bad('Tipo de invitado inválido', 'bad_type');
        if (type !== (await store.guestType(g.id))) {
          if (type === 'single') {
            const chs = await store.memberChannels(g.id);
            if (chs.length > 1) {
              const keep = chs.find((c) => c.id === String(d.keepChannelId || ''));
              if (!keep) throw bad('Elige el único canal que conservará este invitado', 'keep_channel_required');
              changes.removedFrom = chs.filter((c) => c.id !== keep.id).map((c) => c.id);
            }
          }
          await db.run('UPDATE guest_accounts SET guest_type = ?, updated_at = ? WHERE user_id = ?', [type, Date.now(), g.id]);
          changes.type = type;
        }
      }
      if (d.expiresAt !== undefined) {
        let at = d.expiresAt === null || d.expiresAt === '' || d.expiresAt === 0 ? null : Number(d.expiresAt);
        if (at !== null && (!Number.isFinite(at) || at <= Date.now())) throw bad('La fecha de vencimiento debe ser en el futuro', 'bad_expiry');
        if (at !== null && at > Date.now() + 5 * 365 * DAY) throw bad('La fecha de vencimiento es demasiado lejana', 'bad_expiry');
        if (at !== null) at = Math.floor(at);
        if (at !== (g.guest_expires_at || null)) {
          await db.run('UPDATE users SET guest_expires_at = ? WHERE id = ?', [at, g.id]);
          await db.run('UPDATE guest_accounts SET warned_at = NULL, updated_at = ? WHERE user_id = ?', [Date.now(), g.id]);
          changes.expiresAt = at;
          if (g.guest_expires_at && g.guest_expires_at <= Date.now() && (at === null || at > Date.now())) changes.renewed = true;
          await db.run('UPDATE guest_accounts SET expired_at = NULL WHERE user_id = ?', [g.id]);
        }
      }
      if (d.orgId !== undefined) {
        const org = d.orgId ? await store.getOrg(d.orgId) : null;
        if (d.orgId && !org) throw notFound('Esa organización no existe');
        if ((org ? org.id : null) !== (g.org_id || null)) {
          await db.run('UPDATE users SET org_id = ?, company = ? WHERE id = ?', [org ? org.id : null, org ? org.name : '', g.id]);
          changes.orgId = org ? org.id : null;
        }
      } else if (d.company !== undefined) {
        const company = store.cleanText(d.company, 80);
        const org = company ? await store.createOrg({ name: company }, user.id) : null;
        await db.run('UPDATE users SET org_id = ?, company = ? WHERE id = ?', [org ? org.id : null, org ? org.name : '', g.id]);
        changes.orgId = org ? org.id : null;
      }
    });
    for (const cid of changes.removedFrom || []) await conversations.removeMember(cid, g.id, { actorId: user.id });
    if (!Object.keys(changes).length) return { ok: true };
    if (changes.expiresAt !== undefined) await scheduleExpiry(g.id);
    await rt.userChanged(g.id);
    if (changes.orgId !== undefined) { await emitChannels(touched); await broadcastOrgs(); rt.refreshUsers(g.id); }
    await audit(user.id, 'guest.update', { userId: g.id, ...changes });
    await bus.emit('user.updated', { user: await access.getUser(g.id), changes, actorId: user.id });
    return { ok: true, guest: (await guestList(user)).find((x) => x.userId === g.id) };
  }, { rateLimit: { max: 30, windowMs: 60e3 } });

  // guests:channels:add {userId, channelIds} — add an existing guest to more channels.
  on('guests:channels:add', async (user, d) => {
    requireFull(user);
    const g = await getGuest(d.userId);
    const ids = [...new Set((Array.isArray(d.channelIds) ? d.channelIds : []).map(String))].slice(0, 100);
    if (!ids.length) throw bad('Elige al menos un canal', 'empty');
    const chans = [];
    for (const id of ids) chans.push(await shareableChannel(id));
    for (const ch of chans) {
      if (ch.archived) throw bad(`#${ch.name} está archivado`, 'archived');
      if (!(await canShare(user, ch))) throw forbid(`No puedes agregar invitados a #${ch.name}`);
    }
    if ((await store.guestType(g.id)) === 'single') {
      let newOnes = 0;
      for (const c of chans) if (!(await access.isMember(g, c))) newOnes += 1;
      if ((await store.memberChannels(g.id)).length + newOnes > 1) {
        throw forbid(`${name(g)} es invitado de un solo canal. Cámbialo a invitado multicanal para agregarlo a más canales.`, 'single_channel_guest_limit');
      }
    }
    const added = [];
    for (const ch of chans) if ((await conversations.addMembers(ch, [g.id], { actorId: user.id })).length) added.push(ch.id);
    if (added.length) await audit(user.id, 'guest.channels_add', { userId: g.id, channelIds: added });
    return { ok: true, added };
  }, { rateLimit: { max: 30, windowMs: 60e3 } });

  // guests:channels:remove {userId, channelId}
  on('guests:channels:remove', async (user, d) => {
    requireFull(user);
    const g = await getGuest(d.userId);
    const ch = await shareableChannel(d.channelId);
    const allowed = (await canManage(user, ch)) || ((await canShare(user, ch)) && (await access.isMember(user, ch)));
    if (!allowed) throw forbid('No puedes quitar invitados de este canal');
    if (!(await access.isMember(g, ch))) return { ok: true };
    await conversations.removeMember(ch, g.id, { actorId: user.id });
    await audit(user.id, 'guest.channel_remove', { userId: g.id, channelId: ch.id });
    return { ok: true };
  }, { rateLimit: { max: 60, windowMs: 60e3 } });

  // ---------------------------------------------------------------- organizations
  on('orgs:list', async (user) => ({ orgs: await store.visibleOrgs(user) }));

  on('orgs:create', async (user, d) => {
    requireFull(user);
    const n = store.cleanText(d.name, 80);
    if (n.length < 2) throw bad('Escribe el nombre de la empresa (mínimo 2 letras)', 'bad_name');
    if (await store.orgByName(n)) throw bad('Ya existe una organización con ese nombre', 'name_taken');
    const org = await store.createOrg({ name: n, domain: d.domain, color: d.color }, user.id);
    await audit(user.id, 'org.create', { orgId: org.id, name: org.name });
    await broadcastOrgs();
    return { ok: true, org: (await store.orgViews(user, [org]))[0] };
  }, { rateLimit: { max: 20, windowMs: 60e3 } });

  on('orgs:update', async (user, d) => {
    mustBeAdmin(user);
    const org = await store.getOrg(d.id);
    if (!org) throw notFound('Esa organización no existe');
    const sets = []; const params = []; const changes = {};
    if (d.name !== undefined) {
      const n = store.cleanText(d.name, 80);
      if (n.length < 2) throw bad('Escribe el nombre de la empresa (mínimo 2 letras)', 'bad_name');
      const other = await store.orgByName(n);
      if (other && other.id !== org.id) throw bad('Ya existe una organización con ese nombre', 'name_taken');
      if (n !== org.name) { sets.push('name = ?'); params.push(n); changes.name = n; }
    }
    if (d.domain !== undefined) { const dom = store.cleanDomain(d.domain); if (dom !== org.domain) { sets.push('domain = ?'); params.push(dom); changes.domain = dom; } }
    if (d.color !== undefined && store.validColor(d.color) && d.color.toLowerCase() !== org.color) { sets.push('color = ?'); params.push(d.color.toLowerCase()); changes.color = d.color.toLowerCase(); }
    let oldLogo = null;
    if (d.removeLogo && org.logo_file_id) { sets.push('logo_file_id = NULL'); oldLogo = org.logo_file_id; changes.logo = null; }
    if (!sets.length) return { ok: true, org: (await store.orgViews(user, [org]))[0] };
    await db.tx(async () => {
      await db.run(`UPDATE external_orgs SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`, [...params, Date.now(), org.id]);
      if (changes.name) await db.run("UPDATE users SET company = ? WHERE org_id = ? AND role = 'guest'", [changes.name, org.id]);
    });
    if (oldLogo) await removeFile(oldLogo);
    await audit(user.id, 'org.update', { orgId: org.id, ...changes });
    await broadcastOrgs();
    if (changes.name) for (const r of await db.all('SELECT id FROM users WHERE org_id = ?', [org.id])) await rt.userChanged(r.id);
    return { ok: true, org: (await store.orgViews(user, [await store.getOrg(org.id)]))[0] };
  }, { rateLimit: { max: 30, windowMs: 60e3 } });

  on('orgs:delete', async (user, d) => {
    mustBeAdmin(user);
    const org = await store.getOrg(d.id);
    if (!org) throw notFound('Esa organización no existe');
    const people = (await db.all('SELECT id FROM users WHERE org_id = ?', [org.id])).map((r) => r.id);
    const channels = (await db.all('SELECT channel_id FROM shared_channel_orgs WHERE org_id = ?', [org.id])).map((r) => r.channel_id);
    await db.tx(async () => {
      await db.run("UPDATE users SET org_id = NULL, company = '' WHERE org_id = ?", [org.id]);
      await db.run('DELETE FROM guest_invites WHERE org_id = ?', [org.id]);
      await db.run('DELETE FROM external_orgs WHERE id = ?', [org.id]);
    });
    if (org.logo_file_id) await removeFile(org.logo_file_id);
    await audit(user.id, 'org.delete', { orgId: org.id, name: org.name, people: people.length });
    for (const id of people) await rt.userChanged(id);
    const affected = new Set(channels);
    for (const id of people) for (const c of await store.memberChannels(id)) affected.add(c.id);
    await emitChannels(affected);
    await broadcastOrgs();
    return { ok: true };
  });

  async function removeFile(fileId) {
    const f = await storage.getFile(fileId);
    if (!f) return;
    await db.run('DELETE FROM files WHERE id = ?', [f.id]);
    storage.remove(f.disk);
  }

  // POST /api/guests/orgs/:id/logo (multipart 'file', image ≤ 5 MB) -> {org}
  const logoUpload = storage.uploader({ maxFiles: 1, maxBytes: 5 * 1024 * 1024 });
  app.post('/api/guests/orgs/:id/logo', auth.requireAuth, async (req, res, next) => {
    if (!access.isAdmin(req.user)) return res.status(403).json({ error: 'Solo los administradores pueden cambiar el logo', code: 'forbidden' });
    if (!(await store.getOrg(req.params.id))) return res.status(404).json({ error: 'Esa organización no existe', code: 'not_found' });
    return logoUpload.single('file')(req, res, (e) => (e ? ctx.http.sendError(res, e) : next()));
  }, h(async (req) => {
    const f = req.file;
    if (!f) throw bad('No llegó ninguna imagen', 'no_file');
    const mime = storage.sniffMime(storage.pathOf(f.filename), f.mimetype);
    if (!/^image\/(png|jpeg|gif|webp)$/.test(mime)) { storage.remove(f.filename); throw bad('El logo debe ser una imagen PNG, JPG, GIF o WebP', 'bad_image'); }
    const org = await store.getOrg(req.params.id);
    if (!org) { storage.remove(f.filename); throw notFound('Esa organización no existe'); }
    const file = await storage.createFile({ disk: f.filename, name: storage.fixName(f.originalname), size: f.size, mime, userId: req.user.id, kind: 'org_logo' });
    await db.run('UPDATE external_orgs SET logo_file_id = ?, updated_at = ? WHERE id = ?', [file.id, Date.now(), org.id]);
    if (org.logo_file_id) await removeFile(org.logo_file_id);
    await audit(req.user.id, 'org.logo', { orgId: org.id });
    await broadcastOrgs();
    return { ok: true, org: (await store.orgViews(req.user, [await store.getOrg(org.id)]))[0] };
  }));

  // ---------------------------------------------------------------- guest invitations
  // POST /api/guests/invites {type:'multi'|'single', channelIds, orgId?, company?, expiresAt?, linkExpiresDays: 0|7|30, uses}
  app.post('/api/guests/invites', auth.requireAuth, h(async (req) => {
    const u = req.user;
    if (access.isGuest(u)) throw forbid('Los invitados no pueden invitar a otras personas');
    if (!store.allows((await store.policy()).invite, u)) throw forbid('En este espacio de trabajo solo los administradores pueden invitar personas', 'guest_invite_admins_only');
    const b = req.body || {};
    const type = b.type === 'single' ? 'single' : 'multi';
    const requested = [...new Set((Array.isArray(b.channelIds) ? b.channelIds : []).map(String))];
    if (!requested.length) throw bad('Elige al menos un canal para el cliente', 'no_channels');
    if (type === 'single' && requested.length !== 1) throw bad('Un invitado de un solo canal debe tener exactamente un canal', 'single_channel_guest_requires_one_channel');
    if (requested.length > 100) throw bad('Máximo 100 canales por invitación', 'too_many');
    for (const cid of requested) {
      const c = await access.getChannel(cid);
      if (!store.isShareable(c) || !(await access.canSeeChannel(u, c)) || (c.type === 'private' && !(await access.isMember(u, c)))) throw bad('Alguno de los canales ya no está disponible', 'channel_not_accessible');
      if (c.archived) throw bad(`#${c.name} está archivado`, 'channel_archived');
      if (c.is_default) throw bad(`Los clientes no pueden unirse a #${c.name}`, 'guest_not_allowed_in_default');
      if (!(await canShare(u, c)) && !(c.type === 'public' && access.isAdmin(u))) throw forbid(`No puedes invitar clientes a #${c.name}`);
    }
    const linkDays = b.linkExpiresDays === undefined ? 7 : Number(b.linkExpiresDays);
    if (![0, 7, 30].includes(linkDays)) throw bad('Vencimiento del enlace inválido', 'bad_expiry');
    let expiresAt = b.expiresAt === undefined || b.expiresAt === null || b.expiresAt === '' ? null : Number(b.expiresAt);
    if (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= Date.now() + 36e5)) throw bad('La fecha de vencimiento del acceso debe ser en el futuro', 'bad_guest_expiry');
    if (expiresAt !== null && expiresAt > Date.now() + 5 * 365 * DAY) throw bad('La fecha de vencimiento del acceso es demasiado lejana', 'bad_guest_expiry');
    if (expiresAt !== null) expiresAt = Math.floor(expiresAt);
    let org = null;
    if (b.orgId) { org = await store.getOrg(b.orgId); if (!org) throw notFound('Esa organización no existe'); }
    else if (b.company && store.cleanText(b.company, 80)) org = await store.createOrg({ name: b.company }, u.id);
    if (!org) throw bad('Escribe la empresa del cliente', 'no_company');
    const shared = b.uses === 'unlimited';
    const token = util.randomToken(24);
    const url = `${config.baseUrl(req)}/?invite=${token}`;
    const id = util.newId('inv');
    // The link never outlives the client's access date (an invitation accepted later would be useless anyway).
    const linkAt = linkDays ? Date.now() + linkDays * DAY : null;
    const linkExpires = expiresAt !== null ? Math.min(linkAt ?? Infinity, expiresAt) : linkAt;
    await db.tx(async () => {
      await db.run(`INSERT INTO invites (id, token_hash, role, channel_ids, company, created_by, created_at, expires_at, max_uses, uses, url)
        VALUES (?, ?, 'guest', ?, ?, ?, ?, ?, ?, 0, ?)`,
      [id, util.sha256(token), JSON.stringify(requested), org.name, u.id, Date.now(), linkExpires, shared ? null : 1, shared ? url : null]);
      await db.run('INSERT INTO guest_invites (invite_id, guest_type, org_id, guest_expires_at) VALUES (?, ?, ?, ?)', [id, type, org.id, expiresAt]);
    });
    await audit(u.id, 'guest.invite', { inviteId: id, type, orgId: org.id, channels: requested, expiresAt, shared });
    await broadcastOrgs();
    return { url, id, org: (await store.orgViews(u, [org]))[0] };
  }));

  // GET /api/guests/invites — pending guest invitations (admins: all; members: their own)
  app.get('/api/guests/invites', auth.requireAuth, h(async (req) => {
    const u = req.user;
    if (access.isGuest(u)) throw forbid();
    const mineOnly = !access.isAdmin(u);
    const rows = await db.all(`SELECT i.*, g.guest_type, g.org_id, g.guest_expires_at FROM invites i LEFT JOIN guest_invites g ON g.invite_id = i.id
      WHERE i.role = 'guest' AND i.used = 0 AND i.revoked = 0 AND (i.expires_at IS NULL OR i.expires_at > ?)
      ${mineOnly ? 'AND i.created_by = ?' : ''} ORDER BY i.created_at DESC, i.id LIMIT 200`, mineOnly ? [Date.now(), u.id] : [Date.now()]);
    const invites = [];
    for (const i of rows) {
      const channels = [];
      const cids = util.parseJson(i.channel_ids, []);
      for (const cid of Array.isArray(cids) ? cids : []) {
        const c = await access.getChannel(String(cid));
        if (c && (await access.canSeeChannel(u, c))) channels.push({ id: c.id, name: c.name, type: c.type });
      }
      invites.push({
        id: i.id,
        url: i.url || null,
        type: i.guest_type || 'multi',
        orgId: i.org_id || null,
        company: i.company || '',
        guestExpiresAt: i.guest_expires_at || null,
        linkExpiresAt: i.expires_at || null,
        uses: i.uses || 0,
        unlimited: i.max_uses === null,
        createdAt: i.created_at,
        createdBy: i.created_by,
        channels,
      });
    }
    return { invites };
  }));

  // ---------------------------------------------------------------- shared channels
  async function channelSharing(user, ch) {
    const e = (await store.sharingFor([ch.id])).get(ch.id);
    const orgRows = e.orgIds.length ? await db.all('SELECT * FROM external_orgs WHERE id IN (SELECT value FROM bz_each(?))', [store.inList(e.orgIds)]) : [];
    const linked = new Set(await store.linkedOrgIds(ch.id));
    const guests = e.guestIds.length ? await db.all('SELECT id, org_id FROM users WHERE id IN (SELECT value FROM bz_each(?))', [store.inList(e.guestIds)]) : [];
    // keep the membership order computed by sharingFor (SQL IN does not preserve it)
    guests.sort((a, b) => e.guestIds.indexOf(a.id) - e.guestIds.indexOf(b.id));
    const orgs = (await store.orgViews(user, orgRows)).map((o) => ({
      ...o, linked: linked.has(o.id), guests: guests.filter((g) => g.org_id === o.id).map((g) => g.id),
    }));
    orgs.sort((a, b) => e.orgIds.indexOf(a.id) - e.orgIds.indexOf(b.id));
    return {
      channelId: ch.id,
      shared: orgs.length > 0 || guests.length > 0,
      orgs,
      guests: guests.map((g) => g.id),
      unaffiliated: guests.filter((g) => !g.org_id).map((g) => g.id),
      policy: e.policy,
      canShare: await canShare(user, ch),
      canManage: await canManage(user, ch),
    };
  }

  // guests:channel {channelId} -> sharing details for the channel header / details dialog
  on('guests:channel', async (user, d) => {
    const ch = await access.getChannel(String(d.channelId || ''));
    if (!ch || !(await access.canSeeChannel(user, ch))) throw forbid('No tienes acceso a esta conversación');
    if (!store.isShareable(ch)) return { channelId: ch.id, shared: false, orgs: [], guests: [], unaffiliated: [], policy: { canPost: true, canUpload: true }, canShare: false, canManage: false };
    return channelSharing(user, ch);
  }, { rateLimit: { max: 60, windowMs: 10e3 } });

  // guests:channel:share {channelId, orgId, addGuests?=true} — share a channel with a client organization.
  on('guests:channel:share', async (user, d) => {
    requireFull(user);
    const ch = await shareableChannel(d.channelId);
    if (!(await canShare(user, ch))) throw forbid('No puedes compartir este canal con clientes');
    if (ch.is_default) throw forbid('#general y los canales predeterminados no se pueden compartir con clientes', 'guest_not_allowed_in_default');
    const org = await store.getOrg(d.orgId);
    if (!org) throw notFound('Esa organización no existe');
    const r = await db.run('INSERT INTO shared_channel_orgs (channel_id, org_id, added_by, added_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', [ch.id, org.id, user.id, Date.now()]);
    let added = [];
    const skipped = [];
    if (d.addGuests !== false) {
      const candidates = await db.all(`SELECT ${access.USER_COLS} FROM users WHERE org_id = ? AND role = 'guest' AND deactivated = 0
        AND id NOT IN (SELECT user_id FROM channel_members WHERE channel_id = ?) ORDER BY id`, [org.id, ch.id]);
      const ok = [];
      for (const g of candidates) {
        if (!access.isActive(g)) continue;
        if ((await store.guestType(g.id)) === 'single' && (await store.memberChannels(g.id)).length >= 1) { skipped.push(g.id); continue; }
        ok.push(g);
      }
      if (ok.length) added = await conversations.addMembers(ch, ok.map((g) => g.id), { actorId: user.id });
    }
    if (r.changes) await messages.systemMessage(ch, `${name(user)} compartió este canal con ${org.name}`, { actorId: user.id, subtype: 'channel_shared' });
    await rt.emitChannel(ch.id);
    await broadcastOrgs();
    if (r.changes || added.length) {
      await audit(user.id, 'channel.share', { channelId: ch.id, orgId: org.id, added, skipped });
      await bus.emit('channel.updated', { channel: await access.getChannel(ch.id), actorId: user.id, changes: { sharedWith: org.id } });
    }
    return { ok: true, added, skipped, sharing: await channelSharing(user, await access.getChannel(ch.id)) };
  }, { rateLimit: { max: 20, windowMs: 60e3 } });

  // guests:channel:revoke {channelId, orgId} — stop sharing with an org: every guest of that org leaves the channel.
  on('guests:channel:revoke', async (user, d) => {
    requireFull(user);
    const ch = await shareableChannel(d.channelId);
    if (!(await canManage(user, ch)) && !(await canShare(user, ch))) throw forbid('No puedes cambiar con quién se comparte este canal');
    const org = await store.getOrg(d.orgId);
    if (!org) throw notFound('Esa organización no existe');
    const guests = await store.guestsOfOrgInChannel(ch.id, org.id);
    const unlinked = (await db.run('DELETE FROM shared_channel_orgs WHERE channel_id = ? AND org_id = ?', [ch.id, org.id])).changes;
    for (const gid of guests) await conversations.removeMember(ch, gid, { actorId: user.id, silent: true });
    if (unlinked || guests.length) {
      const who = guests.length === 1 ? ' (se quitó a 1 persona)' : guests.length ? ` (se quitó a ${guests.length} personas)` : '';
      await messages.systemMessage(ch, `${name(user)} dejó de compartir este canal con ${org.name}${who}`, { actorId: user.id, subtype: 'channel_unshared' });
      await audit(user.id, 'channel.unshare', { channelId: ch.id, orgId: org.id, removed: guests });
      await bus.emit('channel.updated', { channel: await access.getChannel(ch.id), actorId: user.id, changes: { unsharedWith: org.id } });
    }
    await rt.emitChannel(ch.id);
    await broadcastOrgs();
    return { ok: true, removed: guests, sharing: await channelSharing(user, await access.getChannel(ch.id)) };
  }, { rateLimit: { max: 20, windowMs: 60e3 } });

  // guests:channel:policy {channelId, canPost?, canUpload?}
  on('guests:channel:policy', async (user, d) => {
    requireFull(user);
    const ch = await shareableChannel(d.channelId);
    if (!(await canManage(user, ch))) throw forbid('Solo quien creó el canal o un administrador puede cambiar esto');
    const cur = await store.policyOf(ch.id);
    const next = {
      canPost: typeof d.canPost === 'boolean' ? d.canPost : cur.canPost,
      canUpload: typeof d.canUpload === 'boolean' ? d.canUpload : cur.canUpload,
    };
    if (next.canPost === cur.canPost && next.canUpload === cur.canUpload) return { ok: true, policy: cur };
    await db.run(`INSERT INTO channel_guest_policy (channel_id, can_post, can_upload, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(channel_id) DO UPDATE SET can_post = excluded.can_post, can_upload = excluded.can_upload, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    [ch.id, next.canPost ? 1 : 0, next.canUpload ? 1 : 0, user.id, Date.now()]);
    const parts = [];
    if (next.canPost !== cur.canPost) parts.push(next.canPost ? 'ahora los invitados pueden publicar' : 'ahora solo el equipo puede publicar');
    if (next.canUpload !== cur.canUpload) parts.push(next.canUpload ? 'los invitados pueden compartir archivos' : 'los invitados ya no pueden compartir archivos');
    await messages.systemMessage(ch, `${name(user)} cambió los permisos de las personas externas: ${parts.join(' y ')}`, { actorId: user.id, subtype: 'channel_guest_policy' });
    await audit(user.id, 'channel.guest_policy', { channelId: ch.id, ...next });
    await rt.emitChannel(ch.id);
    return { ok: true, policy: next };
  }, { rateLimit: { max: 20, windowMs: 60e3 } });

  // ---------------------------------------------------------------- audit trail for admins
  on('guests:audit', async (user, d) => {
    mustBeAdmin(user);
    const before = d.before != null && Number.isFinite(Number(d.before)) ? Math.floor(Number(d.before)) : null;
    const limit = Math.max(1, Math.min(Math.floor(Number(d.limit)) || 50, 200));
    const params = before === null ? [limit] : [before, limit];
    const rows = await db.all(`SELECT * FROM audit_log WHERE (action LIKE 'guest.%' OR action LIKE 'org.%' OR action IN ('channel.share','channel.unshare','channel.guest_policy','guests.settings'))
      ${before === null ? '' : 'AND created_at < ?'} ORDER BY created_at DESC, id DESC LIMIT ?`, params);
    return { entries: rows.map((r) => ({ id: r.id, actorId: r.actor_id, action: r.action, meta: util.parseJson(r.meta, {}), at: r.created_at })) };
  });
}

module.exports = { register };
