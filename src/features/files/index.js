// 06 Files: uploads (policy-checked), snippets, clips, sharing, details, Files browser API, avatars, storage usage and
// access-checked delivery with Range support. Business logic lives in ./service.js.
const fs = require('fs');
const service = require('./service');
const policy = require('./policy');
const { serve } = require('./serve');

const MB = 1024 * 1024;

async function register(ctx) {
  const { app, auth, access, storage, http, util, views, bus, rt, db } = ctx;
  const H = http.handler;
  // Size / type rules are the workspace policies of 08 admin (registered later, so resolved lazily).
  policy.bindShared(() => ctx.policies);
  await policy.load(); // 'files.policy' extras (guests, clips, quota) kept in memory: policy.get() stays synchronous
  const uploadLimiter = util.limiter({ max: 60, windowMs: 60e3 });
  const shareLimiter = util.limiter({ max: 30, windowMs: 60e3 });
  const snippetLimiter = util.limiter({ max: 30, windowMs: 60e3 });
  const avatarLimiter = util.limiter({ max: 10, windowMs: 60e3 });
  const discard = (files) => (files || []).forEach((f) => f && storage.remove(f.filename));
  const limited = (l, user, msg = 'Estás subiendo archivos muy rápido. Inténtalo de nuevo en un momento.') => {
    if (l(user.id)) throw util.userError(msg, 429, 'rate_limited');
  };

  // Attachments carry fresh data (titles, snippet previews, clip info) and tombstones for deleted files.
  views.extendMessage(async (list) => { await service.enrichMessages(list); });
  views.extendBootstrap((user, payload) => { payload.filePolicy = policy.forUser(user); });

  // Unsent uploads: only their uploader may read them. Everything else follows the core rule (conversation access).
  access.registerFileRule('file', async (user, f) => {
    if (!f.message_id && f.origin) return f.user_id === user.id;
    if (f.channel_id) return !!(await access.canSeeChannel(user, f.channel_id));
    return f.user_id === user.id;
  });

  // Multer errors -> Spanish JSON errors with the workspace limit.
  function multerError(res, e, files) {
    discard(files);
    if (e && e.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: `El archivo supera el límite de ${policy.fmtSize(policy.get().maxMb * MB)} de este espacio de trabajo.`, code: 'file_too_large' });
    }
    if (e && (e.code === 'LIMIT_FILE_COUNT' || e.code === 'LIMIT_UNEXPECTED_FILE')) return res.status(400).json({ error: 'Puedes adjuntar hasta 10 archivos por mensaje.', code: 'too_many_files' });
    return http.sendError(res, e);
  }
  const multipart = (field, { maxFiles = 10, maxBytes } = {}) => (req, res, next) => {
    const mw = storage.uploader({ maxFiles, maxBytes: maxBytes || policy.get().maxMb * MB });
    const run = maxFiles === 1 ? mw.single(field) : mw.array(field, maxFiles);
    run(req, res, (e) => (e ? multerError(res, e, req.files || (req.file ? [req.file] : [])) : next()));
  };
  const param = (req, k) => (req.query && req.query[k] !== undefined ? req.query[k] : req.body && req.body[k]);

  // POST /api/upload?channelId=&parentId=&kind=clip&clipType=&durationMs=&title=&waveform=  (multipart files[])
  // clipType=voice: voice note (one real audio file, duration required, max 5 min, waveform digits).
  // -> {files: [fileItem]} — files are attached to a message afterwards with message:send {files: [ids]}.
  app.post('/api/upload', auth.requireAuth, async (req, res, next) => {
    try {
      limited(uploadLimiter, req.user);
      if (req.query.channelId) await service.uploadTarget(req.user, req.query.channelId, { parentId: req.query.parentId });
    } catch (e) { http.sendError(res, e); return; }
    next();
  }, multipart('files'), H(async (req) => {
    try {
      const channelId = param(req, 'channelId');
      if (req.query.channelId && req.body && req.body.channelId && req.body.channelId !== req.query.channelId) throw util.userError('Solicitud inválida');
      const ch = await service.uploadTarget(req.user, channelId, { parentId: param(req, 'parentId') });
      if (!req.files || !req.files.length) throw util.userError('No llegó ningún archivo', 400, 'no_files');
      const kind = String(param(req, 'kind') || '');
      const files = await service.registerUploads(req.user, ch, req.files, {
        subtype: kind === 'clip' ? 'clip' : null,
        clipType: String(param(req, 'clipType') || ''),
        durationMs: param(req, 'durationMs'),
        title: param(req, 'title'),
        waveform: param(req, 'waveform'),
      });
      return { files };
    } catch (e) { discard(req.files); throw e; }
  }));

  // Snippet body: JSON {content} or multipart part "content" (so 1 MB snippets fit past the JSON body limit).
  function snippetBody(req) {
    let content = req.body && typeof req.body.content === 'string' ? req.body.content : undefined;
    if (req.file) {
      try { content = fs.readFileSync(storage.pathOf(req.file.filename), 'utf8'); } finally { discard([req.file]); }
    }
    return { title: param(req, 'title'), language: param(req, 'language'), content };
  }
  const snippetUpload = multipart('content', { maxFiles: 1, maxBytes: 1024 * 1024 + 1024 });

  // POST /api/files/snippets {channelId, parentId?, title, language, content} -> {file}
  app.post('/api/files/snippets', auth.requireAuth, snippetUpload, H(async (req) => {
    limited(snippetLimiter, req.user, 'Vas muy rápido, espera un momento.');
    const b = snippetBody(req);
    return { file: await service.createSnippet(req.user, { ...b, channelId: param(req, 'channelId'), parentId: param(req, 'parentId') }) };
  }));

  // GET /api/files?type=images,pdf&channelId=&userId=&q=&sort=newest|oldest|name|largest&offset=&limit=&media=1
  app.get('/api/files', auth.requireAuth, H((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return service.list(req.user, {
      type: req.query.type, channelId: req.query.channelId, userId: req.query.userId, q: req.query.q, sort: req.query.sort,
      offset: req.query.offset, limit: req.query.limit, mediaOnly: req.query.media === '1',
    });
  }));

  // Effective upload policy for me (+ settings for admins).
  app.get('/api/files/policy', auth.requireAuth, H((req) => policy.forUser(req.user)));

  // PUT /api/files/settings (admins) {maxMb, mode, exts, guestsCanUpload, clipsEnabled, clipMaxSeconds, quotaGb(owner)}
  app.put('/api/files/settings', auth.requireAuth, auth.requireAdmin, H(async (req) => {
    const before = policy.get();
    const r = await policy.update(req.user, req.body || {});
    await ctx.audit(req.user.id, 'files.settings.updated', { before, after: r.policy });
    rt.toAll('files:policy', {});
    if (r.sharedChanged && r.publicPolicies) rt.toAll('workspace:policies', r.publicPolicies); // 08 admin clients
    return policy.forUser(req.user);
  }));

  // Storage usage (admins).
  app.get('/api/files/storage', auth.requireAuth, auth.requireAdmin, H((req) => service.storageUsage(req.user)));

  // File details: {file, shares (only conversations I can read), canEdit, canDelete}
  app.get('/api/files/:id', auth.requireAuth, H((req) => service.details(req.user, req.params.id)));

  // Text content for snippets / code previews (first 1 MB).
  app.get('/api/files/:id/content', auth.requireAuth, H((req, res) => { res.setHeader('Cache-Control', 'no-store'); return service.textContent(req.user, req.params.id); }));

  // PATCH /api/files/:id {title, altText} (uploader)
  app.patch('/api/files/:id', auth.requireAuth, H(async (req) => ({ file: await service.editDetails(req.user, req.params.id, req.body || {}) })));

  // PUT /api/files/:id/snippet {title, language, content} (uploader)
  app.put('/api/files/:id/snippet', auth.requireAuth, snippetUpload, H(async (req) => {
    limited(snippetLimiter, req.user, 'Vas muy rápido, espera un momento.');
    return { file: await service.updateSnippet(req.user, req.params.id, snippetBody(req)) };
  }));

  // DELETE /api/files/:id — cancel my unsent upload, or delete a file everywhere (uploader / admin).
  app.delete('/api/files/:id', auth.requireAuth, H((req) => service.deleteFile(req.user, req.params.id)));

  // POST /api/files/:id/share {channelId, text?, parentId?} -> {ok, message}
  app.post('/api/files/:id/share', auth.requireAuth, H((req) => {
    limited(shareLimiter, req.user, 'Vas muy rápido, espera un momento.');
    const b = req.body || {};
    return service.shareFile(req.user, req.params.id, { channelId: b.channelId, text: b.text, parentId: b.parentId });
  }));

  // Profile photo (square PNG/JPG cropped in the browser).
  app.post('/api/me/avatar', auth.requireAuth, (req, res, next) => {
    try { limited(avatarLimiter, req.user, 'Vas muy rápido, espera un momento.'); next(); } catch (e) { http.sendError(res, e); }
  }, multipart('file', { maxFiles: 1, maxBytes: 10 * MB }), H((req) => {
    if (!req.file) throw util.userError('No llegó ninguna imagen', 400, 'no_files');
    return service.setAvatar(req.user, req.file);
  }));
  app.delete('/api/me/avatar', auth.requireAuth, H((req) => service.removeAvatar(req.user)));

  // GET /files/:id (?dl=1 download, ?raw=1 text as text/plain) — only people who can read the conversation.
  // Also with an API token (Authorization: Bearer, Slack url_private) — same per-file access check.
  const serveRoute = async (req, res) => {
    try {
      const u = await auth.fileUserFromReq(req);
      if (!u) return res.status(401).json({ error: 'Tu sesión terminó. Vuelve a iniciar sesión.', code: 'unauthorized' });
      const f = await storage.getFile(String(req.params.id || ''));
      if (!f || !(await access.canSeeFile(u, f))) return res.status(404).json({ error: 'Archivo no encontrado', code: 'not_found' });
      return serve(req, res, f, { download: req.query.dl === '1' || req.query.dl === 'true', text: req.query.raw === '1' && (f.subtype === 'snippet' || f.preview !== null) });
    } catch (e) { return http.sendError(res, e); }
  };
  app.get('/files/:id', serveRoute);
  app.head('/files/:id', serveRoute);

  // Deleting the message of an upload deletes its shares too.
  bus.on('message.deleted', async () => { await service.cascadeOrphans(); });

  // Maintenance: unsent uploads / orphan blobs (every 6 h), legacy rows backfill (sniffed type, dimensions, previews).
  // In-process timers (unref'd) rather than DB jobs: nothing to persist, and they stop with the process.
  const safely = (fn) => async () => {
    try { if (db.isOpen) await fn(); } catch (e) { if (db.isOpen) console.error('[files] mantenimiento', e.message); }
  };
  const backfillTick = safely(async () => { if ((await service.backfill(200)) === 200) setTimeout(backfillTick, 1000).unref?.(); });
  setTimeout(backfillTick, 3000).unref?.();
  setTimeout(safely(() => service.gc()), 10 * 60e3).unref?.();
  setInterval(safely(() => service.gc()), 6 * 3600e3).unref?.();
}

module.exports = { register };
