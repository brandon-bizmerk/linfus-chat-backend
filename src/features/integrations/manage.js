// Management API for the Integraciones pages (session auth, same-origin):
//   GET    /api/integrations                         overview (apps, my tokens, webhooks I can manage, catalogs)
//   POST   /api/integrations/apps                    create app + bot user + bot token (admins)      -> secret shown once
//   GET    /api/integrations/apps/:id                app details incl. signing secret (admins)
//   PATCH  /api/integrations/apps/:id                name, description, scopes, events, interactivity, disabled
//   POST   /api/integrations/apps/:id/avatar         bot picture (multipart "file")
//   POST   /api/integrations/apps/:id/token          regenerate bot token                              -> secret shown once
//   POST   /api/integrations/apps/:id/secret         rotate signing secret
//   DELETE /api/integrations/apps/:id                uninstall (revokes tokens, commands, webhooks; deactivates the bot)
//   POST   /api/integrations/apps/:id/channels       {channelId} add the bot to a conversation you belong to
//   DELETE /api/integrations/apps/:id/channels/:cid  remove the bot
//   POST   /api/integrations/apps/:id/commands       {command, url, description, usageHint}
//   PATCH|DELETE /api/integrations/commands/:id
//   GET    /api/integrations/apps/:id/deliveries
//   POST   /api/integrations/tokens                  personal token (members/admins)                  -> secret shown once
//   DELETE /api/integrations/tokens/:id
//   GET    /api/integrations/webhooks?channelId=      POST {channelId, name, iconEmoji}  PATCH/DELETE /:id  POST /:id/test
//   GET    /api/integrations/image?url=               SSRF-safe image proxy for Block Kit / attachments / bot icons
const crypto = require('crypto');
const db = require('../../db');
const config = require('../../config');
const access = require('../../core/access');
const auth = require('../../core/auth');
const http = require('../../core/http');
const bots = require('../../core/bots');
const conversations = require('../../core/conversations');
const storage = require('../../core/storage');
const rt = require('../../core/realtime');
const audit = require('../../core/audit');
const { AppError, parseJson, limiter } = require('../../core/util');
const store = require('./store');
const scopes = require('./scopes');
const events = require('./events');
const outbound = require('./outbound');
const commands = require('./commands');
const webhooks = require('./webhooks');

const err = (msg, code = 'bad_request', status = 400) => new AppError(msg, { status, code });
const clamp = (v, n) => String(v ?? '').replace(/\u0000/g, '').trim().slice(0, n);
const MAX_TOKENS = 25;

async function loadApp(id) {
  const a = await store.appRow(String(id || ''));
  if (!a) throw err('Esa app no existe', 'not_found', 404);
  return a;
}
const adminOnly = (user) => { if (!access.isAdmin(user)) throw err('Solo los administradores pueden gestionar apps', 'forbidden', 403); };
const noGuests = (user) => { if (access.isGuest(user)) throw err('Los invitados no pueden usar integraciones', 'forbidden', 403); };

function checkedUrl(v) {
  const s = clamp(v, 2000);
  if (!s) return '';
  try { return outbound.checkUrl(s).href; } catch (e) { throw err(e.message || 'La URL no es válida', 'bad_url'); }
}

// App view as seen by `user`: private channels the viewer can't see are only counted, never named.
async function viewFor(user, a, opts) {
  const v = await store.appView(a, opts);
  const visible = [];
  for (const c of v.channels) if (await access.canSeeChannel(user, c.id)) visible.push(c);
  return { ...v, channels: visible, hiddenChannels: v.channels.length - visible.length };
}

function canManageWebhook(user, w) {
  if (access.isAdmin(user)) return true;
  return w.created_by === user.id;
}

