// Feature #13 "ai" — Bizmerk IA: @Claude assistant, Buscador (search bot), thread/channel summaries, one-click
// translation, composer writing help and the admin "IA" section (toggles, API key, models, usage).
// Any provider (Anthropic, OpenAI-compatible, Ollama…) and a knowledge base admins upload to train @Claude.
// API keys live only on the server (encrypted at rest or ANTHROPIC_API_KEY); clients never receive it.
const settings = require('./settings');
const llm = require('./llm');
const assistant = require('./assistant');
const searchbot = require('./searchbot');
const tasks = require('./tasks');
const providers = require('./providers');
const knowledge = require('./knowledge');

const fs = require('fs');
const path = require('path');

// Bot avatars ship with the feature (served under /api so the client avatar component renders them as images).
const AVATARS = {
  [assistant.CLAUDE_ID]: '/api/ai/avatar/claude.svg',
  [searchbot.SEARCH_ID]: '/api/ai/avatar/buscador.svg',
};
const AVATAR_SVG = Object.fromEntries(['claude', 'buscador'].map((n) => [n, fs.readFileSync(path.join(__dirname, 'avatars', `${n}.svg`))]));

// What every signed-in client may know about the AI setup (no secrets).
async function publicConfig(user) {
  const s = await settings.get();
  const guestBlocked = !!user && user.role === 'guest' && !s.allowGuests;
  return {
    configured: await llm.isConfigured(),
    features: s.features,
    allowGuests: s.allowGuests,
    available: !guestBlocked,
    bots: { claude: assistant.CLAUDE_ID, search: searchbot.SEARCH_ID },
  };
}

