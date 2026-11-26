// Feature 01 — Mensajes y compositor (server side).
// The shared pipeline lives in src/core/messages.js; this module exposes it over the socket protocol and adds:
// idempotent optimistic sends (clientId), @channel/@here confirmation, mark unread, permalinks (message:get),
// forwarding with per-viewer access, server-synced drafts + "Borradores y enviados", composer preferences and
// link previews (unfurls, SSRF-safe, cached, removable by the author).
const fs = require('fs');
const path = require('path');
const unfurl = require('./unfurl');
const mentionNotice = require('./mentions');
const { registerQuotes } = require('./quotes');
const { registerReceipts } = require('./receipts');

const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const BROADCAST_CONFIRM_OVER = 6; // channels with more than 6 members ask before notifying everyone
const MAX_DRAFTS = 500;
const MAX_UNFURLS = 5;
const UNFURL_TTL_OK = 24 * 3600e3;
const UNFURL_TTL_FAIL = 3600e3;

const PREF_DEFAULTS = Object.freeze({
  enterSends: true, // Enter envía, Shift+Enter nueva línea (false: Enter = nueva línea, Ctrl+Enter envía)
  showFormattingBar: true,
  linkPreviews: true,
  linkPreviewMedia: true,
  convertEmoticons: true,
  jumbomoji: true,
});

