// Feature 02 "threads": threads (follow, unread, Hilos view), reactions + emoji (picker data, custom emoji, frequent,
// preferences), pins ("Fijados") and "Más tarde" (saved items with reminders).
//
// Socket events (ack payloads; errors as {error, code}):
//   thread {parentId}                        -> {parent, replies, channelId, following, lastReadAt, unread, mentions}
//   thread:follow {parentId, following}      -> {rootId, following}
//   thread:read {parentId, ts?}              -> {rootId, lastReadAt}
//   threads:list {offset?, limit?}           -> {threads, hasMore, total}
//   threads:summary                          -> {unreadThreads, mentionThreads, unread}
//   threads:read-all                         -> {at}
//   reaction:toggle {id, emoji}              -> {ok, added, emoji}      reaction:add / reaction:remove (idempotent)
//   emoji:list                               -> {custom, addPolicy, canAdd, frequent, prefs}
//   emoji:alias {name, target}               -> {emoji}
//   emoji:remove {id}                        -> {ids, names}
//   emoji:settings {addPolicy}               -> {addPolicy}
//   emoji:prefs {skinTone?, oneClick?}       -> prefs
//   pin:toggle {id, pinned?}                 -> {ok, pinned, pinCount}
//   pins:list {channelId}                    -> {pins, pinCount, canPin}
//   later:list {state, offset?, limit?, includeUpcoming?} -> {items, hasMore, counts}
//   later:save {messageId|fileId, remindAt?} -> {item, counts}
//   later:update {id, state?, remindAt?}     -> {item, counts}
//   later:remove {id|messageId|fileId}       -> {counts}
//   later:counts                             -> counts
//   later:clear-completed                    -> {deleted, counts}
// Server -> client: thread:subscription, thread:unread, thread:read, threads:summary, threads:read-all, emoji:added,
//   emoji:removed, emoji:settings, emoji:prefs, pins:changed, later:item, later:removed, later:counts, later:reminder.
//   PUT /api/emoji/settings.
const threadsModule = require('./threads');
const emojiModule = require('./emoji');
const pinsModule = require('./pins');
const laterModule = require('./later');