async function webhooksFor(user, channelId) {
  const rows = channelId
    ? await db.all('SELECT * FROM int_webhooks WHERE channel_id = ? AND revoked_at IS NULL ORDER BY created_at DESC, id DESC', [channelId])
    : await db.all('SELECT * FROM int_webhooks WHERE revoked_at IS NULL ORDER BY created_at DESC, id DESC');
  const out = [];
  for (const w of rows) {
    const ch = await access.getChannel(w.channel_id);
    if (ch && (await access.canSeeChannel(user, ch)) && (access.isAdmin(user) || (await access.isMember(user, ch)))) out.push(w);
  }
  return out;
}
const webhookViews = (rows) => Promise.all(rows.map(store.webhookView));

// ---- image proxy cache (small, in memory)
const imgCache = new Map(); let imgBytes = 0;
function cachePut(k, v) {
  imgCache.set(k, v); imgBytes += v.body.length;
  while (imgBytes > 20 * 1024 * 1024 || imgCache.size > 200) { const [ok, ov] = imgCache.entries().next().value; imgCache.delete(ok); imgBytes -= ov.body.length; }
}
function sniffImage(b) {
  if (b.length > 8 && b.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 6 && b.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
  if (b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function register(ctx) {
  const { app } = ctx;
  const h = http.handler;
  const A = auth.requireAuth;
  const imgLimiter = limiter({ max: 240, windowMs: 60e3 });

  app.get('/api/integrations', A, h(async (req) => {
    const u = req.user;
    const admin = access.isAdmin(u);
    const guest = access.isGuest(u);
    const base = config.baseUrl(req);
    const apps = [];
    if (!guest) {
      for (const a of await store.listApps()) {
        const v = await viewFor(u, a);
        if (admin) { apps.push(v); continue; }
        // command Request URLs are often bearer secrets (n8n/Make/Zapier hooks): admins only
        const commands = v.commands.map((c) => ({ id: c.id, command: c.command, description: c.description, usageHint: c.usageHint }));
        apps.push({ id: v.id, name: v.name, description: v.description, botUserId: v.botUserId, avatarUrl: v.avatarUrl, disabled: v.disabled, commands, channels: v.channels, hiddenChannels: v.hiddenChannels });
      }
    }
    const tokenRows = guest ? [] : await db.all(`SELECT * FROM int_tokens WHERE kind = 'user' AND revoked_at IS NULL AND ${admin && req.query.all ? 'TRUE' : 'user_id = ?'} ORDER BY created_at DESC, id DESC`, admin && req.query.all ? [] : [u.id]);
    const tokens = [];
    for (const t of tokenRows) tokens.push({ ...store.tokenView(t), ownerName: admin ? ((await access.getUser(t.user_id)) || {}).name : undefined });
    return {
      canManageApps: admin,
      canUse: !guest,
      baseUrl: base,
      mcpUrl: `${base}/mcp`,
      apiUrl: `${base}/api/slack/`,
      apps,
      tokens,
      webhooks: guest ? [] : await webhookViews(await webhooksFor(u, req.query.channelId ? String(req.query.channelId) : null)),
      scopes: scopes.CATALOG,
      botDefaultScopes: scopes.BOT_DEFAULT,
      userDefaultScopes: scopes.USER_DEFAULT,
      events: events.EVENTS,
      privateTargetsAllowed: outbound.privateAllowed(),
    };
  }));

  // ---------- apps
  app.post('/api/integrations/apps', A, h(async (req) => {
    adminOnly(req.user);
    const name = clamp(req.body && req.body.name, 60);
    if (!name) throw err('Escribe un nombre para la app');
    if ((await store.listApps()).length >= 100) throw err('Llegaste al máximo de 100 apps');
    const id = `app_${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`;
    const description = clamp(req.body.description, 300);
    const bot = await bots.ensure(id, { name, title: description.slice(0, 100), ownerId: req.user.id });
    const sc = scopes.clean(req.body.scopes && req.body.scopes.length ? req.body.scopes : scopes.BOT_DEFAULT, 'bot');
    const secret = await db.tx(async () => {
      await db.run(`INSERT INTO int_apps (id, name, description, bot_user_id, created_by, created_at, signing_secret, verification_token, scopes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id, name, description, bot.id, req.user.id, Date.now(), crypto.randomBytes(32).toString('hex'), store.rand(18), JSON.stringify(sc)]);
      return (await store.createToken({ kind: 'bot', userId: bot.id, appId: id, name, scopes: sc, createdBy: req.user.id })).secret;
    });
    await audit(req.user.id, 'app.create', { appId: id, name });
    return { app: await viewFor(req.user, await store.appRow(id), { secrets: true }), token: secret };
  }));

  app.get('/api/integrations/apps/:id', A, h(async (req) => {
    adminOnly(req.user);
    return { app: await viewFor(req.user, await loadApp(req.params.id), { secrets: true }) };
  }));

  app.patch('/api/integrations/apps/:id', A, h(async (req) => {
    adminOnly(req.user);
    const a = await loadApp(req.params.id);
    const b = req.body || {};
    const sets = {}; const changes = [];
    let botChanged = false;
    if (b.name !== undefined) {
      const name = clamp(b.name, 60);
      if (!name) throw err('Escribe un nombre para la app');
      if (name !== a.name) { sets.name = name; changes.push('name'); }
    }
    if (b.description !== undefined) sets.description = clamp(b.description, 300);
    if (b.scopes !== undefined) {
      const sc = scopes.clean(b.scopes, 'bot');
      sets.scopes = JSON.stringify(sc);
      changes.push('scopes');
    }
    if (b.botEvents !== undefined) {
      const list = events.cleanEvents(b.botEvents);
      sets.bot_events = JSON.stringify(list);
      // newly subscribed events bring the scopes they need (as in Slack); removing a scope later stops those events
      const before = new Set(events.cleanEvents(parseJson(a.bot_events, [])));
      const current = sets.scopes !== undefined ? parseJson(sets.scopes, []) : parseJson(a.scopes, []);
      const add = events.requiredScopes(list.filter((e) => !before.has(e))).filter((sc) => !current.includes(sc));
      if (add.length) {
        sets.scopes = JSON.stringify(scopes.clean([...current, ...add], 'bot'));
        changes.push('scopes');
      }
      changes.push('events');
    }
    if (b.interactivityUrl !== undefined) { sets.interactivity_url = checkedUrl(b.interactivityUrl) || null; changes.push('interactivity'); }
    if (b.disabled !== undefined) { sets.disabled = b.disabled ? 1 : 0; changes.push(b.disabled ? 'disabled' : 'enabled'); }
    let verification = null;
    if (b.eventsUrl !== undefined) {
      const url = checkedUrl(b.eventsUrl);
      if (!url) { sets.events_url = null; sets.events_verified_at = null; sets.events_enabled = 0; } else if (url !== a.events_url || !a.events_verified_at || b.reverify) {
        // outgoing HTTP (url_verification) before any write: never inside a db.tx
        verification = await events.verifyUrl(a, url);
        if (!verification.ok) throw err(`No pudimos verificar la URL: ${verification.error}`, 'url_verification_failed');
        sets.events_url = url; sets.events_verified_at = Date.now();
      }
      changes.push('events_url');
    }
    if (b.eventsEnabled !== undefined) {
      const url = sets.events_url !== undefined ? sets.events_url : a.events_url;
      if (b.eventsEnabled && !url) throw err('Primero agrega y verifica la URL de eventos');
      sets.events_enabled = b.eventsEnabled ? 1 : 0;
    }
    const keys = Object.keys(sets);
    if (keys.length) {
      await db.tx(async () => {
        if (sets.name !== undefined) { await db.run('UPDATE users SET name = ? WHERE id = ?', [sets.name, a.bot_user_id]); botChanged = true; }
        if (sets.description !== undefined) { await db.run('UPDATE users SET title = ? WHERE id = ?', [sets.description.slice(0, 100), a.bot_user_id]); botChanged = true; }
        if (sets.scopes !== undefined) await db.run("UPDATE int_tokens SET scopes = ? WHERE app_id = ? AND kind = 'bot' AND revoked_at IS NULL", [sets.scopes, a.id]);
        await db.run(`UPDATE int_apps SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => sets[k]), a.id]);
      });
    }
    if (botChanged) await rt.userChanged(a.bot_user_id);
    if (changes.length) await audit(req.user.id, 'app.update', { appId: a.id, changes });
    return { app: await viewFor(req.user, await store.appRow(a.id), { secrets: true }), verified: !!(verification && verification.ok) };
  }));

  const avatarUpload = storage.uploader({ maxFiles: 1, maxBytes: 5 * 1024 * 1024 });
  app.post('/api/integrations/apps/:id/avatar', A, (req, res, next) => {
    if (!access.isAdmin(req.user)) return res.status(403).json({ error: 'Solo los administradores pueden gestionar apps', code: 'forbidden' });
    avatarUpload.single('file')(req, res, (e) => (e ? http.sendError(res, e) : next()));
  }, h(async (req) => {
    const a = await loadApp(req.params.id);
    if (!req.file) throw err('No llegó ninguna imagen');
    const f = await storage.createFile({ disk: req.file.filename, name: req.file.originalname, size: req.file.size, mime: req.file.mimetype, userId: a.bot_user_id, kind: 'avatar' });
    if (!/^image\/(png|jpeg|gif|webp)$/.test(f.mime)) { await db.run('DELETE FROM files WHERE id = ?', [f.id]); storage.remove(f.disk); throw err('Sube una imagen PNG, JPG, GIF o WebP'); }
    const old = (await access.getUser(a.bot_user_id)).avatar_file_id;
    await db.run('UPDATE users SET avatar_file_id = ? WHERE id = ?', [f.id, a.bot_user_id]);
    if (old) { const of = await storage.getFile(old); if (of) { await db.run('DELETE FROM files WHERE id = ?', [of.id]); storage.remove(of.disk); } }
    await rt.userChanged(a.bot_user_id);
    return { app: await viewFor(req.user, await store.appRow(a.id)) };
  }));

  app.post('/api/integrations/apps/:id/token', A, h(async (req) => {
    adminOnly(req.user);
    const a = await loadApp(req.params.id);
    const secret = await db.tx(async () => {
      await db.run("UPDATE int_tokens SET revoked_at = ? WHERE app_id = ? AND kind = 'bot' AND revoked_at IS NULL", [Date.now(), a.id]);
      return (await store.createToken({ kind: 'bot', userId: a.bot_user_id, appId: a.id, name: a.name, scopes: parseJson(a.scopes, []), createdBy: req.user.id })).secret;
    });
    await audit(req.user.id, 'app.token_regenerated', { appId: a.id });
    return { app: await viewFor(req.user, await store.appRow(a.id), { secrets: true }), token: secret };
  }));

  app.post('/api/integrations/apps/:id/secret', A, h(async (req) => {
    adminOnly(req.user);
    const a = await loadApp(req.params.id);
    await db.run('UPDATE int_apps SET signing_secret = ? WHERE id = ?', [crypto.randomBytes(32).toString('hex'), a.id]);
    await audit(req.user.id, 'app.secret_rotated', { appId: a.id });
    return { app: await viewFor(req.user, await store.appRow(a.id), { secrets: true }) };
  }));

  app.delete('/api/integrations/apps/:id', A, h(async (req) => {
    adminOnly(req.user);
    const a = await loadApp(req.params.id);
    const now = Date.now();
    await db.tx(async () => {
      await db.run('UPDATE int_apps SET deleted_at = ?, events_enabled = 0 WHERE id = ?', [now, a.id]);
      await db.run('UPDATE int_tokens SET revoked_at = ? WHERE app_id = ? AND revoked_at IS NULL', [now, a.id]);
      await db.run('UPDATE int_webhooks SET revoked_at = ? WHERE app_id = ? AND revoked_at IS NULL', [now, a.id]);
      await db.run('DELETE FROM int_commands WHERE app_id = ?', [a.id]);
      await db.run('UPDATE users SET deactivated = 1 WHERE id = ?', [a.bot_user_id]);
    });
    for (const r of await db.all('SELECT channel_id FROM channel_members WHERE user_id = ?', [a.bot_user_id])) {
      await conversations.removeMember(r.channel_id, a.bot_user_id, { actorId: req.user.id, silent: true });
    }
    await rt.userChanged(a.bot_user_id);
    await audit(req.user.id, 'app.delete', { appId: a.id, name: a.name });
    return { ok: true };
  }));

  app.post('/api/integrations/apps/:id/channels', A, h(async (req) => {
    noGuests(req.user);
    const a = await loadApp(req.params.id);
    if (a.disabled) throw err('Esta app está desactivada');
    const ch = await access.getChannel(String((req.body && req.body.channelId) || ''));
    if (!ch || !(await access.canSeeChannel(req.user, ch)) || !(await access.isMember(req.user, ch))) throw err('Únete a la conversación para agregar la app', 'forbidden', 403);
    if (ch.archived) throw err('Canal archivado');
    if (ch.type === 'dm' || ch.type === 'group') throw err('Las apps se agregan a canales');
    await conversations.addMembers(ch, [a.bot_user_id], { actorId: req.user.id });
    await audit(req.user.id, 'app.channel_add', { appId: a.id, channelId: ch.id });
    return { ok: true };
  }));

  app.delete('/api/integrations/apps/:id/channels/:cid', A, h(async (req) => {
    noGuests(req.user);
    const a = await loadApp(req.params.id);
    const ch = await access.getChannel(String(req.params.cid));
    if (!ch || !(await access.canSeeChannel(req.user, ch)) || !(access.isAdmin(req.user) || (await access.isMember(req.user, ch)))) throw err('No tienes acceso a esta conversación', 'forbidden', 403);
    await conversations.removeMember(ch, a.bot_user_id, { actorId: req.user.id });
    await audit(req.user.id, 'app.channel_remove', { appId: a.id, channelId: ch.id });
    return { ok: true };
  }));

  app.get('/api/integrations/apps/:id/deliveries', A, h(async (req) => {
    adminOnly(req.user);
    const a = await loadApp(req.params.id);
    return { deliveries: await store.listDeliveries(a.id, 50) };
  }));

  // ---------- commands
  // Validation + duplicate check; call inside the db.tx that writes, so two admins can't take the same name.
  async function commandInput(b, existingId = null) {
    const command = clamp(b.command, 32).toLowerCase().replace(/^\/?/, '/');
    if (!commands.COMMAND_RE.test(command)) throw err('El comando debe empezar con / y usar solo letras, números, - o _ (máx. 32)');
    if (commands.RESERVED.has(command)) throw err(`${command} ya es un comando de Bizmerk`);
    const dup = await db.get('SELECT id FROM int_commands WHERE command = ?', [command]);
    if (dup && dup.id !== existingId) throw err(`Ya existe el comando ${command}`);
    const url = checkedUrl(b.url);
    if (!url) throw err('Agrega la URL que recibirá el comando');
    return { command, url, description: clamp(b.description, 140), usageHint: clamp(b.usageHint, 100) };
  }
  app.post('/api/integrations/apps/:id/commands', A, h(async (req) => {
    adminOnly(req.user);
    const a = await loadApp(req.params.id);
    const c = await db.tx(async () => {
      const ci = await commandInput(req.body || {});
      const id = `cmd_${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`;
      await db.run('INSERT INTO int_commands (id, command, app_id, url, description, usage_hint, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [id, ci.command, a.id, ci.url, ci.description, ci.usageHint, req.user.id, Date.now()]);
      const fresh = await store.appRow(a.id);
      const sc = parseJson(fresh ? fresh.scopes : a.scopes, []);
      if (!sc.includes('commands')) await db.run('UPDATE int_apps SET scopes = ? WHERE id = ?', [JSON.stringify([...sc, 'commands']), a.id]);
      return ci;
    });
    await audit(req.user.id, 'app.command_create', { appId: a.id, command: c.command });
    rt.toAll('commands:changed', {});
    return { app: await viewFor(req.user, await store.appRow(a.id)) };
  }));
  app.patch('/api/integrations/commands/:id', A, h(async (req) => {
    adminOnly(req.user);
    const { cur, c } = await db.tx(async () => {
      const row = await db.get('SELECT * FROM int_commands WHERE id = ?', [String(req.params.id)]);
      if (!row) throw err('Ese comando no existe', 'not_found', 404);
      const ci = await commandInput({ command: row.command, url: row.url, description: row.description, usageHint: row.usage_hint, ...(req.body || {}) }, row.id);
      await db.run('UPDATE int_commands SET command = ?, url = ?, description = ?, usage_hint = ? WHERE id = ?', [ci.command, ci.url, ci.description, ci.usageHint, row.id]);
      return { cur: row, c: ci };
    });
    await audit(req.user.id, 'app.command_update', { appId: cur.app_id, command: c.command });
    rt.toAll('commands:changed', {});
    return { app: await viewFor(req.user, await store.appRow(cur.app_id)) };
  }));
  app.delete('/api/integrations/commands/:id', A, h(async (req) => {
    adminOnly(req.user);
    const r = await db.run('DELETE FROM int_commands WHERE id = ? RETURNING app_id, command', [String(req.params.id)]);
    const cur = r.rows && r.rows[0];
    if (!cur) throw err('Ese comando no existe', 'not_found', 404);
    await audit(req.user.id, 'app.command_delete', { appId: cur.app_id, command: cur.command });
    rt.toAll('commands:changed', {});
    return { ok: true };
  }));

  // ---------- personal tokens
  app.post('/api/integrations/tokens', A, h(async (req) => {
    noGuests(req.user);
    auth.rateLimit(`tok:${req.user.id}`, { max: 10, windowMs: 60e3 });
    const name = clamp(req.body && req.body.name, 60) || 'Token personal';
    const sc = scopes.clean(req.body.scopes && req.body.scopes.length ? req.body.scopes : scopes.USER_DEFAULT, 'user');
    // count + insert in one transaction: the limit holds under concurrent requests
    const { row, secret } = await db.tx(async () => {
      const { n } = await db.get("SELECT COUNT(*) AS n FROM int_tokens WHERE user_id = ? AND kind = 'user' AND revoked_at IS NULL", [req.user.id]);
      if (n >= MAX_TOKENS) throw err(`Puedes tener máximo ${MAX_TOKENS} tokens activos. Revoca alguno.`);
      if (!sc.length) throw err('Elige al menos un permiso');
      return store.createToken({ kind: 'user', userId: req.user.id, name, scopes: sc, createdBy: req.user.id });
    });
    await audit(req.user.id, 'token.create', { tokenId: row.id, name, scopes: sc });
    return { token: store.tokenView(row), secret };
  }));
  app.delete('/api/integrations/tokens/:id', A, h(async (req) => {
    const t = await db.get("SELECT * FROM int_tokens WHERE id = ? AND kind = 'user' AND revoked_at IS NULL", [String(req.params.id)]);
    if (!t || (t.user_id !== req.user.id && !access.isAdmin(req.user))) throw err('Ese token no existe', 'not_found', 404);
    await db.run('UPDATE int_tokens SET revoked_at = ? WHERE id = ?', [Date.now(), t.id]);
    await audit(req.user.id, 'token.revoke', { tokenId: t.id, ownerId: t.user_id });
    return { ok: true };
  }));

  // ---------- webhooks
  app.get('/api/integrations/webhooks', A, h(async (req) => {
    noGuests(req.user);
    return { webhooks: await webhookViews(await webhooksFor(req.user, req.query.channelId ? String(req.query.channelId) : null)) };
  }));
  app.post('/api/integrations/webhooks', A, h(async (req) => {
    noGuests(req.user);
    auth.rateLimit(`whk:${req.user.id}`, { max: 10, windowMs: 60e3 });
    const b = req.body || {};
    const ch = await access.getChannel(String(b.channelId || ''));
    if (!ch || !(await access.canSeeChannel(req.user, ch)) || !(await access.isMember(req.user, ch))) throw err('Únete a la conversación para crear un webhook', 'forbidden', 403);
    if (ch.archived) throw err('Canal archivado');
    if (ch.posting_policy === 'admins' && !access.isAdmin(req.user)) throw err('Solo los administradores pueden publicar en este canal', 'forbidden', 403);
    let appId = null;
    if (b.appId) { adminOnly(req.user); appId = (await loadApp(b.appId)).id; }
    const { row, secret } = await db.tx(async () => {
      const { n } = await db.get('SELECT COUNT(*) AS n FROM int_webhooks WHERE channel_id = ? AND revoked_at IS NULL', [ch.id]);
      if (n >= 20) throw err('Esta conversación ya tiene 20 webhooks');
      return store.createWebhook({ channelId: ch.id, name: clamp(b.name, 80) || 'Webhook entrante', iconEmoji: clamp(b.iconEmoji, 64), appId, createdBy: req.user.id });
    });
    await audit(req.user.id, 'webhook.create', { webhookId: row.id, channelId: ch.id });
    return { webhook: await store.webhookView(row), url: `${config.baseUrl(req)}/hooks/${secret}` };
  }));
  const loadHook = async (req) => {
    const w = await db.get('SELECT * FROM int_webhooks WHERE id = ? AND revoked_at IS NULL', [String(req.params.id)]);
    const ch = w ? await access.getChannel(w.channel_id) : null;
    if (!w || !ch || !(await access.canSeeChannel(req.user, ch)) || !canManageWebhook(req.user, w)) throw err('Ese webhook no existe', 'not_found', 404);
    return w;
  };
  app.patch('/api/integrations/webhooks/:id', A, h(async (req) => {
    noGuests(req.user);
    const w = await loadHook(req);
    const b = req.body || {};
    await db.run('UPDATE int_webhooks SET name = ?, icon_emoji = ? WHERE id = ?', [b.name !== undefined ? clamp(b.name, 80) || 'Webhook entrante' : w.name, b.iconEmoji !== undefined ? clamp(b.iconEmoji, 64) : w.icon_emoji, w.id]);
    return { webhook: await store.webhookView(await db.get('SELECT * FROM int_webhooks WHERE id = ?', [w.id])) };
  }));
  app.delete('/api/integrations/webhooks/:id', A, h(async (req) => {
    noGuests(req.user);
    const w = await loadHook(req);
    await db.run('UPDATE int_webhooks SET revoked_at = ? WHERE id = ?', [Date.now(), w.id]);
    await audit(req.user.id, 'webhook.revoke', { webhookId: w.id, channelId: w.channel_id });
    return { ok: true };
  }));
  app.post('/api/integrations/webhooks/:id/test', A, h(async (req) => {
    noGuests(req.user);
    const w = await loadHook(req);
    auth.rateLimit(`whktest:${req.user.id}`, { max: 5, windowMs: 60e3 });
    try {
      await webhooks.deliver(w, { text: `:white_check_mark: Prueba del webhook *${w.name || 'Webhook entrante'}*: la conexión funciona.` });
    } catch (e) { throw err(e.error === 'channel_is_archived' ? 'Canal archivado' : 'No se pudo enviar la prueba'); }
    return { ok: true };
  }));

  // ---------- image proxy
  app.get('/api/integrations/image', A, async (req, res) => {
    if (imgLimiter(req.user.id)) return res.status(429).end();
    let u;
    try { u = outbound.checkUrl(String(req.query.url || '')).href; } catch { return res.status(400).end(); }
    const send = (v) => {
      res.setHeader('Content-Type', v.type);
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.end(v.body);
    };
    const hit = imgCache.get(u);
    if (hit) return send(hit);
    try {
      const r = await outbound.request(u, { method: 'GET', timeoutMs: 6000, maxBytes: 5 * 1024 * 1024, headers: { Accept: 'image/*' } });
      const type = r.status === 200 ? sniffImage(r.body) : null;
      if (!type) return res.status(404).end();
      const v = { type, body: r.body };
      cachePut(u, v);
      return send(v);
    } catch {
      return res.status(404).end();
    }
  });
}

module.exports = { register };