function register(ctx) {
  const { on, app, db, access, messages, rt, util, views, bus, auth, config, jobs, mentions } = ctx;
  const { AppError } = util;
  const err = (msg, code, status = 400) => new AppError(msg, { status, code });
  const NO_ACCESS = () => err('Ese mensaje fue eliminado o no tienes acceso a él', 'not_found', 404);
  const str = (v, max = 64) => String(v ?? '').slice(0, max);

  // Background work that uses the database must not run on (or race with) the transaction that triggered it:
  // wait until the caller's db.tx is over, then run it detached from the request.
  const afterTx = (fn, label) => {
    const go = () => {
      if (db.inTransaction) { setTimeout(go, 10); return; }
      Promise.resolve().then(fn).catch((e) => console.error(`[${label}]`, e && e.message));
    };
    setImmediate(go);
  };

  const visibleChannel = async (user, channelId) => {
    const ch = await access.getChannel(str(channelId));
    if (!ch || !(await access.canSeeChannel(user, ch))) throw util.forbidden('No tienes acceso a esta conversación');
    return ch;
  };
  const quotes = registerQuotes(ctx);
  registerReceipts(ctx);

  const memberChannel = async (user, channelId) => {
    const ch = await access.getChannel(str(channelId));
    if (!ch || !(await access.canSeeChannel(user, ch)) || !(await access.isMember(user, ch))) throw util.forbidden('No tienes acceso a esta conversación');
    return ch;
  };

  // ---------------------------------------------------------------- history
  // history {channelId, before?, after?, around?, limit=50} -> {messages, hasMore, hasNewer}
  on('history', async (user, { channelId, before, after, around, limit }, ack, socket) => {
    const ch = await visibleChannel(user, channelId);
    if (!(await access.isMember(user, ch))) rt.previewChannel(socket, ch.id); // public channel preview: receive live messages too
    return messages.history(ch.id, { before, after, around, limit });
  }, { rateLimit: { max: 60, windowMs: 10e3 } });

  // message:get {id} -> {message, channelId, rootId} — permalinks, forwarded "Ver mensaje", internal link cards.
  on('message:get', async (user, { id }) => {
    const row = await messages.getMessage(str(id));
    if (!row || !(await access.canSeeChannel(user, row.channel_id))) throw NO_ACCESS();
    if (row.deleted && !row.reply_count) throw NO_ACCESS();
    const view = await messages.msgView(row);
    return { message: view, channelId: row.channel_id, rootId: row.parent_id || null };
  }, { rateLimit: { max: 120, windowMs: 10e3 } });

  // ---------------------------------------------------------------- send / edit / delete
  const broadcastsIn = (text) => {
    const p = mentions.parse(text);
    return ['everyone', 'channel', 'here'].filter((k) => p[k]);
  };
  async function checkBroadcast(user, ch, text, confirmed) {
    const b = broadcastsIn(text);
    if (!b.length || ch.type === 'dm' || ch.type === 'group' || confirmed) return;
    const { n } = await db.get('SELECT COUNT(*) AS n FROM channel_members cm JOIN users u ON u.id = cm.user_id WHERE cm.channel_id = ? AND u.deactivated = 0 AND u.is_bot = 0', [ch.id]);
    if (n > BROADCAST_CONFIRM_OVER) {
      const e = err(`Esto notificará a ${n} personas. Confirma para enviarlo.`, 'broadcast_confirmation_required', 409);
      e.memberCount = n;
      throw e;
    }
  }

  async function clearDraft(user, channelId, parentId) {
    const r = await db.run('DELETE FROM message_drafts WHERE user_id = ? AND channel_id = ? AND parent_id = ?', [user.id, channelId, parentId || '']);
    if (r.changes) rt.toUser(user.id, 'draft:updated', { channelId, parentId: parentId || null, text: '', files: [], updatedAt: Date.now() });
  }

  // message:send {channelId, text, parentId?, files?, alsoInChannel?, blocks?, subtype?, clientId?, confirmBroadcast?,
  //   quoteId? ("Responder": a message of the same conversation), silent? ("Enviar sin notificar")}
  //   -> {ok, message, clientId?, duplicate?}
  on('message:send', async (user, d) => {
    const clientId = d.clientId !== undefined && d.clientId !== null && CLIENT_ID_RE.test(String(d.clientId)) ? String(d.clientId) : null;
    // a retried send (same clientId) waits for the first one and gets the same message back — never a duplicate
    return clientId ? db.withLock(`message:send:${user.id}:${clientId}`, () => send(user, d, clientId)) : send(user, d, null);
  }, { rateLimit: { max: 30, windowMs: 10e3 } });

  async function send(user, d, clientId) {
    if (clientId) {
      const prev = await db.get('SELECT message_id FROM message_client_ids WHERE user_id = ? AND client_id = ?', [user.id, clientId]);
      const row = prev && await messages.getMessage(prev.message_id);
      if (row && (await access.canSeeChannel(user, row.channel_id))) return { ok: true, message: await messages.msgView(row), clientId, duplicate: true };
    }
    const ch = await access.getChannel(str(d.channelId));
    if (ch && (await access.isMember(user, ch))) {
      try { await checkBroadcast(user, ch, d.text, !!d.confirmBroadcast); } catch (e) {
        if (e.code === 'broadcast_confirmation_required') return { error: e.message, code: e.code, memberCount: e.memberCount };
        throw e;
      }
    }
    const quoteId = ch ? await quotes.check(ch.id, d.quoteId) : null;
    let message;
    const create = async () => {
      message = await messages.createMessage({ user }, {
        channelId: str(d.channelId),
        userId: user.id,
        text: d.text,
        parentId: d.parentId ? str(d.parentId) : null,
        files: d.files,
        alsoInChannel: !!d.alsoInChannel,
        blocks: d.blocks,
        subtype: d.subtype,
        silent: d.silent === true,
      });
      if (quoteId) await quotes.save(message.id, quoteId);
    };
    if (quoteId) await db.tx(create); else await create();
    if (quoteId) {
      message = await messages.msgView(await messages.getMessage(message.id));
      rt.toChannel(message.channelId, 'message:updated', message);
    }
    if (clientId) {
      await db.run('INSERT INTO message_client_ids (user_id, client_id, message_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', [user.id, clientId, message.id, Date.now()]);
    }
    await clearDraft(user, message.channelId, d.parentId ? message.parentId : null);
    return { ok: true, message, ...(clientId ? { clientId } : {}) };
  }

  // message:edit {id, text, blocks?}
  on('message:edit', async (user, { id, text, blocks }) => {
    const message = await messages.updateMessage({ user }, { id: str(id), text, blocks });
    return { ok: true, message };
  }, { rateLimit: { max: 30, windowMs: 10e3 } });

  // message:delete {id}
  on('message:delete', async (user, { id }) => {
    await messages.deleteMessage({ user }, { id: str(id) });
    return { ok: true };
  }, { rateLimit: { max: 30, windowMs: 10e3 } });

  // ---------------------------------------------------------------- typing / read state
  // typing {channelId, parentId?} — relayed (throttled) to the other members only
  on('typing', async (user, { channelId, parentId }) => {
    const ch = await access.getChannel(str(channelId));
    if (!ch || !(await access.isMember(user, ch)) || ch.archived) return { ok: false };
    rt.typing(user, ch.id, parentId ? str(parentId) : null);
    return { ok: true };
  });

  // read {channelId, ts?} — marks the conversation read (ts lets "mark unread from here" move it back)
  on('read', async (user, { channelId, ts }) => {
    const ch = await access.getChannel(str(channelId));
    if (!ch || !(await access.isMember(user, ch))) return { ok: false };
    await messages.markRead(user, ch.id, ts);
    return { ok: true };
  }, { rateLimit: { max: 60, windowMs: 10e3 } });

  // message:markUnread {id} — "Marcar como no leído": the conversation becomes unread from this message on.
  on('message:markUnread', async (user, { id }) => {
    const row = await messages.getMessage(str(id));
    if (!row || !(await access.isMember(user, row.channel_id)) || !(await access.canSeeChannel(user, row.channel_id))) throw NO_ACCESS();
    if (row.parent_id && !row.also_in_channel) throw err('Para las respuestas de un hilo, marca el hilo como no leído', 'thread_reply');
    await messages.markRead(user, row.channel_id, row.created_at - 1);
    const ch = await access.getChannel(row.channel_id);
    return { ok: true, channel: await views.chView(user, ch), lastReadAt: row.created_at - 1 };
  }, { rateLimit: { max: 30, windowMs: 10e3 } });

  // ---------------------------------------------------------------- forwarding
  // Can the viewer read message `id` — directly (its conversation) or through a forward they can read?
  async function canReach(user, id, depth = 0) {
    const m = await db.get('SELECT id, channel_id FROM messages WHERE id = ?', [id]);
    if (!m) return false;
    if (await access.canSeeChannel(user, m.channel_id)) return true;
    if (depth >= 3) return false;
    const via = await db.all('SELECT message_id FROM message_forwards WHERE source_id = ? LIMIT 50', [id]);
    for (const r of via) if (await canReach(user, r.message_id, depth + 1)) return true;
    return false;
  }

  const hasExternalGuests = async (dest, src) => !!(await db.get(`SELECT 1 AS x FROM channel_members d JOIN users u ON u.id = d.user_id
    WHERE d.channel_id = ? AND u.role = 'guest' AND u.id NOT IN (SELECT user_id FROM channel_members WHERE channel_id = ?) LIMIT 1`, [dest.id, src.id]));

  // Conversations a message's content comes from: its own and, when it forwards something, every original along
  // the chain. A chain too long to check yields a null entry (treated as private by the caller).
  const MAX_CHAIN = 50;
  async function originChannels(row) {
    const out = [];
    let cur = row;
    for (let i = 0; cur; i++) {
      if (i >= MAX_CHAIN) { out.push(null); break; }
      out.push(await access.getChannel(cur.channel_id));
      const f = await db.get('SELECT source_id FROM message_forwards WHERE message_id = ?', [cur.id]);
      cur = f ? await messages.getMessage(f.source_id) : null;
    }
    return out;
  }

  // message:forward {id, channelId, text?, confirmBroadcast?} -> {ok, message}
  on('message:forward', async (user, d) => {
    const src = await messages.getMessage(str(d.id));
    if (!src || !(await canReach(user, src.id))) throw NO_ACCESS();
    if (src.deleted) throw err('Ese mensaje fue eliminado', 'deleted');
    if (src.system) throw err('Los mensajes del sistema no se pueden reenviar', 'forward_not_allowed', 403);
    const dest = await access.getChannel(str(d.channelId));
    if (!dest || !(await access.canSeeChannel(user, dest)) || !(await access.isMember(user, dest))) throw util.forbidden('No puedes publicar en esa conversación');
    if (dest.archived) throw err('Canal archivado', 'archived', 403);
    // Privacy: content from private conversations never reaches external guests who aren't already in the source —
    // including the originals of a forward of a forward (the recipients can open every card along the chain).
    for (const c of await originChannels(src)) {
      if (!c || (c.type !== 'public' && dest.id !== c.id && (await hasExternalGuests(dest, c)))) {
        throw err('Los mensajes de conversaciones privadas no se pueden reenviar a conversaciones con invitados externos', 'forward_not_allowed', 403);
      }
    }
    const text = String(d.text ?? '');
    try { await checkBroadcast(user, dest, text, !!d.confirmBroadcast); } catch (e) {
      if (e.code === 'broadcast_confirmation_required') return { error: e.message, code: e.code, memberCount: e.memberCount };
      throw e;
    }
    // The message is created with a placeholder block so the empty-comment case is valid; the forward row is the
    // source of truth (views expose it as `forwardOf`).
    let message;
    const now = Date.now();
    await db.tx(async () => {
      message = await messages.createMessage({ user }, { channelId: dest.id, userId: user.id, text, blocks: [{ type: 'forward', messageId: src.id }] });
      await db.run('INSERT INTO message_forwards (message_id, source_id, forwarded_by, created_at) VALUES (?, ?, ?, ?)', [message.id, src.id, user.id, now]);
    });
    const fresh = await messages.msgView(await messages.getMessage(message.id));
    rt.toChannel(dest, 'message:updated', fresh);
    return { ok: true, message: fresh };
  }, { rateLimit: { max: 20, windowMs: 60e3 } });

  const authorStub = async (id) => {
    const u = id ? await access.getUser(id) : null;
    return u ? { id: u.id, name: u.display_name || u.name, avatarUrl: u.avatar_file_id ? `/files/${u.avatar_file_id}` : null, isBot: !!u.is_bot } : null;
  };

  // forward:resolve {ids: [messageIds that forward something]} -> {items: {[id]: card | null}}
  // Card = {sourceId, access: 'member'|'none', source: msgView-lite | null, deleted, author, channel?, from}
  on('forward:resolve', async (user, { ids }) => {
    const list = [...new Set((Array.isArray(ids) ? ids : []).map((x) => str(x)).filter(Boolean))].slice(0, 100);
    const items = {};
    for (const id of list) {
      const f = await db.get('SELECT source_id FROM message_forwards WHERE message_id = ?', [id]);
      if (!f || !(await canReach(user, id))) { items[id] = null; continue; }
      const src = await messages.getMessage(f.source_id);
      if (!src) { items[id] = { sourceId: f.source_id, unavailable: true }; continue; }
      const srcCh = await access.getChannel(src.channel_id);
      const canSee = !!srcCh && (await access.canSeeChannel(user, srcCh));
      // Clients never read a private conversation they are not in through a card (forwards made before the
      // forward-time check, or the client joined the destination later).
      if (!canSee && access.isGuest(user) && (!srcCh || srcCh.type !== 'public')) { items[id] = { sourceId: src.id, unavailable: true }; continue; }
      const view = await messages.msgView(src);
      const from = srcCh ? (srcCh.type === 'dm' || srcCh.type === 'group' ? 'dm' : srcCh.type) : 'unknown';
      items[id] = {
        sourceId: src.id,
        access: canSee ? 'member' : 'none',
        deleted: !!src.deleted,
        source: src.deleted ? null : {
          id: view.id, text: view.text, at: view.at, edited: view.edited, subtype: view.subtype, parentId: canSee ? view.parentId : null,
          files: view.files.map((x) => ({ id: canSee ? x.id : null, name: x.name, size: x.size, mime: x.mime, width: x.width, height: x.height })),
          forwardOf: view.forwardOf || null,
        },
        author: await authorStub(src.user_id),
        from,
        channel: canSee && srcCh ? { id: srcCh.id, name: srcCh.name, type: srcCh.type } : null,
      };
    }
    return { items };
  }, { rateLimit: { max: 60, windowMs: 10e3 } });

  // ---------------------------------------------------------------- drafts & sent
  const draftView = (r) => ({
    channelId: r.channel_id, parentId: r.parent_id || null, text: r.text, files: util.parseJson(r.files, []), updatedAt: r.updated_at,
  });
  async function listDrafts(user) {
    const f = access.visibleChannelsSql(user, 'd.channel_id');
    return (await db.all(`SELECT d.* FROM message_drafts d JOIN channel_members cm ON cm.channel_id = d.channel_id AND cm.user_id = d.user_id
      WHERE d.user_id = ? AND ${f.sql} ORDER BY d.updated_at DESC LIMIT ?`, [user.id, ...f.params, MAX_DRAFTS])).map(draftView);
  }

  // draft:set {channelId, parentId?, text, files?} — empty text and no files deletes the draft.
  on('draft:set', async (user, d, ack, socket) => {
    const ch = await memberChannel(user, d.channelId);
    const parentId = d.parentId ? str(d.parentId) : '';
    if (parentId && !(await db.get('SELECT 1 AS x FROM messages WHERE id = ? AND channel_id = ?', [parentId, ch.id]))) throw NO_ACCESS();
    const text = String(d.text ?? '').replace(/\u0000/g, '').slice(0, messages.MAX_TEXT);
    const files = (Array.isArray(d.files) ? d.files : []).map((x) => str(typeof x === 'string' ? x : x && x.id)).filter(Boolean).slice(0, 10);
    const ownFiles = files.length ? await db.all(`SELECT id, name, size, mime, width, height FROM files WHERE id IN (SELECT value FROM bz_each(?))
      AND user_id = ? AND channel_id = ? AND message_id IS NULL`, [JSON.stringify(files), user.id, ch.id]) : [];
    const now = Date.now();
    if (!text.trim() && !ownFiles.length) {
      await db.run('DELETE FROM message_drafts WHERE user_id = ? AND channel_id = ? AND parent_id = ?', [user.id, ch.id, parentId]);
    } else {
      await db.tx(async () => {
        const { n: count } = await db.get('SELECT COUNT(*) AS n FROM message_drafts WHERE user_id = ?', [user.id]);
        const exists = await db.get('SELECT 1 AS x FROM message_drafts WHERE user_id = ? AND channel_id = ? AND parent_id = ?', [user.id, ch.id, parentId]);
        if (!exists && count >= MAX_DRAFTS) {
          await db.run(`DELETE FROM message_drafts WHERE (user_id, channel_id, parent_id) IN
            (SELECT user_id, channel_id, parent_id FROM message_drafts WHERE user_id = ? ORDER BY updated_at LIMIT 1)`, [user.id]);
        }
        await db.run(`INSERT INTO message_drafts (user_id, channel_id, parent_id, text, files, updated_at) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT (user_id, channel_id, parent_id) DO UPDATE SET text = excluded.text, files = excluded.files, updated_at = excluded.updated_at`,
        [user.id, ch.id, parentId, text, ownFiles.length ? JSON.stringify(ownFiles) : null, now]);
      });
    }
    const payload = { channelId: ch.id, parentId: parentId || null, text: text.trim() || ownFiles.length ? text : '', files: ownFiles, updatedAt: now };
    socket.to(`u:${user.id}`).emit('draft:updated', payload); // the user's other devices
    return { ok: true, draft: payload };
  }, { rateLimit: { max: 120, windowMs: 60e3 } });

  // draft:list -> {drafts}
  on('draft:list', async (user) => ({ drafts: await listDrafts(user) }), { rateLimit: { max: 30, windowMs: 10e3 } });

  // messages:sent {before?, limit?} -> {messages, hasMore} — own messages, newest first, in conversations still readable.
  on('messages:sent', async (user, { before, limit }) => {
    const lim = Math.min(Math.max(Number(limit) || 30, 1), 100);
    const b = Number.isFinite(Number(before)) && before ? Math.floor(Number(before)) : Number.MAX_SAFE_INTEGER;
    const f = access.visibleChannelsSql(user, 'm.channel_id');
    const rows = await db.all(`SELECT m.* FROM messages m WHERE m.user_id = ? AND m.deleted = 0 AND m.system = 0 AND m.created_at < ?
      AND ${f.sql} ORDER BY m.created_at DESC, m.seq DESC LIMIT ?`, [user.id, b, ...f.params, lim + 1]);
    return { messages: await messages.messageViews(rows.slice(0, lim)), hasMore: rows.length > lim };
  }, { rateLimit: { max: 30, windowMs: 10e3 } });

  bus.on('member.left', async ({ channel, userId }) => {
    const id = channel && (channel.id || channel);
    if (id && userId) await db.run('DELETE FROM message_drafts WHERE user_id = ? AND channel_id = ?', [userId, id]);
  });

  // ---------------------------------------------------------------- preferences
  const readPrefs = async (userId) => ({ ...PREF_DEFAULTS, ...util.parseJson((await db.get('SELECT data FROM message_prefs WHERE user_id = ?', [userId]))?.data, {}) });
  // messages:prefs {prefs?: {...}} -> {prefs} (no prefs = read)
  on('messages:prefs', async (user, { prefs }) => {
    if (util.isObj(prefs)) {
      const cur = await db.tx(async () => {
        const c = await readPrefs(user.id);
        for (const [k, v] of Object.entries(prefs)) if (k in PREF_DEFAULTS && typeof v === typeof PREF_DEFAULTS[k]) c[k] = v;
        await db.run('INSERT INTO message_prefs (user_id, data) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET data = excluded.data', [user.id, JSON.stringify(c)]);
        return c;
      });
      rt.toUser(user.id, 'messages:prefs', cur);
      return { ok: true, prefs: cur };
    }
    return { ok: true, prefs: await readPrefs(user.id) };
  }, { rateLimit: { max: 30, windowMs: 10e3 } });

  views.extendBootstrap(async (user, payload) => {
    payload.drafts = await listDrafts(user);
    payload.messagePrefs = await readPrefs(user.id);
  });

  // ---------------------------------------------------------------- message view extensions
  views.extendMessage(async (out) => {
    const live = out.filter((m) => !m.deleted);
    if (!live.length) return;
    const ids = JSON.stringify(live.map((m) => m.id));
    const fwd = new Map((await db.all('SELECT message_id, source_id FROM message_forwards WHERE message_id IN (SELECT value FROM bz_each(?))', [ids]))
      .map((r) => [r.message_id, r.source_id]));
    const ufs = new Map();
    for (const r of await db.all(`SELECT mu.message_id, mu.url, uc.data, uc.image_hash FROM message_unfurls mu JOIN unfurl_cache uc ON uc.url = mu.url
      WHERE mu.message_id IN (SELECT value FROM bz_each(?)) AND mu.status = 'ready' AND mu.hidden = 0 AND uc.status = 'ok'
      ORDER BY mu.message_id, mu.position`, [ids])) {
      const data = util.parseJson(r.data, null);
      if (!data) continue;
      const list = ufs.get(r.message_id) || [];
      list.push({
        url: r.url,
        kind: data.kind || 'link',
        title: data.title || '',
        description: data.description || '',
        siteName: data.siteName || '',
        imageUrl: r.image_hash ? `/api/unfurl-image/${r.image_hash}` : null,
        imageWidth: data.imageWidth || null,
        imageHeight: data.imageHeight || null,
        imageAlt: data.imageAlt || '',
        type: data.type || '',
      });
      ufs.set(r.message_id, list);
    }
    for (const m of live) {
      if (fwd.has(m.id)) {
        m.forwardOf = fwd.get(m.id);
        if (Array.isArray(m.blocks)) { m.blocks = m.blocks.filter((b) => !(b && b.type === 'forward')); if (!m.blocks.length) m.blocks = null; }
      }
      if (ufs.has(m.id)) m.unfurls = ufs.get(m.id);
    }
  });

  // ---------------------------------------------------------------- link previews
  const cacheDir = () => path.join(config.DATA_DIR, 'cache', 'unfurl');
  const ownHosts = () => {
    const hosts = [];
    try { if (config.PUBLIC_HOST) hosts.push(new URL(`http://${config.PUBLIC_HOST}`).hostname.toLowerCase()); } catch { /* ignore */ }
    return hosts;
  };
  unfurl.policy.blockedHosts = ownHosts;

  const inflightUrl = new Map();
  let active = 0;
  const waiters = [];
  const acquire = () => (active < 8 ? (active++, Promise.resolve()) : new Promise((r) => waiters.push(r)));
  const release = () => { const w = waiters.shift(); if (w) w(); else active--; };

  function storeImage(img) {
    fs.mkdirSync(cacheDir(), { recursive: true });
    const file = path.join(cacheDir(), img.hash);
    if (!fs.existsSync(file)) fs.writeFileSync(file, img.body);
    return img.hash;
  }

  async function previewFor(url) {
    const cached = await db.get('SELECT * FROM unfurl_cache WHERE url = ?', [url]);
    if (cached && Date.now() - cached.fetched_at < (cached.status === 'ok' ? UNFURL_TTL_OK : UNFURL_TTL_FAIL)) return cached;
    if (inflightUrl.has(url)) return inflightUrl.get(url);
    const p = (async () => {
      await acquire();
      let status = 'none'; let data = null; let imageHash = null;
      try {
        const r = await unfurl.preview(url);
        if (r) {
          status = 'ok';
          if (r.image) { try { imageHash = storeImage(r.image); } catch (e) { console.error('[unfurl] image', e.message); } }
          data = {
            kind: r.kind, title: r.title, description: r.description, siteName: r.siteName, type: r.type || '', imageAlt: r.imageAlt || '',
            imageWidth: r.image ? r.image.width : null, imageHeight: r.image ? r.image.height : null, imageMime: r.image ? r.image.mime : null,
          };
        }
      } catch (e) {
        status = e && e.code && /^(blocked_|bad_)/.test(e.code) ? 'none' : 'error';
      } finally { release(); }
      if (!db.isOpen) return null;
      const json = data ? JSON.stringify(data) : null; // (JSON escapes any NUL from the remote page as \u0000 text)
      const { rows } = await db.run(`INSERT INTO unfurl_cache (url, status, data, image_hash, fetched_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (url) DO UPDATE SET status = excluded.status, data = excluded.data, image_hash = excluded.image_hash, fetched_at = excluded.fetched_at
        RETURNING *`, [url, status, json, imageHash, Date.now()]);
      return rows[0] || null;
    })();
    inflightUrl.set(url, p);
    try { return await p; } finally { inflightUrl.delete(url); }
  }

  const inflightMsg = new Set();
  async function processUnfurls(messageId) {
    if (inflightMsg.has(messageId)) return;
    inflightMsg.add(messageId);
    try {
      const rows = await db.all("SELECT url FROM message_unfurls WHERE message_id = ? AND status = 'pending' ORDER BY position", [messageId]);
      let changed = false;
      for (const r of rows) {
        const c = await previewFor(r.url);
        if (!db.isOpen) return;
        const st = c && c.status === 'ok' ? 'ready' : 'none';
        await db.run("UPDATE message_unfurls SET status = ? WHERE message_id = ? AND url = ? AND status = 'pending'", [st, messageId, r.url]);
        if (st === 'ready') changed = true;
      }
      if (changed) {
        const row = await messages.getMessage(messageId);
        if (row && !row.deleted) rt.toChannel(row.channel_id, 'message:updated', await messages.msgView(row));
      }
    } finally { inflightMsg.delete(messageId); }
  }
  jobs.define('messages.unfurl', ({ messageId }) => processUnfurls(messageId), { maxAttempts: 2 });

  async function syncUnfurls(message) {
    if (!message || message.deleted || message.system) return;
    const urls = unfurl.extractUrls(message.text, { max: MAX_UNFURLS });
    const existing = (await db.all('SELECT url FROM message_unfurls WHERE message_id = ?', [message.id])).map((r) => r.url);
    const gone = existing.filter((u) => !urls.includes(u));
    const fresh = urls.filter((u) => !existing.includes(u));
    if (!gone.length && !fresh.length) return;
    await db.tx(async () => {
      for (const u of gone) await db.run('DELETE FROM message_unfurls WHERE message_id = ? AND url = ?', [message.id, u]);
      for (const [i, u] of urls.entries()) {
        if (fresh.includes(u)) await db.run('INSERT INTO message_unfurls (message_id, url, position, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', [message.id, u, i, Date.now()]);
        else await db.run('UPDATE message_unfurls SET position = ? WHERE message_id = ? AND url = ?', [i, message.id, u]);
      }
    });
    if (gone.length && !fresh.length) {
      const row = await messages.getMessage(message.id);
      if (row) rt.toChannel(row.channel_id, 'message:updated', await messages.msgView(row));
    }
    if (fresh.length) {
      await jobs.schedule('messages.unfurl', Date.now() + 15000, { messageId: message.id }, { dedupeKey: `unfurl:${message.id}` }); // safety net
      // network fetches never hold up the sender (nor the write lock of a transaction that created the message)
      afterTx(() => processUnfurls(message.id), 'unfurl');
    }
  }
  bus.on('message.created', ({ message }) => syncUnfurls(message));
  bus.on('message.updated', ({ message }) => syncUnfurls(message));
  bus.on('message.deleted', async ({ message }) => { if (message) await db.run('DELETE FROM message_unfurls WHERE message_id = ?', [message.id]); });

  // unfurl:remove {id, url} — author (or an admin who could delete the message) hides a preview for everyone.
  on('unfurl:remove', async (user, { id, url }) => {
    const row = await messages.getMessage(str(id));
    if (!row || !(await access.canSeeChannel(user, row.channel_id)) || !(await access.isMember(user, row.channel_id))) throw NO_ACCESS();
    if (row.user_id !== user.id && !access.isAdmin(user)) throw util.forbidden('Solo quien envió el mensaje puede quitar la vista previa');
    const r = await db.run('UPDATE message_unfurls SET hidden = 1 WHERE message_id = ? AND url = ?', [row.id, str(url, 3000)]);
    if (!r.changes) throw err('Esa vista previa ya no existe', 'not_found', 404);
    const view = await messages.msgView(await messages.getMessage(row.id));
    rt.toChannel(row.channel_id, 'message:updated', view);
    return { ok: true, message: view };
  }, { rateLimit: { max: 30, windowMs: 10e3 } });

  // GET /api/unfurl-image/:hash — preview images are proxied (never hot-linked) and only served to people who can
  // see a message that shows them.
  app.get('/api/unfurl-image/:hash', auth.requireAuth, async (req, res) => {
    const hash = String(req.params.hash || '');
    if (!/^[a-f0-9]{64}$/.test(hash)) return res.status(404).json({ error: 'No encontrado', code: 'not_found' });
    const f = access.visibleChannelsSql(req.user, 'm.channel_id');
    const hit = await db.get(`SELECT uc.data FROM unfurl_cache uc JOIN message_unfurls mu ON mu.url = uc.url JOIN messages m ON m.id = mu.message_id
      WHERE uc.image_hash = ? AND mu.hidden = 0 AND mu.status = 'ready' AND m.deleted = 0 AND ${f.sql} LIMIT 1`, [hash, ...f.params]);
    const file = path.join(cacheDir(), hash);
    if (!hit || !fs.existsSync(file)) return res.status(404).json({ error: 'No encontrado', code: 'not_found' });
    const data = util.parseJson(hit.data, {});
    const mime = /^image\/(png|jpeg|gif|webp)$/.test(data.imageMime || '') ? data.imageMime : 'application/octet-stream';
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Content-Disposition', 'inline');
    fs.createReadStream(file).pipe(res);
  });

  // ---------------------------------------------------------------- housekeeping
  // In-memory timer (not a DB job): nothing to persist, and it must not outlive the server.
  const cleanup = async () => {
    if (!db.isOpen) return;
    try {
      await db.run('DELETE FROM message_client_ids WHERE created_at < ?', [Date.now() - 24 * 3600e3]);
      await db.run("DELETE FROM unfurl_cache WHERE fetched_at < ? AND url NOT IN (SELECT url FROM message_unfurls WHERE status = 'ready')", [Date.now() - 7 * 24 * 3600e3]);
    } catch (e) { console.error('[messages] cleanup', e.message); }
  };
  const cleanupTimer = setInterval(() => { void cleanup(); }, 6 * 3600e3);
  cleanupTimer.unref?.();

  // "Mencionaste a @X, pero no está en #canal" + [Invitarlo] [Enviarle un mensaje directo] [No hacer nada]
  mentionNotice.register(ctx); // await-ok: synchronous (only subscribes bus listeners)

  // Services for other features (threads composer, workflows, AI…) — all async
  ctx.messagesFeature = { canReach, listDrafts, readPrefs, processUnfurls, PREF_DEFAULTS };
}

module.exports = { register };