async function register(ctx) {
  const { on, app, auth, http, storage, views, util } = ctx;
  const threads = threadsModule(ctx);
  const emoji = emojiModule(ctx);
  const pins = pinsModule(ctx);
  const later = laterModule(ctx);
  await later.reconcile();

  views.extendBootstrap(async (user, payload) => {
    await threads.bootstrap(user, payload);
    await emoji.bootstrap(user, payload);
    await later.bootstrap(user, payload);
  });

  // ---------- threads ----------
  on('thread', (user, { parentId }) => threads.open(user, String(parentId || '')), { rateLimit: { max: 60, windowMs: 10e3 } });
  on('thread:follow', (user, { parentId, following }) => threads.setFollowing(user, String(parentId || ''), following !== false), { rateLimit: { max: 30, windowMs: 10e3 } });
  on('thread:read', (user, { parentId, ts }) => threads.markRead(user, String(parentId || ''), ts), { rateLimit: { max: 120, windowMs: 10e3 } });
  on('threads:list', (user, { offset, limit }) => threads.list(user, { offset, limit }), { rateLimit: { max: 30, windowMs: 10e3 } });
  on('threads:summary', (user) => threads.summary(user), { rateLimit: { max: 30, windowMs: 10e3 } });
  on('threads:read-all', (user) => threads.markAllRead(user), { rateLimit: { max: 10, windowMs: 10e3 } });

  // ---------- reactions ----------
  const RL_REACT = { max: 60, windowMs: 60e3 };
  on('reaction:toggle', (user, d) => emoji.react(user, d, 'toggle'), { rateLimit: RL_REACT });
  on('reaction:add', (user, d) => emoji.react(user, d, 'add'), { rateLimit: RL_REACT });
  on('reaction:remove', (user, d) => emoji.react(user, d, 'remove'), { rateLimit: RL_REACT });

  // ---------- emoji ----------
  on('emoji:list', async (user) => ({
    custom: await emoji.catalog(user), addPolicy: await emoji.addPolicy(), canAdd: await emoji.canAdd(user), frequent: await emoji.frequent(user.id), prefs: await emoji.getPrefs(user.id),
  }), { rateLimit: { max: 20, windowMs: 10e3 } });
  on('emoji:alias', async (user, d) => ({ emoji: await emoji.createAlias(user, { name: d.name, target: d.target }) }), { rateLimit: { max: 20, windowMs: 60e3 } });
  on('emoji:remove', (user, { id }) => emoji.remove(user, id), { rateLimit: { max: 30, windowMs: 60e3 } });
  on('emoji:settings', (user, { addPolicy }) => emoji.setPolicy(user, addPolicy), { rateLimit: { max: 10, windowMs: 60e3 } });
  on('emoji:prefs', (user, d) => emoji.setPrefs(user, d), { rateLimit: { max: 20, windowMs: 60e3 } });

  const upload = storage.uploader({ maxFiles: 1, maxBytes: 2 * 1024 * 1024 });
  app.get('/api/emoji', auth.requireAuth, http.handler(async (req) => ({
    custom: await emoji.catalog(req.user), addPolicy: await emoji.addPolicy(), canAdd: await emoji.canAdd(req.user),
  })));
  app.post('/api/emoji', auth.requireAuth, async (req, res, next) => {
    if (!(await emoji.canAdd(req.user))) return res.status(403).json({ error: 'No tienes permiso para añadir emojis personalizados', code: 'forbidden' });
    next();
  }, (req, res, next) => upload.single('image')(req, res, (e) => {
    if (!e) return next();
    if (req.file) storage.remove(req.file.filename);
    if (e.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'La imagen debe pesar menos de 128 KB', code: 'emoji_too_large' });
    return http.sendError(res, e);
  }), http.handler(async (req) => {
    if (!req.file) throw util.userError('Elige una imagen', 400, 'emoji_file_required');
    return { emoji: await emoji.createImage(req.user, { disk: req.file.filename, name: req.body && req.body.name, originalName: req.file.originalname, size: req.file.size, mime: req.file.mimetype }) };
  }));
  app.post('/api/emoji/alias', auth.requireAuth, http.handler(async (req) => ({ emoji: await emoji.createAlias(req.user, { name: req.body && req.body.name, target: req.body && req.body.target }) })));
  app.delete('/api/emoji/:id', auth.requireAuth, http.handler((req) => emoji.remove(req.user, req.params.id)));
  app.put('/api/emoji/settings', auth.requireAuth, http.handler((req) => emoji.setPolicy(req.user, req.body && req.body.addPolicy)));

  // ---------- pins ----------
  on('pin:toggle', async (user, { id, pinned }) => {
    const r = await pins.setPin(user, { id, pinned });
    return { ok: true, pinned: r.pinned, pinCount: r.pinCount };
  }, { rateLimit: { max: 30, windowMs: 10e3 } });
  on('pins:list', (user, { channelId }) => pins.list(user, channelId), { rateLimit: { max: 30, windowMs: 10e3 } });

  // ---------- Más tarde ----------
  const RL_LATER = { max: 60, windowMs: 10e3 };
  on('later:list', (user, d) => later.list(user, { state: d.state || 'in_progress', offset: d.offset, limit: d.limit, includeUpcoming: d.includeUpcoming !== false }), { rateLimit: RL_LATER });
  on('later:save', (user, d) => later.save(user, { messageId: d.messageId, fileId: d.fileId, remindAt: d.remindAt }), { rateLimit: RL_LATER });
  on('later:update', (user, d) => later.update(user, { id: d.id, state: d.state, remindAt: d.remindAt }), { rateLimit: RL_LATER });
  on('later:remove', (user, d) => later.remove(user, { id: d.id, messageId: d.messageId, fileId: d.fileId }), { rateLimit: RL_LATER });
  on('later:counts', (user) => later.counts(user), { rateLimit: RL_LATER });
  on('later:clear-completed', (user) => later.clearCompleted(user), { rateLimit: { max: 5, windowMs: 10e3 } });

  return { threads, emoji, pins, later };
}

module.exports = { register };
