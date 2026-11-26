// Configuración del espacio: name, logo (default Bizmerk logo), time zone, default channels and the policies
// (who can create channels / use @channel / invite / manage groups, edit & delete windows, file rules, name display).
// Also enforces those policies on the socket protocol and the message pipeline.
const fs = require('fs');

const LOGO_MAX = 5 * 1024 * 1024;
const DEFAULT_LOGO = '/brand/bizmerk-logo.png';

async function register(ctx, kit) {
  const { app, io, db, config, auth, access, rt, bus, views, storage, messages, mentions, conversations, audit, util } = ctx;
  const { h, bad, forbid, policies, cleanLine, isValidTz } = kit;

  // ---------- workspace (name, logo, time zone) ----------
  const getWorkspace = async () => (await db.getSetting('workspace', null)) || { name: config.APP_NAME };
  async function saveWorkspace(patch) {
    // read-modify-write in one (serialised) transaction so two concurrent changes do not lose each other
    const next = await db.tx(async () => {
      const n = { ...(await getWorkspace()), ...patch };
      n.logoUrl = n.logoFileId ? `/api/workspace/logo?v=${n.logoFileId}` : null;
      await db.setSetting('workspace', n);
      return n;
    });
    kit.invalidateTz();
    rt.toAll('workspace:updated', next);
    await bus.emit('workspace.updated', { workspace: next });
    return next;
  }

  // Public (the sign-in screens show it before login): the workspace logo, or the Bizmerk logo.
  app.get('/api/workspace/logo', async (req, res) => {
    const ws = await getWorkspace();
    const f = ws.logoFileId && (await storage.getFile(ws.logoFileId));
    if (!f || f.kind !== 'workspace-logo') { res.setHeader('Cache-Control', 'no-cache'); return res.redirect(302, DEFAULT_LOGO); }
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return storage.stream(req, res, f, {});
  });
  access.registerFileRule('workspace-logo', (user) => !!user);

  app.get('/api/admin/settings', auth.requireAdmin, h(async () => ({
    workspace: await getWorkspace(),
    policies: policies.get(),
    defaultChannelIds: (await db.all("SELECT id FROM channels WHERE is_default = 1 AND archived = 0 AND type = 'public' ORDER BY created_at")).map((r) => r.id),
    limits: { maxUploadMb: Math.floor(config.MAX_UPLOAD_BYTES / 1048576), blockPreset: policies.BLOCK_PRESET, windows: policies.WINDOWS },
    generalChannelId: await generalId(),
  })));

  // PATCH /api/admin/settings {workspace?: {name, tz}, policies?: {...partial}}
  app.patch('/api/admin/settings', auth.requireAdmin, h(async (req) => {
    const actor = req.user;
    const b = req.body || {};
    const out = {};
    if (util.isObj(b.workspace)) {
      const patch = {};
      if (b.workspace.name !== undefined) {
        const name = cleanLine(b.workspace.name, 60).replace(/[<>]/g, '');
        if (!name) throw bad('El nombre del espacio no puede quedar vacío', 'bad_name');
        patch.name = name;
      }
      if (b.workspace.tz !== undefined) {
        const tz = cleanLine(b.workspace.tz, 64);
        if (tz && !isValidTz(tz)) throw bad('Zona horaria inválida', 'bad_tz');
        patch.tz = tz;
      }
      const before = await getWorkspace();
      if (Object.keys(patch).length) {
        out.workspace = await saveWorkspace(patch);
        await audit(actor.id, 'workspace.settings_changed', { key: 'workspace', before: { name: before.name, tz: before.tz || '' }, after: patch });
      }
    }
    if (util.isObj(b.policies)) {
      if (b.policies.retention !== undefined && !access.isOwner(actor)) throw forbid('Solo el propietario puede cambiar la retención de mensajes');
      const before = policies.get();
      const next = policies.merge(b.policies);
      const saved = await policies.save(next);
      for (const key of Object.keys(saved)) {
        if (JSON.stringify(before[key]) !== JSON.stringify(saved[key])) await audit(actor.id, 'workspace.settings_changed', { key, before: before[key], after: saved[key] });
      }
      rt.toAll('workspace:policies', policies.publicPolicies());
      await bus.emit('workspace.policies_changed', { policies: saved, before, actorId: actor.id });
      out.policies = saved;
    }
    return { ok: true, ...out };
  }));

  // Logo upload (PNG/JPG/GIF/WebP up to 5 MB) and reset to the Bizmerk logo.
  const logoUpload = storage.uploader({ maxFiles: 1, maxBytes: LOGO_MAX });
  const dropFile = async (id) => {
    const of = await storage.getFile(id);
    if (of) { await db.run('DELETE FROM files WHERE id = ?', [of.id]); storage.remove(of.disk); }
  };
  app.post('/api/admin/workspace/logo', auth.requireAdmin, (req, res, next) => logoUpload.single('logo')(req, res, (e) => {
    if (e) return ctx.http.sendError(res, e.code === 'LIMIT_FILE_SIZE' ? new util.AppError('El logo debe pesar menos de 5 MB', { status: 413, code: 'too_large' }) : e);
    next();
  }), h(async (req) => {
    const f = req.file;
    if (!f) throw bad('No llegó ninguna imagen', 'no_file');
    const mime = storage.sniffMime(storage.pathOf(f.filename), f.mimetype);
    if (!/^image\/(png|jpeg|gif|webp)$/.test(mime)) { storage.remove(f.filename); throw bad('Sube una imagen JPG, PNG, GIF o WebP', 'bad_type'); }
    const row = await storage.createFile({ disk: f.filename, name: f.originalname || 'logo', size: f.size, mime, userId: req.user.id, kind: 'workspace-logo' });
    const old = (await getWorkspace()).logoFileId;
    const ws = await saveWorkspace({ logoFileId: row.id });
    if (old && old !== row.id) await dropFile(old);
    await audit(req.user.id, 'workspace.logo_changed', {});
    return { ok: true, workspace: ws };
  }));
  app.delete('/api/admin/workspace/logo', auth.requireAdmin, h(async (req) => {
    const old = (await getWorkspace()).logoFileId;
    const ws = await saveWorkspace({ logoFileId: null });
    if (old) await dropFile(old);
    await audit(req.user.id, 'workspace.logo_changed', { reset: true });
    return { ok: true, workspace: ws };
  }));

  // ---------- default channels ----------
  const generalId = async () => (await db.get("SELECT id FROM channels WHERE type = 'public' AND name = 'general' ORDER BY created_at LIMIT 1"))?.id || null;
  app.put('/api/admin/default-channels', auth.requireAdmin, h(async (req) => {
    const ids = [...new Set((Array.isArray(req.body?.channelIds) ? req.body.channelIds : []).map(String))].slice(0, 100);
    const valid = (await db.all("SELECT id FROM channels WHERE id IN (SELECT value FROM bz_each(?)) AND type = 'public' AND archived = 0", [JSON.stringify(ids)])).map((r) => r.id);
    const gen = await generalId();
    if (gen && !valid.includes(gen)) valid.push(gen); // #general always stays
    const before = await db.tx(async () => {
      const b = (await db.all("SELECT id FROM channels WHERE is_default = 1 AND type = 'public'")).map((r) => r.id);
      await db.run("UPDATE channels SET is_default = 0 WHERE is_default = 1 AND type = 'public' AND id NOT IN (SELECT value FROM bz_each(?))", [JSON.stringify(valid)]);
      await db.run('UPDATE channels SET is_default = 1 WHERE id IN (SELECT value FROM bz_each(?))', [JSON.stringify(valid)]);
      return b;
    });
    const changed = [...new Set([...before.filter((id) => !valid.includes(id)), ...valid.filter((id) => !before.includes(id))])];
    for (const id of changed) await rt.emitChannel(id);
    if (changed.length) await audit(req.user.id, 'workspace.default_channels_changed', { before, after: valid });
    return { ok: true, defaultChannelIds: valid };
  }));

  // ---------- policies for every client ----------
  views.extendBootstrap((user, payload) => {
    payload.policies = policies.publicPolicies();
    payload.permissions = permissionsFor(user);
  });
  // synchronous: the policies live in memory (see policies.js)
  function permissionsFor(u) {
    const p = policies.get();
    const guest = access.isGuest(u);
    return {
      createPublicChannel: !guest && policies.allows(p.channels.createPublic, u),
      createPrivateChannel: !guest && policies.allows(p.channels.createPrivate, u),
      mentionBroadcast: policies.allows(p.mentions.broadcast, u),
      invite: !guest && policies.allows(p.invites.who, u),
      manageUserGroups: !guest && policies.allows(p.userGroups.manage, u),
      editFullName: access.isAdmin(u) || p.names.editFull,
      editDisplayName: access.isAdmin(u) || p.names.editDisplay,
      admin: access.isAdmin(u),
      owner: access.isOwner(u),
    };
  }
  kit.permissionsFor = permissionsFor;
  app.get('/api/workspace/policies', auth.requireAuth, h((req) => ({ policies: policies.publicPolicies(), permissions: permissionsFor(req.user) })));
  bus.on('user.updated', ({ user, changes }) => { // role changes alter permissions
    if (user && changes && (changes.role || (Array.isArray(changes) && changes.includes('role')))) rt.toUser(user.id, 'workspace:permissions', permissionsFor(user));
  });
  bus.on('workspace.policies_changed', async () => {
    for (const u of await db.all(`SELECT ${access.USER_COLS} FROM users WHERE deactivated = 0 AND is_bot = 0`)) if (rt.isOnline(u.id)) rt.toUser(u.id, 'workspace:permissions', permissionsFor(u));
  });

  // ---------- enforcement ----------
  const windowText = (m) => (m >= 10080 ? `${Math.round(m / 10080)} semana${m >= 20160 ? 's' : ''}` : m >= 1440 ? `${Math.round(m / 1440)} día${m >= 2880 ? 's' : ''}`
    : m >= 60 ? `${Math.round(m / 60)} hora${m >= 120 ? 's' : ''}` : `${m} minuto${m === 1 ? '' : 's'}`);

  // Message pipeline: @channel/@here/@everyone threshold, group mentions by guests, edit window.
  messages.addValidator(({ user, text, edit, message }) => {
    if (!user || user.is_bot) return;
    const p = policies.get();
    const parsed = mentions.parse(text);
    if ((parsed.channel || parsed.here || parsed.everyone) && !policies.allows(p.mentions.broadcast, user)) {
      // an edit that keeps an already-present broadcast is fine
      const prev = edit && message ? mentions.parse(message.text) : null;
      const added = !prev || (parsed.channel && !prev.channel) || (parsed.here && !prev.here) || (parsed.everyone && !prev.everyone);
      if (added) {
        throw new util.AppError(p.mentions.broadcast === 'admins' ? 'Solo los administradores pueden usar @channel, @here y @everyone'
          : 'Los invitados no pueden usar @channel, @here ni @everyone', { status: 403, code: 'broadcast_restricted' });
      }
    }
    if (parsed.groups.length && access.isGuest(user)) throw new util.AppError('Los invitados no pueden mencionar grupos de usuarios', { status: 403, code: 'group_mention_restricted' });
    if (edit && message) {
      const mins = policies.windowMinutes(p.messages.editWindow);
      if (mins === 0) throw new util.AppError('En este espacio de trabajo no se pueden editar los mensajes', { status: 403, code: 'edit_window' });
      if (mins !== null && Date.now() - message.created_at > mins * 60e3) throw new util.AppError(`Ya no puedes editar este mensaje: solo se puede hasta ${windowText(mins)} después de enviarlo`, { status: 403, code: 'edit_window' });
    }
  });

  async function checkDelete(user, id) {
    if (!user || access.isAdmin(user) || user.is_bot) return; // admins and owners can always delete
    const m = await db.get('SELECT user_id, created_at FROM messages WHERE id = ?', [String(id || '')]);
    if (!m || m.user_id !== user.id) return; // the core decides (not found / not yours)
    const mins = policies.windowMinutes(policies.get().messages.deleteWindow);
    if (mins === 0) throw new util.AppError('En este espacio de trabajo solo los administradores pueden eliminar mensajes', { status: 403, code: 'delete_window' });
    if (mins !== null && Date.now() - m.created_at > mins * 60e3) throw new util.AppError(`Ya no puedes eliminar este mensaje: solo se puede hasta ${windowText(mins)} después de enviarlo`, { status: 403, code: 'delete_window' });
  }
  function checkCreateChannel(user, d) {
    if (!user || access.isGuest(user)) return; // the channels feature rejects guests itself
    const p = policies.get().channels;
    const priv = !!d.isPrivate;
    if (!policies.allows(priv ? p.createPrivate : p.createPublic, user)) {
      throw new util.AppError(priv ? 'En este espacio de trabajo solo los administradores pueden crear canales privados' : 'En este espacio de trabajo solo los administradores pueden crear canales públicos', { status: 403, code: 'create_restricted' });
    }
  }
  // guards may be async (await guard(u, d))
  const guards = {
    'message:delete': (u, d) => checkDelete(u, d.id),
    'channel:create': (u, d) => checkCreateChannel(u, d),
  };
  kit.guards = guards;

  // Socket packets are checked before the owning feature's handler runs (packet middleware).
  io.on('connection', (socket) => {
    socket.use((packet, next) => {
      const ev = packet[0];
      const guard = guards[ev];
      if (!guard) return next();
      const ack = typeof packet[packet.length - 1] === 'function' ? packet[packet.length - 1] : null;
      (async () => {
        const u = await access.getUser(socket.data.userId);
        await guard(u, util.isObj(packet[1]) ? packet[1] : {});
      })().then(() => next(), (e) => {
        if (e && e.expose) { if (ack) ack({ error: e.message, ...(e.code ? { code: e.code } : {}) }); return; }
        console.error('[admin guard]', e);
        next();
      });
      return undefined;
    });
  });

  // File rules (size / extensions) for message attachments: checked when the upload is registered.
  const origCreateFile = storage.createFile;
  storage.createFile = async function createFileWithPolicy(o = {}) {
    if ((o.kind === undefined || o.kind === 'file') && o.userId) {
      const u = await access.getUser(o.userId);
      if (u && !u.is_bot) {
        let size = Number(o.size);
        if (!Number.isFinite(size)) { try { size = fs.statSync(storage.pathOf(o.disk)).size; } catch { size = 0; } }
        const problem = policies.fileProblem(storage.fixName(o.name), size);
        if (problem) { storage.remove(o.disk); throw new util.AppError(problem, { status: 400, code: 'file_policy' }); }
      }
    }
    return origCreateFile.call(this, o);
  };
  kit.checkUpload = (name, size) => policies.fileProblem(name, size);

  // The same channel-creation and delete-window rules for every other path (Web API / personal tokens, MCP…).
  const origCreateChannel = conversations.createChannel;
  conversations.createChannel = async function createChannelWithPolicy(o = {}) {
    const u = o.createdBy ? await access.getUser(o.createdBy) : null;
    if (u) checkCreateChannel(u, { isPrivate: o.type === 'private' });
    return origCreateChannel.call(this, o);
  };
  const origDeleteMessage = messages.deleteMessage;
  messages.deleteMessage = async function deleteMessageWithPolicy(a, b) {
    const c = b === undefined ? {} : (a || {});
    const o = (b === undefined ? a : b) || {};
    if (!c.trusted) await checkDelete(c.user || (o.userId ? await access.getUser(o.userId) : null), o.id);
    return origDeleteMessage.call(this, a, b);
  };

}

module.exports = { register, DEFAULT_LOGO };
