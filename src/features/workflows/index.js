// Feature #12 — Workflow Builder ("Flujos de trabajo").
// Triggers: atajo en un canal, alguien se une a un canal, reacción con un emoji, programado (una vez / recurrente),
// webhook entrante con variables. Steps: enviar mensaje (canal / persona / quien lo ejecutó), formulario, esperar,
// reacción, elemento de lista (si hay listas), solicitud web (SSRF-safe) y condición si/entonces.
// Privacy: only editors (creator, collaborators, workspace admins — never guests) see definitions and run history;
// people only see shortcuts of channels they belong to and that they are allowed to run.
const crypto = require('crypto');
const schema = require('./schema');
const { nextOccurrence } = require('./schedule');
const { createEngine } = require('./engine');
const safeHttp = require('./safe-http');

async function register(ctx) {
  const { on, app, db, access, util, jobs, bus, rt, audit, views } = ctx;
  const { AppError, parseJson, newId } = util;
  const engine = createEngine(ctx);
  const err = (msg, code = 'forbidden', status = 403) => new AppError(msg, { status, code });

  // ---------- settings & permissions ----------
  const settings = async () => ({ creators: 'everyone', ...((await db.getSetting('workflows.settings', {})) || {}) });
  const canCreate = async (u) => !!u && !access.isGuest(u) && !u.is_bot && ((await settings()).creators === 'everyone' || access.isAdmin(u));
  const isCollaborator = async (u, wf) => !!(await db.get('SELECT 1 AS x FROM workflow_collaborators WHERE workflow_id = ? AND user_id = ?', [wf.id, u.id]));
  const isEditor = async (u, wf) => !!u && !!wf && !access.isGuest(u) && !u.is_bot
    && (wf.created_by === u.id || access.isAdmin(u) || (await isCollaborator(u, wf)));
  const canDelete = async (u, wf) => (await isEditor(u, wf)) && (wf.created_by === u.id || access.isAdmin(u));

  async function canRunShortcut(u, wf, channelId) {
    if (!u || !wf || wf.status !== 'published' || wf.trigger_type !== 'shortcut') return false;
    if (!channelId || wf.channel_id !== channelId) return false;
    const ch = await access.getChannel(channelId);
    if (!ch || ch.archived || !(await access.isMember(u, ch))) return false;
    return (await allowedByRunAccess(u, wf)) && (await editorSees(wf, ch));
  }
  // A workflow only listens to a channel while one of its editors (creator / collaborators, never guests) can still
  // see it: someone removed from a private channel must not keep receiving its messages through their workflow.
  async function editorSees(wf, ch) {
    for (const id of await engine.editorIds(wf)) {
      const e = await access.getUser(id);
      if (!!e && !e.is_bot && !access.isGuest(e) && access.isActive(e) && (await access.canSeeChannel(e, ch))) return true;
    }
    return false;
  }
  async function allowedByRunAccess(u, wf) {
    if (wf.run_access === 'members') return !access.isGuest(u);
    if (wf.run_access === 'collaborators') return isEditor(u, wf);
    return true;
  }

  const getWf = async (id) => db.get('SELECT * FROM workflows WHERE id = ?', [String(id || '')]);
  async function editable(user, id) {
    const wf = await getWf(id);
    if (!wf || !(await isEditor(user, wf))) throw err('No encontramos ese flujo de trabajo o no tienes permiso para editarlo', 'not_found', 404);
    return wf;
  }

  const draftOf = (wf) => ({ trigger: schema.normTrigger(parseJson(wf.trigger, {})), steps: schema.normSteps(parseJson(wf.steps, [])) });
  const hasChanges = (wf) => wf.status === 'published' && (wf.trigger !== wf.pub_trigger || wf.steps !== wf.pub_steps);

  // ---------- views ----------
  async function statsFor(ids) {
    if (!ids.length) return new Map();
    const since = Date.now() - 30 * 86400e3;
    const rows = await db.all(`SELECT workflow_id AS id, COUNT(*) AS runs, SUM((status = 'failed')::int) AS failed, MAX(started_at) AS last
      FROM workflow_runs WHERE workflow_id IN (SELECT value FROM bz_each(?)) AND started_at >= ? GROUP BY workflow_id`, [JSON.stringify(ids), since]);
    return new Map(rows.map((r) => [r.id, { ...r, runs: Number(r.runs), failed: r.failed === null ? 0 : Number(r.failed), last: r.last === null ? null : Number(r.last) }]));
  }

  async function summary(user, wf, stats) {
    const d = draftOf(wf);
    const s = stats ? stats.get(wf.id) : null;
    const liveTrigger = wf.status === 'published' ? schema.normTrigger(parseJson(wf.pub_trigger, {})) : d.trigger;
    return {
      id: wf.id,
      name: wf.name,
      description: wf.description,
      icon: wf.icon,
      color: wf.color,
      status: wf.status,
      triggerType: liveTrigger.type || null,
      channelId: liveTrigger.channelId || null,
      runAccess: wf.run_access,
      createdBy: wf.created_by,
      createdAt: wf.created_at,
      updatedAt: wf.updated_at,
      updatedBy: wf.updated_by,
      publishedAt: wf.published_at,
      version: wf.pub_version,
      stepCount: schema.flatten(d.steps).length,
      hasChanges: hasChanges(wf),
      canEdit: await isEditor(user, wf),
      canDelete: await canDelete(user, wf),
      runs30d: s ? s.runs : 0,
      failures30d: s ? s.failed || 0 : 0,
      lastRunAt: s ? s.last : null,
    };
  }

  async function full(user, wf) {
    const d = draftOf(wf);
    const problems = schema.problems({ name: wf.name, ...d }, { listsAvailable: !!engine.listsApi() });
    let nextRunAt = null;
    if (wf.status === 'published' && wf.trigger_type === 'schedule') {
      const j = await jobs.get(`wfsched:${wf.id}`);
      nextRunAt = j && j.status === 'pending' ? j.run_at : null;
    }
    return {
      ...(await summary(user, wf, await statsFor([wf.id]))),
      trigger: d.trigger,
      steps: d.steps,
      publishedTrigger: wf.pub_trigger ? parseJson(wf.pub_trigger, null) : null,
      collaborators: (await db.all('SELECT user_id FROM workflow_collaborators WHERE workflow_id = ? ORDER BY added_at', [wf.id])).map((r) => r.user_id),
      webhookPath: wf.webhook_token ? `/api/workflows/triggers/${wf.webhook_token}` : null,
      problems,
      nextRunAt,
    };
  }
  async function summaries(user, rows, stats) {
    const out = [];
    for (const wf of rows) out.push(await summary(user, wf, stats));
    return out;
  }

  const shortcutView = (wf) => ({ id: wf.id, name: wf.name, description: wf.description, icon: wf.icon, color: wf.color, channelId: wf.channel_id });

  // Published shortcuts `user` may run in the given channels.
  async function runnableShortcuts(user, channelIds) {
    const ids = [...(channelIds || [])];
    if (!ids.length) return [];
    const rows = await db.all(`SELECT * FROM workflows WHERE status = 'published' AND trigger_type = 'shortcut'
      AND channel_id IN (SELECT value FROM bz_each(?)) ORDER BY lower(name), name`, [JSON.stringify(ids)]);
    const out = [];
    for (const wf of rows) if (await canRunShortcut(user, wf, wf.channel_id)) out.push(shortcutView(wf));
    return out;
  }

  // Tell clients to refresh: editors get 'workflow:changed'; members of affected channels get 'workflow:channel'.
  async function broadcastChange(wf, { deleted = false, channels = [] } = {}) {
    await engine.notifyEditors(wf, 'workflow:changed', { id: wf.id, deleted });
    const admins = (await db.all("SELECT id FROM users WHERE role IN ('owner','admin') AND deactivated = 0")).map((r) => r.id);
    rt.toUsers(admins, 'workflow:changed', { id: wf.id, deleted });
    for (const c of new Set(channels.filter(Boolean))) rt.toChannel(c, 'workflow:channel', { channelId: c });
  }

  // ---------- validation of references on save ----------
  // Literal channels that message steps post to (the bot may only post where the editor could post).
  const messageTargets = (def) => new Set(schema.flatten(def.steps).map(({ step }) => step)
    .filter((s) => s.type === 'message' && s.target === 'channel' && schema.CHANNEL_ID_RE.test(s.channel)).map((s) => s.channel));
  async function checkNewRefs(user, def, prevDef) {
    const now = schema.referencedIds(def);
    const before = prevDef ? schema.referencedIds(prevDef) : { channels: new Set(), users: new Set() };
    for (const id of now.channels) {
      if (before.channels.has(id)) continue;
      const ch = await access.getChannel(id);
      if (!ch || (ch.type !== 'public' && ch.type !== 'private') || !(await access.canSeeChannel(user, ch))) throw err('No tienes acceso a uno de los canales elegidos', 'bad_channel', 400);
      if (ch.archived) throw err(`El canal #${ch.name} está archivado`, 'archived', 400);
    }
    const postedBefore = prevDef ? messageTargets(prevDef) : new Set();
    for (const id of messageTargets(def)) {
      if (postedBefore.has(id)) continue;
      const ch = await access.getChannel(id);
      if (!ch || !(await access.canPost(user, ch))) throw err(`Solo puedes enviar mensajes a canales en los que tú puedes publicar${ch && ch.name ? ` (#${ch.name})` : ''}`, 'bad_channel', 400);
    }
    for (const id of now.users) {
      if (before.users.has(id)) continue;
      const u = await access.getUser(id);
      if (!u || u.is_bot || !access.isActive(u) || !(await access.canSeeUser(user, id))) throw err('Una de las personas elegidas no está disponible', 'bad_user', 400);
    }
  }

  const tokenNew = () => `wh${crypto.randomBytes(20).toString('hex')}`;
  const noNul = (s) => String(s ?? '').replace(/\u0000/g, '');

  async function applyEdits(user, wf, d) {
    const sets = {};
    if (d.name !== undefined) {
      const name = noNul(util.clampStr(d.name, 80)).trim();
      if (!name) throw err('Ponle un nombre al flujo de trabajo', 'bad_name', 400);
      sets.name = name;
    }
    if (d.description !== undefined) sets.description = noNul(util.clampStr(d.description, 300));
    if (d.icon !== undefined) { const i = noNul(util.clampStr(d.icon, 16)).trim(); sets.icon = /^[^\s<>"'`]{1,16}$/u.test(i) ? i : '⚡'; }
    if (d.color !== undefined) sets.color = schema.COLORS.includes(d.color) ? d.color : 'navy';
    if (d.runAccess !== undefined) sets.run_access = schema.RUN_ACCESS.includes(d.runAccess) ? d.runAccess : 'everyone';
    const prev = wf ? draftOf(wf) : null;
    const next = {
      trigger: d.trigger !== undefined ? schema.normTrigger(d.trigger) : prev ? prev.trigger : schema.normTrigger({}),
      steps: d.steps !== undefined ? schema.normSteps(d.steps) : prev ? prev.steps : [],
    };
    await checkNewRefs(user, next, prev);
    // JSON.stringify escapes NUL as \u0000, which PostgreSQL TEXT accepts; strip it anyway (it can't render).
    const tJson = JSON.stringify(next.trigger).replace(/\\u0000/g, ''); const sJson = JSON.stringify(next.steps).replace(/\\u0000/g, '');
    if (tJson.length > 20000 || sJson.length > 200000) throw err('El flujo de trabajo es demasiado grande', 'too_large', 400);
    sets.trigger = tJson; sets.steps = sJson;
    if (next.trigger.type === 'webhook' && !(wf && wf.webhook_token)) sets.webhook_token = tokenNew();
    return sets;
  }

  async function setCollaborators(user, wf, ids) {
    const list = [...new Set((Array.isArray(ids) ? ids : []).map(String))].filter((id) => id !== wf.created_by).slice(0, 50);
    const current = new Set((await db.all('SELECT user_id FROM workflow_collaborators WHERE workflow_id = ?', [wf.id])).map((r) => r.user_id));
    for (const id of list) {
      if (current.has(id)) continue;
      const u = await access.getUser(id);
      if (!u || u.is_bot || access.isGuest(u) || !access.isActive(u)) throw err('Solo puedes agregar como colaboradores a miembros del equipo (no invitados)', 'bad_user', 400);
    }
    await db.tx(async () => {
      await db.run('DELETE FROM workflow_collaborators WHERE workflow_id = ? AND user_id NOT IN (SELECT value FROM bz_each(?))', [wf.id, JSON.stringify(list)]);
      for (const id of list) {
        await db.run('INSERT INTO workflow_collaborators (workflow_id, user_id, added_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [wf.id, id, Date.now()]);
      }
    });
    return list;
  }

  // ---------- scheduling ----------
  async function scheduleNext(wf, after = Date.now()) {
    const t = schema.normTrigger(parseJson(wf.pub_trigger, {}));
    if (wf.status !== 'published' || t.type !== 'schedule') { await jobs.cancel(`wfsched:${wf.id}`); return null; }
    const at = nextOccurrence(t, after);
    if (!at) { await jobs.cancel(`wfsched:${wf.id}`); return null; }
    await jobs.schedule('workflow.schedule', at, { workflowId: wf.id, at, version: wf.pub_version }, { dedupeKey: `wfsched:${wf.id}` });
    return at;
  }

  jobs.define('workflow.schedule', async ({ workflowId, at, version }) => {
    const wf = await getWf(workflowId);
    if (!wf || wf.status !== 'published' || wf.trigger_type !== 'schedule' || wf.pub_version !== version) return;
    const r = await engine.startRun(wf, { triggerType: 'schedule', dedupeKey: `sc:${wf.id}:${at}` });
    await scheduleNext(wf, Math.max(Date.now(), at));
    if (r && !r.duplicate) await engine.advance(r.runId);
  });
  jobs.define('workflow.resume', async ({ runId }) => { await engine.resume(runId); });

  // Restart recovery: runs interrupted mid-step continue; published schedules always have their next job.
  try {
    for (const r of await db.all("SELECT id FROM workflow_runs WHERE status = 'running'")) {
      await jobs.schedule('workflow.resume', Date.now(), { runId: r.id }, { dedupeKey: `wfrun:${r.id}` });
    }
    for (const wf of await db.all("SELECT * FROM workflows WHERE status = 'published' AND trigger_type = 'schedule'")) {
      if (!(await jobs.get(`wfsched:${wf.id}`))) await scheduleNext(wf);
    }
  } catch (e) { console.error('[workflows] recovery', e); }

  // Runs continue in the background, outside the triggering request and its transaction.
  const kick = (r) => { if (r && !r.duplicate) engine.kick(r.runId); };

  // ---------- event triggers ----------
  const normEmoji = (e) => String(e || '').replace(/^:|:$/g, '').toLowerCase();

  bus.on('reaction.added', async ({ message, channel, user, emoji }) => {
    if (!user || user.is_bot || !channel || channel.archived) return;
    const rows = await db.all("SELECT * FROM workflows WHERE status = 'published' AND trigger_type = 'reaction' AND channel_id = ?", [channel.id]);
    for (const wf of rows) {
      const t = schema.normTrigger(parseJson(wf.pub_trigger, {}));
      if (normEmoji(t.emoji) !== normEmoji(emoji)) continue;
      if (!(await access.isMember(user, channel)) || !(await allowedByRunAccess(user, wf)) || !(await editorSees(wf, channel))) continue;
      const vars = {
        'trigger.message_text': { t: 'text', v: String(message.text || '').slice(0, 4000) },
        'trigger.message_link': { t: 'text', v: `${ctx.config.baseUrl(null)}/c/${channel.id}/p/${message.id}` },
        'trigger.message_author': { t: 'user', v: message.userId || '' },
        'trigger.reaction': { t: 'text', v: emoji },
        'trigger.__msg': { t: 'message', v: { id: message.id, channelId: channel.id } },
      };
      kick(await engine.startRun(wf, { triggerType: 'reaction', actorId: user.id, channelId: channel.id, vars, dedupeKey: `rx:${wf.id}:${message.id}:${user.id}:${normEmoji(emoji)}` }));
    }
  });

  bus.on('member.joined', async ({ channel, userId }) => {
    if (!channel || channel.archived || channel.type === 'dm' || channel.type === 'group') return;
    const u = await access.getUser(userId);
    if (!u || u.is_bot || !access.isActive(u)) return;
    const rows = await db.all("SELECT * FROM workflows WHERE status = 'published' AND trigger_type = 'member_joined' AND channel_id = ?", [channel.id]);
    for (const wf of rows) {
      if (!(await allowedByRunAccess(u, wf)) || !(await editorSees(wf, channel))) continue; // "solo miembros" also applies to new members
      kick(await engine.startRun(wf, { triggerType: 'member_joined', actorId: u.id, channelId: channel.id, dedupeKey: `mj:${wf.id}:${channel.id}:${u.id}:${Math.floor(Date.now() / 60000)}` }));
    }
  });

  // ---------- bot avatar (ships with the feature; served under /api so the client renders it as an image) ----------
  const AVATAR_URL = '/api/workflows/avatar.svg';
  const AVATAR_SVG = require('fs').readFileSync(require('path').join(__dirname, 'avatar.svg'));
  app.get(AVATAR_URL, (req, res) => {
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.end(AVATAR_SVG);
  });
  views.extendUser(async (viewer, list) => {
    const botId = await engine.botIdIfExists();
    if (!botId) return;
    for (const u of list) if (u && u.id === botId && !u.avatarUrl) u.avatarUrl = AVATAR_URL;
  });

  // ---------- message attribution ("Flujo de trabajo: …") ----------
  views.extendMessage(async (out) => {
    const botId = await engine.botIdIfExists();
    if (!botId) return;
    const mine = out.filter((m) => m.userId === botId);
    if (!mine.length) return;
    const cur = engine.currentPosting();
    if (cur) {
      for (const m of mine) {
        await db.run('INSERT INTO workflow_messages (message_id, workflow_id, run_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [m.id, cur.workflowId, cur.runId]);
      }
    }
    const rows = await db.all(`SELECT wm.message_id, w.id, w.name, w.icon FROM workflow_messages wm JOIN workflows w ON w.id = wm.workflow_id
      WHERE wm.message_id IN (SELECT value FROM bz_each(?))`, [JSON.stringify(mine.map((m) => m.id))]);
    const map = new Map(rows.map((r) => [r.message_id, { id: r.id, name: r.name, icon: r.icon }]));
    for (const m of mine) if (map.has(m.id)) m.workflow = map.get(m.id);
  });

  // ---------- socket API ----------
  // workflow:list -> {workflows (editable), shortcuts (runnable in my channels), canCreate, isAdmin, capabilities, settings}
  on('workflow:list', async (user) => {
    let rows = [];
    if (!access.isGuest(user)) {
      rows = access.isAdmin(user)
        ? await db.all('SELECT * FROM workflows ORDER BY updated_at DESC')
        : await db.all(`SELECT * FROM workflows WHERE created_by = ? OR id IN (SELECT workflow_id FROM workflow_collaborators WHERE user_id = ?)
            ORDER BY updated_at DESC`, [user.id, user.id]);
    }
    const stats = await statsFor(rows.map((r) => r.id));
    return {
      workflows: await summaries(user, rows, stats),
      shortcuts: await runnableShortcuts(user, await access.memberChannelIds(user)),
      canCreate: await canCreate(user),
      isAdmin: access.isAdmin(user),
      capabilities: { lists: !!engine.listsApi() },
      settings: access.isAdmin(user) ? await settings() : undefined,
      botId: await engine.botIdIfExists(),
    };
  }, { rateLimit: { max: 60, windowMs: 10e3 } });

  // workflow:channel {channelId} -> {shortcuts (runnable here), managed (my editable workflows attached to this channel)}
  on('workflow:channel', async (user, { channelId }) => {
    const ch = await access.getChannel(String(channelId || ''));
    if (!ch || !(await access.canSeeChannel(user, ch))) throw err('No tienes acceso a esta conversación');
    const shortcuts = (await access.isMember(user, ch)) ? await runnableShortcuts(user, [ch.id]) : [];
    let managed = [];
    if (!access.isGuest(user)) {
      const rows = await db.all('SELECT * FROM workflows WHERE channel_id = ? OR strpos(trigger, ?) > 0 ORDER BY lower(name), name',
        [ch.id, `"channelId":"${ch.id}"`]);
      const mine = [];
      for (const wf of rows) if (await isEditor(user, wf)) mine.push(wf);
      const stats = await statsFor(mine.map((r) => r.id));
      managed = await summaries(user, mine, stats);
    }
    return { shortcuts, managed, canCreate: (await canCreate(user)) && ch.type !== 'dm' && ch.type !== 'group' };
  }, { rateLimit: { max: 60, windowMs: 10e3 } });

  on('workflow:get', async (user, { id }) => ({ workflow: await full(user, await editable(user, id)), capabilities: { lists: !!engine.listsApi() } }));

  // workflow:lists {id} -> {lists:[{id,title,channelId,columns}]} — lists this editor AND the workflow's creator can edit
  // (items are added with the creator's permissions, so both must have access; nobody discovers lists they can't see).
  on('workflow:lists', async (user, { id }) => {
    const wf = await editable(user, id);
    const api = engine.listsApi();
    if (!api || typeof api.editableLists !== 'function') return { lists: [] };
    const mine = await api.editableLists(user);
    if (wf.created_by === user.id) return { lists: mine };
    const creator = await access.getUser(wf.created_by);
    const theirs = new Set(creator ? (await api.editableLists(creator)).map((l) => l.id) : []);
    return { lists: mine.filter((l) => theirs.has(l.id)) };
  }, { rateLimit: { max: 30, windowMs: 10e3 } });

  // workflow:create {name, description?, icon?, color?, trigger?, steps?} -> {workflow}
  on('workflow:create', async (user, d) => {
    if (!(await canCreate(user))) throw err(access.isGuest(user) ? 'Los invitados no pueden crear flujos de trabajo' : 'Solo los administradores pueden crear flujos de trabajo en este espacio de trabajo');
    const sets = await applyEdits(user, null, { name: d.name || 'Flujo de trabajo sin título', icon: '⚡', color: 'navy', ...d });
    const id = newId('wf');
    const now = Date.now();
    // count + insert under the write lock: the 200-per-person limit holds under concurrent creates
    await db.tx(async () => {
      const count = Number((await db.get('SELECT COUNT(*) AS n FROM workflows WHERE created_by = ?', [user.id])).n);
      if (count >= 200) throw err('Llegaste al máximo de 200 flujos de trabajo', 'limit', 400);
      await db.run(`INSERT INTO workflows (id, name, description, icon, color, trigger, steps, run_access, webhook_token, created_by, created_at, updated_at, updated_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, sets.name, sets.description || '', sets.icon || '⚡', sets.color || 'navy', sets.trigger, sets.steps, sets.run_access || 'everyone',
        sets.webhook_token || null, user.id, now, now, user.id]);
    });
    const wf = await getWf(id);
    await audit(user.id, 'workflow.create', { workflowId: id });
    await broadcastChange(wf);
    return { workflow: await full(user, wf) };
  }, { rateLimit: { max: 20, windowMs: 60e3 } });

  // workflow:save {id, name?, description?, icon?, color?, trigger?, steps?, runAccess?, collaborators?} -> {workflow}
  on('workflow:save', async (user, d) => {
    const wf = await editable(user, d.id);
    const sets = await applyEdits(user, wf, d);
    sets.updated_at = Date.now(); sets.updated_by = user.id;
    const cols = Object.keys(sets);
    await db.run(`UPDATE workflows SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => sets[c]), wf.id]);
    if (d.collaborators !== undefined) await setCollaborators(user, wf, d.collaborators);
    const fresh = await getWf(wf.id);
    // name/icon/access of a live shortcut are visible to channel members right away (definition changes need publishing)
    await broadcastChange(fresh, { channels: fresh.status === 'published' ? [fresh.channel_id] : [] });
    return { workflow: await full(user, fresh) };
  }, { rateLimit: { max: 60, windowMs: 60e3 } });

  // workflow:publish {id} -> {workflow} | {error, problems}
  on('workflow:publish', async (user, { id }) => {
    const wf = await editable(user, id);
    const d = draftOf(wf);
    const problems = schema.problems({ name: wf.name, ...d }, { listsAvailable: !!engine.listsApi() });
    if (['shortcut', 'member_joined', 'reaction'].includes(d.trigger.type) && d.trigger.channelId) {
      const ch = await access.getChannel(d.trigger.channelId);
      if (!ch || ch.archived) problems.push('El canal del activador ya no está disponible');
    }
    if (problems.length) return { error: 'Antes de publicar, completa lo que falta', code: 'incomplete', problems };
    const prevChannel = wf.status === 'published' ? wf.channel_id : null;
    const now = Date.now();
    await db.run(`UPDATE workflows SET status = 'published', pub_trigger = ?, pub_steps = ?, pub_version = pub_version + 1, trigger_type = ?, channel_id = ?,
      published_at = ?, updated_at = ?, updated_by = ?, webhook_token = COALESCE(webhook_token, ?) WHERE id = ?`,
    [JSON.stringify(d.trigger), JSON.stringify(d.steps), d.trigger.type, d.trigger.channelId || null, now, now, user.id,
      d.trigger.type === 'webhook' ? tokenNew() : null, wf.id]);
    const fresh = await getWf(wf.id);
    await scheduleNext(fresh);
    await audit(user.id, 'workflow.publish', { workflowId: wf.id, version: fresh.pub_version });
    await broadcastChange(fresh, { channels: [prevChannel, fresh.channel_id] });
    return { workflow: await full(user, fresh) };
  }, { rateLimit: { max: 30, windowMs: 60e3 } });

  // workflow:unpublish {id} -> {workflow}
  on('workflow:unpublish', async (user, { id }) => {
    const wf = await editable(user, id);
    if (wf.status !== 'published') return { workflow: await full(user, wf) };
    await db.run("UPDATE workflows SET status = 'draft', updated_at = ?, updated_by = ? WHERE id = ?", [Date.now(), user.id, wf.id]);
    await jobs.cancel(`wfsched:${wf.id}`);
    const fresh = await getWf(wf.id);
    await audit(user.id, 'workflow.unpublish', { workflowId: wf.id });
    await broadcastChange(fresh, { channels: [wf.channel_id] });
    return { workflow: await full(user, fresh) };
  });

  // workflow:delete {id}
  on('workflow:delete', async (user, { id }) => {
    const wf = await editable(user, id);
    if (!(await canDelete(user, wf))) throw err('Solo quien creó el flujo de trabajo o un administrador puede eliminarlo');
    const editors = await engine.editorIds(wf);
    await engine.cancelRunsOf(wf.id);
    await jobs.cancel(`wfsched:${wf.id}`);
    await db.run('DELETE FROM workflows WHERE id = ?', [wf.id]);
    await audit(user.id, 'workflow.delete', { workflowId: wf.id, name: wf.name });
    rt.toUsers(editors, 'workflow:changed', { id: wf.id, deleted: true });
    await broadcastChange({ ...wf, created_by: null }, { deleted: true, channels: wf.status === 'published' ? [wf.channel_id] : [] });
    return { ok: true };
  });

  // workflow:duplicate {id} -> {workflow}
  on('workflow:duplicate', async (user, { id }) => {
    const wf = await editable(user, id);
    if (!(await canCreate(user))) throw err('No puedes crear flujos de trabajo');
    const nid = newId('wf'); const now = Date.now();
    const trig = schema.normTrigger(parseJson(wf.trigger, {}));
    await db.run(`INSERT INTO workflows (id, name, description, icon, color, trigger, steps, run_access, webhook_token, created_by, created_at, updated_at, updated_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [nid, `Copia de ${wf.name}`.slice(0, 80), wf.description, wf.icon, wf.color, wf.trigger, wf.steps, wf.run_access,
      trig.type === 'webhook' ? tokenNew() : null, user.id, now, now, user.id]);
    const fresh = await getWf(nid);
    await broadcastChange(fresh);
    return { workflow: await full(user, fresh) };
  }, { rateLimit: { max: 20, windowMs: 60e3 } });

  // workflow:webhook:rotate {id} -> {workflow}
  on('workflow:webhook:rotate', async (user, { id }) => {
    const wf = await editable(user, id);
    await db.run('UPDATE workflows SET webhook_token = ?, updated_at = ? WHERE id = ?', [tokenNew(), Date.now(), wf.id]);
    await audit(user.id, 'workflow.webhook_rotate', { workflowId: wf.id });
    return { workflow: await full(user, await getWf(wf.id)) };
  }, { rateLimit: { max: 10, windowMs: 60e3 } });

  // workflow:runs {id, before?, limit?} -> {runs, hasMore}
  on('workflow:runs', async (user, { id, before, limit }) => {
    const wf = await editable(user, id);
    const lim = Math.min(Math.max(Number(limit) || 30, 1), 100);
    const b = Number(before) || Number.MAX_SAFE_INTEGER;
    const rows = await db.all(`SELECT id, status, trigger_type, actor_id, channel_id, version, error, started_at, finished_at, waiting_for FROM workflow_runs
      WHERE workflow_id = ? AND started_at < ? ORDER BY started_at DESC, id DESC LIMIT ?`, [wf.id, b, lim + 1]);
    return {
      runs: rows.slice(0, lim).map((r) => ({
        id: r.id, status: r.status, triggerType: r.trigger_type, actorId: r.actor_id, channelId: r.channel_id, version: r.version,
        error: r.error, startedAt: r.started_at, finishedAt: r.finished_at, waitingFor: r.waiting_for,
      })),
      hasMore: rows.length > lim,
    };
  }, { rateLimit: { max: 60, windowMs: 10e3 } });

  // workflow:run:get {runId} -> {run, steps}
  on('workflow:run:get', async (user, { runId }) => {
    const run = await engine.getRun(String(runId || ''));
    const wf = run && (await getWf(run.workflow_id));
    if (!run || !wf || !(await isEditor(user, wf))) throw err('No encontramos esa ejecución', 'not_found', 404);
    // Editors may not be in every channel the workflow posts to: never show them the name of one they cannot see.
    const hidden = async (s) => {
      const out = s.step_type === 'message' && s.output ? parseJson(s.output, {}) : null;
      const ch = out && out.channelId ? await access.getChannel(out.channelId) : null;
      return !!ch && ch.type !== 'dm' && !(await access.canSeeChannel(user, ch));
    };
    const steps = [];
    for (const s of await db.all('SELECT * FROM workflow_run_steps WHERE run_id = ? ORDER BY started_at, pc', [run.id])) {
      steps.push({
        pc: s.pc, stepId: s.step_id, type: s.step_type, status: s.status, detail: (await hidden(s)) ? 'Mensaje enviado a un canal privado' : s.detail,
        error: s.error, startedAt: s.started_at, finishedAt: s.finished_at,
      });
    }
    const program = parseJson(run.program, []);
    return {
      run: {
        id: run.id, workflowId: wf.id, status: run.status, triggerType: run.trigger_type, actorId: run.actor_id, channelId: run.channel_id,
        version: run.version, error: run.error, startedAt: run.started_at, finishedAt: run.finished_at, waitingFor: run.waiting_for,
        stepCount: program.filter((o) => o.kind !== 'jump').length,
      },
      steps,
    };
  }, { rateLimit: { max: 60, windowMs: 10e3 } });

  // workflow:run {id, channelId, clientId?} -> {ok, runId, status, form?}
  on('workflow:run', async (user, { id, channelId, clientId }) => {
    const wf = await getWf(id);
    if (!wf || !(await canRunShortcut(user, wf, String(channelId || '')))) throw err('No puedes usar este flujo de trabajo aquí', 'not_found', 404);
    const cid = clientId ? String(clientId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) : newId('cli');
    const r = await engine.startRun(wf, { triggerType: 'shortcut', actorId: user.id, channelId: wf.channel_id, dedupeKey: `sh:${wf.id}:${user.id}:${cid}` });
    if (!r) throw err('Este flujo de trabajo no está publicado', 'not_published', 400);
    if (!r.duplicate) {
      // run until it waits/finishes, but never keep the person waiting more than a few seconds
      const going = engine.advance(r.runId).catch((e) => console.error('[workflows] advance', e));
      await Promise.race([going, new Promise((res) => { setTimeout(res, 4000); })]);
    }
    const run = await engine.getRun(r.runId);
    const pending = run && (await engine.pendingForm(user, run.id));
    return { ok: true, runId: r.runId, status: run ? run.status : 'running', ...(pending ? { form: pending.payload } : {}) };
  }, { rateLimit: { max: 20, windowMs: 60e3 } });

  // workflow:form:get {runId} -> {form} (only the person the form is waiting for)
  on('workflow:form:get', async (user, { runId }) => {
    const p = await engine.pendingForm(user, runId);
    if (!p) {
      const run = await engine.getRun(String(runId || ''));
      const done = run && run.actor_id === user.id && ['completed', 'running'].includes(run.status);
      throw err(done ? 'Ya enviaste este formulario' : 'Este formulario ya no está disponible', done ? 'already_submitted' : 'not_found', 404);
    }
    return { form: p.payload };
  });

  // workflow:form:submit {runId, values} -> {ok, status} | {error, fields}
  on('workflow:form:submit', async (user, { runId, values }) => {
    try {
      const run = await engine.submitForm(user, runId, values);
      return { ok: true, status: run ? run.status : 'completed' };
    } catch (e) {
      if (e && e.expose) return { error: e.message, code: e.code, ...(e.fields ? { fields: e.fields } : {}) };
      throw e;
    }
  }, { rateLimit: { max: 20, windowMs: 60e3 } });

  // workflow:form:cancel {runId}
  on('workflow:form:cancel', async (user, { runId }) => ({ ok: await engine.cancelForm(user, runId) }));

  // workflow:settings:get / workflow:settings {creators: 'everyone'|'admins'} (admins)
  on('workflow:settings:get', async (user) => {
    if (!access.isAdmin(user)) throw err('Solo los administradores pueden ver esta configuración');
    return { settings: await settings() };
  });
  on('workflow:settings', async (user, { creators }) => {
    if (!access.isAdmin(user)) throw err('Solo los administradores pueden cambiar esta configuración');
    const next = { ...(await settings()), creators: creators === 'admins' ? 'admins' : 'everyone' };
    await db.setSetting('workflows.settings', next);
    await audit(user.id, 'workflow.settings', next);
    return { ok: true, settings: next };
  });

  // ---------- incoming webhook trigger ----------
  const hookLimiter = util.limiter({ max: 60, windowMs: 60e3 });
  const TOKEN_RE = /^wh[a-f0-9]{40}$/;
  app.all('/api/workflows/triggers/:token', ctx.http.handler(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const token = String(req.params.token || '');
    if (req.method !== 'POST') { res.status(405).json({ error: 'Usa POST con un cuerpo JSON', code: 'method_not_allowed' }); return undefined; }
    if (!TOKEN_RE.test(token)) throw new AppError('Webhook no encontrado', { status: 404, code: 'not_found' });
    if (hookLimiter(token)) throw new AppError('Demasiadas solicitudes, espera un minuto', { status: 429, code: 'rate_limited' });
    const wf = await db.get("SELECT * FROM workflows WHERE webhook_token = ? AND status = 'published' AND trigger_type = 'webhook'", [token]);
    if (!wf) throw new AppError('Webhook no encontrado', { status: 404, code: 'not_found' });
    const body = util.isObj(req.body) ? req.body : {};
    const t = schema.normTrigger(parseJson(wf.pub_trigger, {}));
    const vars = {};
    const bad = [];
    for (const v of t.variables || []) {
      const raw = Object.hasOwn(body, v.key) ? body[v.key] : undefined; // never Object.prototype members ("constructor")
      if (raw === undefined || raw === null || raw === '') { vars[`webhook.${v.key}`] = { t: v.type, v: '' }; continue; }
      const s = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean' ? String(raw) : JSON.stringify(raw)).replace(/\u0000/g, '');
      if (v.type === 'user') {
        const u = util.isEmail(s) ? await access.getUserByEmail(s) : await access.getUser(s);
        if (!u || u.is_bot || !access.isActive(u)) { bad.push(v.key); continue; }
        vars[`webhook.${v.key}`] = { t: 'user', v: u.id };
      } else if (v.type === 'channel') {
        const ch = await access.getChannel(s);
        if (!ch || ch.type === 'dm' || ch.type === 'group') { bad.push(v.key); continue; }
        vars[`webhook.${v.key}`] = { t: 'channel', v: ch.id };
      } else vars[`webhook.${v.key}`] = { t: 'text', v: s.slice(0, 4000) };
    }
    if (bad.length) throw new AppError(`Valores inválidos para: ${bad.join(', ')}`, { status: 400, code: 'invalid_variables' });
    const idem = String(req.get('Idempotency-Key') || '').replace(/[^\w.:-]/g, '').slice(0, 100);
    const r = await engine.startRun(wf, { triggerType: 'webhook', vars, dedupeKey: idem ? `wh:${wf.id}:${idem}` : null });
    kick(r);
    return { ok: true, runId: r ? r.runId : null, duplicate: !!(r && r.duplicate) };
  }));

  // Expose for tests / other features (e.g. an AI agent that lists shortcuts).
  ctx.workflows = { engine, runnableShortcuts, canRunShortcut, safeHttp };
}

module.exports = { register };