async function register(ctx) {
  const { on, access, views, rt, bus, util, audit, db, app, auth, http } = ctx;

  app.get('/api/ai/avatar/:name', (req, res) => {
    const svg = AVATAR_SVG[String(req.params.name).replace(/\.svg$/, '')];
    if (!svg) return res.status(404).json({ error: 'No encontrado', code: 'not_found' });
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.end(svg);
  });

  await assistant.ensureBot();
  await searchbot.ensureBot();


  // Bot avatars ship with the feature (no uploaded file needed).
  views.extendUser((viewer, list) => {
    for (const u of list) if (u && AVATARS[u.id] && !u.avatarUrl) u.avatarUrl = AVATARS[u.id];
  });
  views.extendBootstrap(async (user, payload) => { payload.ai = await publicConfig(user); });

  // Both handlers return at once: the checks and any model call run in the background (never block the sender).
  bus.on('message.created', (evt) => {
    assistant.onMessageCreated(evt);
    searchbot.onMessageCreated(evt);
  });
  bus.on('message.deleted', async (evt) => {
    assistant.onMessageDeleted(evt); // stop an answer whose question / thread is gone
    if (evt && evt.message) await db.run('DELETE FROM ai_translations WHERE message_id = ?', [evt.message.id]);
  });
  bus.on('channel.deleted', (evt) => assistant.onChannelGone(evt));
  bus.on('channel.updated', (evt) => { if (evt && evt.channel && evt.channel.archived) assistant.onChannelGone(evt); });

  // Admins only — and, when the workspace requires it, admins with 2FA turned on (same rule as auth.requireAdmin).
  const requireAdmin = async (user) => {
    if (!access.isAdmin(user)) throw util.forbidden('Solo los administradores pueden cambiar la configuración de IA');
    const why = await auth.adminBlockReason(user);
    if (why) throw new util.AppError(why, { status: 403, code: '2fa_required' });
  };
  // Links in answers returned to one socket use the origin that socket connected through (LAN, localhost or public URL).
  const originOf = (socket) => {
    const h = (socket && socket.handshake && socket.handshake.headers) || {};
    const viaProxy = /^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(String(socket?.handshake?.address || ''));
    const host = String((viaProxy && h['x-forwarded-host']) || h.host || '').split(',')[0].trim();
    const proto = String((viaProxy && h['x-forwarded-proto']) || (socket?.handshake?.secure ? 'https' : 'http')).split(',')[0].trim();
    return /^[\w.\-[\]:]+$/.test(host) && /^https?$/.test(proto) ? `${proto}://${host}` : null;
  };
  const reqId = (d) => String(d.requestId || '').replace(/[^\w-]/g, '').slice(0, 40) || null;

  // ai:config -> public config (also sent in bootstrap as payload.ai and pushed as 'ai:config' when it changes)
  on('ai:config', (user) => publicConfig(user));

  // ai:search {q} -> Buscador results for /buscar (only the requester sees them)
  on('ai:search', async (user, d, ack, socket) => {
    if (!(await settings.get()).features.searchbot) throw llm.E.disabled();
    return searchbot.search(user, d.q, { base: originOf(socket) });
  }, { rateLimit: { max: 20, windowMs: 60e3 } });

  // ai:summarize {kind:'thread', messageId} | {kind:'channel', channelId, range:'unread'|'7d', since?}, requestId?
  // Streams partial text to the calling socket as 'ai:chunk' {requestId, text}; acks the final result.
  on('ai:summarize', async (user, d, ack, socket) => {
    const rid = reqId(d);
    let last = 0;
    const onText = rid ? (text) => {
      const now = Date.now();
      if (now - last < 250) return;
      last = now;
      socket.emit('ai:chunk', { requestId: rid, text });
    } : null;
    const out = await tasks.summarize(user, { kind: d.kind, messageId: d.messageId, channelId: d.channelId, range: d.range, since: d.since, lang: d.lang }, { onText, base: originOf(socket) });
    return { ok: true, requestId: rid, ...out };
  }, { rateLimit: { max: 10, windowMs: 60e3 } });

  // ai:translate {messageId, target?:'es'|'en'} -> {text, lang, from}
  on('ai:translate', (user, d) => tasks.translate(user, { messageId: d.messageId, target: d.target }), { rateLimit: { max: 30, windowMs: 60e3 } });

  // ai:rewrite {text, mode:'fix'|'formal'|'friendly'|'short'|'translate', target?} -> {text}
  on('ai:rewrite', (user, d) => tasks.rewrite(user, { text: d.text, mode: d.mode, target: d.target }), { rateLimit: { max: 20, windowMs: 60e3 } });

  // ---------- admin ----------
  const adminView = async () => {
    const cfg = await settings.get();
    return {
      settings: cfg,
      key: await settings.keyInfo('anthropic'), // kept for older clients
      providers: await settings.providersInfo(cfg),
      configured: await llm.isConfigured(),
      models: settings.MODELS,
      features: settings.FEATURES,
      defaults: { model: settings.DEFAULTS.model, fastModel: settings.DEFAULTS.fastModel },
      maxInstructions: settings.MAX_INSTRUCTIONS,
      knowledge: await knowledge.list(),
    };
  };
  const broadcastConfig = async () => {
    const io = rt.io;
    if (!io) return;
    for (const [, s] of [...io.sockets.sockets]) {
      const u = await access.getUser(s.data.userId);
      if (u) s.emit('ai:config', await publicConfig(u));
    }
  };
  const badProvider = () => util.userError('Proveedor de IA no válido');

  on('ai:admin:get', async (user) => { await requireAdmin(user); return adminView(); });

  // ai:admin:update {features?, allowGuests?, model?, fastModel?, dailyLimit?, featureModels?, providers?, instructions?,
  //   apiKey?, clearKey?, providerKey?: {provider, key}, clearProviderKey?: provider}
  // model refs: "provider:model" or a bare Claude id. Keys are never returned nor written to the audit log.
  const FIELDS = ['features', 'allowGuests', 'model', 'fastModel', 'dailyLimit', 'featureModels', 'providers', 'instructions'];
  on('ai:admin:update', async (user, d) => {
    await requireAdmin(user);
    try {
      await settings.update(Object.fromEntries(FIELDS.map((k) => [k, d[k]])));
    } catch (e) {
      if (e.message === 'bad_model') throw util.userError('Modelo no válido. Usa "proveedor:modelo" (por ejemplo openai:gpt-5-mini) o un modelo de Claude.');
      if (e.message === 'bad_limit') throw util.userError('El límite diario debe ser un número entre 0 y 100000');
      if (e.message === 'bad_url') throw util.userError('La URL del proveedor no es válida: usa https:// (http:// solo para tu equipo o tu red local), sin usuario ni parámetros.');
      if (e.message === 'bad_instructions') throw util.userError(`Las instrucciones pueden tener hasta ${settings.MAX_INSTRUCTIONS} caracteres.`);
      throw e;
    }
    const changes = Object.keys(d).filter((k) => FIELDS.includes(k));
    const keyFor = (provider, key) => settings.setApiKey(key, user.id, provider).catch((e) => {
      if (e.message === 'bad_provider') throw badProvider();
      throw util.userError(provider === 'anthropic'
        ? 'Esa clave no parece válida. Cópiala completa desde la consola de Anthropic.'
        : 'Esa clave no parece válida. Cópiala completa desde el panel del proveedor.');
    });
    if (typeof d.apiKey === 'string' && d.apiKey.trim()) {
      await keyFor('anthropic', d.apiKey);
      changes.push('apiKey');
    } else if (d.clearKey === true) {
      await settings.clearApiKey('anthropic');
      changes.push('clearKey');
    }
    if (d.providerKey && typeof d.providerKey === 'object' && typeof d.providerKey.key === 'string' && d.providerKey.key.trim()) {
      const provider = String(d.providerKey.provider || '');
      if (!providers.PROVIDERS[provider]) throw badProvider();
      await keyFor(provider, d.providerKey.key);
      changes.push(`providerKey:${provider}`);
    }
    if (typeof d.clearProviderKey === 'string' && d.clearProviderKey) {
      if (!providers.PROVIDERS[d.clearProviderKey]) throw badProvider();
      await settings.clearApiKey(d.clearProviderKey);
      changes.push(`clearProviderKey:${d.clearProviderKey}`);
    }
    await audit(user.id, 'ai.settings', { changes }); // never the key itself
    await broadcastConfig();
    return adminView();
  }, { rateLimit: { max: 20, windowMs: 60e3 } });

  // ai:admin:test {ref?} -> tiny request to verify a provider's key / URL and a model (default: the main model)
  on('ai:admin:test', async (user, d) => {
    await requireAdmin(user);
    const cfg = await settings.get();
    const ref = d && d.ref ? providers.normalizeRef(d.ref) : cfg.model;
    if (!ref) throw util.userError('Modelo no válido');
    if (!(await llm.canCall(ref, cfg))) throw llm.E.notConfigured();
    const out = await llm.run({
      user: null, feature: 'admin_test', ref,
      system: 'Responde exactamente con la palabra: listo',
      messages: [{ role: 'user', content: 'Prueba de conexión.' }],
      maxTokens: 16, timeoutMs: 30_000,
    });
    return { ok: true, model: out.model, provider: out.provider, reply: out.text.slice(0, 40) };
  }, { rateLimit: { max: 5, windowMs: 60e3 } });

  // ---------- knowledge base ("entrenar al bot") ----------
  // POST /api/ai/knowledge  multipart 'file' (+ title?, visibility?) or JSON {title, text, visibility} -> {doc}
  const multer = require('multer');
  const parseUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: knowledge.MAX_BYTES, files: 1 }, defParamCharset: 'utf8' }).single('file');
  const knowledgeLimiter = util.limiter({ max: 20, windowMs: 60e3 });
  app.post('/api/ai/knowledge', auth.requireAdmin, (req, res, next) => {
    if (knowledgeLimiter(req.user.id)) { http.sendError(res, new util.AppError('Demasiadas subidas seguidas. Espera un minuto.', { status: 429, code: 'rate_limited' })); return; }
    if (!req.is('multipart/form-data')) { next(); return; }
    parseUpload(req, res, (e) => {
      if (!e) { next(); return; }
      if (e.code === 'LIMIT_FILE_SIZE') { res.status(413).json({ error: 'El archivo supera el límite de 20 MB.', code: 'file_too_large' }); return; }
      http.sendError(res, util.userError('No se pudo leer el archivo enviado.'));
    });
  }, http.handler(async (req) => {
    const b = req.body || {};
    let text; let fileName = '';
    if (req.file) {
      fileName = String(req.file.originalname || '').slice(0, 255);
      text = await knowledge.extract(req.file.buffer, fileName);
    } else if (typeof b.text === 'string') {
      text = b.text;
    } else throw util.userError('Envía un archivo o un texto.', 400, 'no_content');
    const title = String(b.title || '').trim() || fileName.replace(/\.[^.]+$/, '');
    const doc = await knowledge.add({ title, fileName, text, visibility: b.visibility }, req.user.id);
    await audit(req.user.id, 'ai.knowledge.add', { id: doc.id, title: doc.title, visibility: doc.visibility, chars: doc.chars });
    return { doc };
  }));

  // ai:admin:knowledge:update {id, title?, visibility?} -> {doc}
  on('ai:admin:knowledge:update', async (user, d) => {
    await requireAdmin(user);
    const doc = await knowledge.update(d.id, { title: d.title, visibility: d.visibility });
    await audit(user.id, 'ai.knowledge.update', { id: doc.id, visibility: doc.visibility });
    return { doc };
  }, { rateLimit: { max: 30, windowMs: 60e3 } });

  // ai:admin:knowledge:delete {id} -> {ok}
  on('ai:admin:knowledge:delete', async (user, d) => {
    await requireAdmin(user);
    if (!(await knowledge.remove(d.id))) throw util.notFound('Ese documento ya no existe.');
    await audit(user.id, 'ai.knowledge.delete', { id: String(d.id) });
    return { ok: true };
  }, { rateLimit: { max: 30, windowMs: 60e3 } });

  // ai:admin:usage {days?} -> tokens per day / person / feature
  on('ai:admin:usage', async (user, d) => {
    await requireAdmin(user);
    const stats = await llm.usageStats(d.days);
    const names = new Map();
    for (const r of stats.byUser) {
      const u = r.userId ? await access.getUser(r.userId) : null;
      names.set(r.userId, u ? (u.display_name || u.name) : 'Sistema');
    }
    stats.byUser = stats.byUser.map((r) => ({ ...r, name: names.get(r.userId) }));
    return stats;
  });
}

module.exports = { register, publicConfig };
