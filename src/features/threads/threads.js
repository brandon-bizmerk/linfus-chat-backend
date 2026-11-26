// Threads: follow / unfollow (manual + Slack auto-follow rules), per-follower read state, unread summary,
// the "Hilos" view listing and realtime fan-out to followers. Unread counters are computed from messages, so they
// never drift when replies are edited or deleted.

const ROOM_SUMMARY_DELAY = 500;

module.exports = function threadsModule(ctx) {
  const { db, access, rt, bus, views, messages, mentions, util } = ctx;
  const err = (msg, code, status = 400) => new util.AppError(msg, { status, code });

  // ---------- helpers ----------
  const getMsg = async (id) => (id ? db.get('SELECT * FROM messages WHERE id = ?', [String(id)]) : null);
  const rootOf = async (m) => (m && m.parent_id ? getMsg(m.parent_id) : m);
  const isThreadable = (m) => !!m && !m.parent_id && !m.system;
  const humanIds = async (ids) => {
    if (!ids.length) return [];
    return (await db.all('SELECT id FROM users WHERE is_bot = 0 AND deactivated = 0 AND id IN (SELECT value FROM bz_each(?))', [JSON.stringify(ids)])).map((r) => r.id);
  };

  function subscription(userId, rootId) {
    return db.get('SELECT * FROM thread_subscriptions WHERE user_id = ? AND root_id = ?', [userId, rootId]);
  }

  /**
   * Follow a thread. reason: author | replied | mentioned | dm | manual.
   * 'author' and 'dm' respect an explicit earlier unfollow; the others re-follow (Slack behavior).
   * lastReadAt: read position for a NEW row (existing rows keep theirs unless markReadAt is given).
   * Resolves to true when the user is now following and was not before.
   */
  async function follow(userId, root, reason, { lastReadAt = null, markReadAt = null } = {}) {
    return db.tx(async () => { // read-then-write: one transaction
      const now = Date.now();
      const s = await subscription(userId, root.id);
      if (s) {
        if (s.following) {
          if (markReadAt !== null && markReadAt > s.last_read_at) await db.run('UPDATE thread_subscriptions SET last_read_at = ?, updated_at = ? WHERE user_id = ? AND root_id = ?', [markReadAt, now, userId, root.id]);
          return false;
        }
        if ((reason === 'author' || reason === 'dm') && s.unfollowed_at) return false;
        const lr = Math.max(s.last_read_at, markReadAt !== null ? markReadAt : 0);
        await db.run('UPDATE thread_subscriptions SET following = 1, reason = ?, unfollowed_at = NULL, last_read_at = ?, updated_at = ? WHERE user_id = ? AND root_id = ?',
          [reason, lr, now, userId, root.id]);
        return true;
      }
      const lr = markReadAt !== null ? markReadAt : (lastReadAt !== null ? lastReadAt : now);
      await db.run(`INSERT INTO thread_subscriptions (user_id, root_id, channel_id, following, reason, last_read_at, created_at, updated_at)
        VALUES (?, ?, ?, 1, ?, ?, ?, ?)`, [userId, root.id, root.channel_id, reason, lr, now, now]);
      return true;
    });
  }

  // Unread replies / direct mentions per followed thread the user can still see. rootIds narrows the query.
  function unreadRows(user, rootIds = null) {
    const f = access.visibleChannelsSql(user, 's.channel_id');
    const extra = rootIds ? ' AND s.root_id IN (SELECT value FROM bz_each(?))' : '';
    const params = [...f.params, ...(rootIds ? [JSON.stringify(rootIds)] : [])];
    return db.all(`SELECT s.root_id, s.channel_id, s.last_read_at, c.type AS channel_type, m.last_reply_at,
        (SELECT COUNT(*) FROM messages r WHERE r.parent_id = s.root_id AND r.deleted = 0 AND r.created_at > s.last_read_at
           AND (r.user_id IS NULL OR r.user_id <> s.user_id)) AS unread,
        (SELECT COUNT(DISTINCT r.id) FROM messages r JOIN message_mentions mm ON mm.message_id = r.id
           WHERE r.parent_id = s.root_id AND r.deleted = 0 AND r.created_at > s.last_read_at AND mm.user_id = s.user_id
           AND (r.user_id IS NULL OR r.user_id <> s.user_id)) AS mentions
      FROM thread_subscriptions s JOIN messages m ON m.id = s.root_id JOIN channels c ON c.id = s.channel_id
      WHERE s.user_id = ? AND s.following = 1 AND m.reply_count > 0 AND ${f.sql}${extra}`, [user.id, ...params]);
  }

  // Sidebar "Hilos": bold when any unread thread; badge = threads with mentions + DM/group threads with unread replies.
  async function summary(user) {
    let unreadThreads = 0; let mentionThreads = 0;
    const unread = {};
    for (const r of await unreadRows(user)) {
      if (r.unread > 0) {
        unreadThreads++;
        unread[r.root_id] = { unread: r.unread, mentions: r.mentions };
      }
      if (r.mentions > 0 || (r.unread > 0 && (r.channel_type === 'dm' || r.channel_type === 'group'))) mentionThreads++;
    }
    return { unreadThreads, mentionThreads, unread };
  }

  // Coalesced 'threads:summary' per user (max one every 500 ms).
  const pending = new Map();
  function queueSummary(userId) {
    if (pending.has(userId)) return;
    const t = setTimeout(() => {
      pending.delete(userId);
      void (async () => {
        if (!db.isOpen) return;
        const u = await access.getUser(userId);
        if (!u || !access.isActive(u)) return;
        const s = await summary(u);
        rt.toUser(userId, 'threads:summary', s);
      })().catch((e) => { if (db.isOpen) console.error('[threads] summary', e && e.message); });
    }, ROOM_SUMMARY_DELAY);
    t.unref?.();
    pending.set(userId, t);
  }

  async function threadState(user, rootId) {
    const s = await subscription(user.id, rootId);
    const r = s && s.following ? (await unreadRows(user, [rootId]))[0] : null;
    return {
      following: !!(s && s.following),
      lastReadAt: s ? s.last_read_at : 0,
      unread: r ? r.unread : 0,
      mentions: r ? r.mentions : 0,
    };
  }

  // ---------- auto-follow on replies ----------
  async function onReply({ message, channel, mentions: mi, user }) {
    const reply = message;
    const root = await getMsg(reply.parentId);
    if (!root || !channel) return;
    const followers = new Set();
    const newly = [];
    const memberIds = new Set((await db.all('SELECT user_id FROM channel_members WHERE channel_id = ?', [channel.id])).map((r) => r.user_id));
    const add = async (uid, reason, opts) => {
      if (!uid) return;
      if (await follow(uid, root, reason, opts)) newly.push(uid);
    };
    await db.tx(async () => {
      // 2. the replier (people only) — their own reply is read
      if (user && !user.is_bot && reply.userId === user.id && memberIds.has(user.id)) await add(user.id, 'replied', { markReadAt: reply.at });
      // 1. the root author (respects an explicit unfollow)
      if (root.user_id && !root.system && memberIds.has(root.user_id) && (await humanIds([root.user_id])).length) await add(root.user_id, 'author', { lastReadAt: root.created_at });
      // 4. 1:1 DMs: both participants follow every thread
      if (channel.type === 'dm') for (const uid of await humanIds([...memberIds])) await add(uid, 'dm', { lastReadAt: root.created_at });
      // 3. people mentioned in this reply (and in the root when the thread starts) who belong to the conversation
      const mentioned = new Set((mi && (mi.resolvedUsers || mi.users)) || []);
      if ((root.reply_count || 0) <= 1) {
        for (const r of await db.all("SELECT user_id FROM message_mentions WHERE message_id = ? AND user_id NOT LIKE '!%'", [root.id])) mentioned.add(r.user_id);
      }
      for (const uid of await humanIds([...mentioned].filter((id) => memberIds.has(id)))) await add(uid, 'mentioned', { lastReadAt: root.created_at });
    });
    for (const r of await db.all('SELECT user_id FROM thread_subscriptions WHERE root_id = ? AND following = 1', [root.id])) followers.add(r.user_id);
    for (const uid of newly) {
      rt.toUser(uid, 'thread:subscription', { rootId: root.id, channelId: channel.id, following: true });
      await bus.emit('thread.followed', { userId: uid, rootId: root.id, channelId: channel.id });
    }
    const followerIds = [...followers].filter((id) => id !== reply.userId);
    // One query for every follower, same visibility as access.canSeeChannel: members, or any
    // non-guest for a live public channel.
    const counts = followerIds.length ? await db.all(`SELECT s.user_id,
        (SELECT COUNT(*) FROM messages r WHERE r.parent_id = s.root_id AND r.deleted = 0 AND r.created_at > s.last_read_at
           AND (r.user_id IS NULL OR r.user_id <> s.user_id)) AS unread,
        (SELECT COUNT(DISTINCT r.id) FROM messages r JOIN message_mentions mm ON mm.message_id = r.id
           WHERE r.parent_id = s.root_id AND r.deleted = 0 AND r.created_at > s.last_read_at AND mm.user_id = s.user_id
           AND (r.user_id IS NULL OR r.user_id <> s.user_id)) AS mentions
      FROM thread_subscriptions s JOIN users u ON u.id = s.user_id
      WHERE s.root_id = ? AND s.following = 1 AND s.user_id IN (SELECT value FROM bz_each(?))
        AND (s.user_id IN (SELECT user_id FROM channel_members WHERE channel_id = ?) OR (?::int = 1 AND u.role <> 'guest'))`,
    [root.id, JSON.stringify(followerIds), channel.id, channel.type === 'public' && !channel.archived ? 1 : 0]) : [];
    for (const r of counts) {
      rt.toUser(r.user_id, 'thread:unread', {
        rootId: root.id, channelId: channel.id, unread: r.unread, mentions: r.mentions, lastReplyAt: reply.at,
      });
      queueSummary(r.user_id);
    }
    if (reply.userId) queueSummary(reply.userId);
    await bus.emit('thread.reply_created', {
      channelId: channel.id, rootId: root.id, replyId: reply.id, authorId: reply.userId, isBroadcast: !!reply.alsoInChannel,
      followerIds, mentionedUserIds: (mi && mi.users) || [], newlyFollowingIds: newly,
    });
  }

  // Edits that add mentions make those members follow (without making anything unread — edits don't notify).
  async function onReplyEdited({ message, channel, mentions: mi }) {
    if (!message.parentId || !channel) return;
    const root = await getMsg(message.parentId);
    if (!root) return;
    const ids = [];
    for (const id of (mi && (mi.resolvedUsers || mi.users)) || []) if (await access.isMember(id, channel)) ids.push(id);
    for (const uid of await humanIds(ids)) {
      if (await follow(uid, root, 'mentioned', { lastReadAt: Date.now() })) {
        rt.toUser(uid, 'thread:subscription', { rootId: root.id, channelId: channel.id, following: true });
        queueSummary(uid);
      }
    }
  }

  async function onDeleted({ message }) {
    const rootId = message.parentId || (message.replyCount ? message.id : null);
    if (!rootId) return;
    for (const r of await db.all('SELECT user_id FROM thread_subscriptions WHERE root_id = ? AND following = 1', [rootId])) queueSummary(r.user_id);
  }

  // Losing access (leaving / removed): stop following that conversation's threads. Rejoining + replying re-follows.
  async function onMemberLeft({ channel, userId }) {
    if (!channel || !userId) return;
    const r = await db.run('UPDATE thread_subscriptions SET following = 0, updated_at = ? WHERE channel_id = ? AND user_id = ? AND following = 1', [Date.now(), channel.id, userId]);
    if (r.changes) queueSummary(userId);
  }

  // ---------- operations used by socket handlers ----------
  async function loadRootForUser(user, id) {
    const m = await getMsg(id);
    const root = await rootOf(m);
    const ch = root && await access.getChannel(root.channel_id);
    if (!root || !ch || !(await access.canSeeChannel(user, ch))) throw err('Este hilo no está disponible. Puede que se haya eliminado o que no tengas acceso.', 'not_found', 404);
    return { root, ch };
  }

  async function setFollowing(user, parentId, following) {
    const { root, ch } = await loadRootForUser(user, parentId);
    if (!isThreadable(root)) throw err('No se puede seguir este mensaje', 'thread_not_allowed');
    if (ch.archived) throw err('Canal archivado', 'archived', 403);
    const now = Date.now();
    if (following) {
      await follow(user.id, root, 'manual', { lastReadAt: now });
    } else {
      await db.run(`INSERT INTO thread_subscriptions (user_id, root_id, channel_id, following, reason, unfollowed_at, last_read_at, created_at, updated_at)
        VALUES (?, ?, ?, 0, 'manual', ?, ?, ?, ?)
        ON CONFLICT (user_id, root_id) DO UPDATE SET following = 0, unfollowed_at = excluded.unfollowed_at,
          last_read_at = GREATEST(thread_subscriptions.last_read_at, excluded.last_read_at), updated_at = excluded.updated_at`,
      [user.id, root.id, root.channel_id, now, now, now, now]);
    }
    rt.toUser(user.id, 'thread:subscription', { rootId: root.id, channelId: ch.id, following: !!following });
    await bus.emit(following ? 'thread.followed' : 'thread.unfollowed', { userId: user.id, rootId: root.id, channelId: ch.id, reason: 'manual' });
    queueSummary(user.id);
    return { rootId: root.id, following: !!following };
  }

  async function markRead(user, parentId, ts) {
    const { root, ch } = await loadRootForUser(user, parentId);
    const when = Number.isFinite(Number(ts)) && ts !== null && ts !== undefined ? Math.floor(Math.min(Number(ts), Date.now())) : Date.now();
    const r = await db.run('UPDATE thread_subscriptions SET last_read_at = ?, updated_at = ? WHERE user_id = ? AND root_id = ? AND last_read_at < ?', [when, Date.now(), user.id, root.id, when]);
    if (r.changes) {
      rt.toUser(user.id, 'thread:read', { rootId: root.id, channelId: ch.id, lastReadAt: when });
      queueSummary(user.id);
    }
    return { rootId: root.id, lastReadAt: when };
  }

  async function markAllRead(user) {
    const now = Date.now();
    await db.run('UPDATE thread_subscriptions SET last_read_at = ?, updated_at = ? WHERE user_id = ? AND following = 1 AND last_read_at < ?', [now, now, user.id, now]);
    rt.toUser(user.id, 'threads:read-all', { at: now });
    queueSummary(user.id);
    return { at: now };
  }

  // "Hilos" view page: followed threads with replies, unread first, then latest activity. Offset pagination.
  async function list(user, { offset = 0, limit = 15 } = {}) {
    const lim = Math.min(Math.max(Number(limit) || 15, 1), 50);
    const off = Math.max(Math.floor(Number(offset) || 0), 0);
    const rows = (await unreadRows(user))
      .sort((a, b) => ((b.unread > 0) - (a.unread > 0)) || ((b.last_reply_at || 0) - (a.last_reply_at || 0)) || (a.root_id < b.root_id ? 1 : -1));
    const page = rows.slice(off, off + lim);
    const rootRows = page.length ? await db.all('SELECT * FROM messages WHERE id IN (SELECT value FROM bz_each(?))', [JSON.stringify(page.map((r) => r.root_id))]) : [];
    const roots = new Map((await views.messageViews(rootRows)).map((m) => [m.id, m]));
    const items = [];
    for (const r of page) {
      const root = roots.get(r.root_id);
      let replies;
      if (r.unread > 0) {
        replies = await db.all('SELECT * FROM messages WHERE parent_id = ? AND deleted = 0 AND created_at > ? ORDER BY created_at, seq LIMIT 10', [r.root_id, r.last_read_at]);
      } else {
        replies = (await db.all('SELECT * FROM messages WHERE parent_id = ? AND deleted = 0 ORDER BY created_at DESC, seq DESC LIMIT 2', [r.root_id])).reverse();
      }
      const rv = await views.messageViews(replies);
      items.push({
        rootId: r.root_id, channelId: r.channel_id, root, replies: rv, hiddenCount: Math.max(0, (root ? root.replyCount : 0) - rv.length),
        unread: r.unread, mentions: r.mentions, lastReadAt: r.last_read_at, lastReplyAt: r.last_reply_at, following: true,
      });
    }
    return { threads: items, hasMore: rows.length > off + lim, total: rows.length };
  }

  // Thread panel payload: parent + replies + the viewer's follow/read state.
  async function open(user, parentId) {
    const { root, ch } = await loadRootForUser(user, parentId);
    const t = await messages.thread(root.id);
    if (!t || (t.parent.deleted && !t.replies.length)) throw err('Este hilo no está disponible. Puede que se haya eliminado o que no tengas acceso.', 'not_found', 404);
    return { parent: t.parent, replies: t.replies, channelId: ch.id, ...(await threadState(user, root.id)) };
  }

  async function bootstrap(user, payload) {
    const s = await summary(user);
    const following = (await db.all('SELECT root_id FROM thread_subscriptions WHERE user_id = ? AND following = 1 ORDER BY updated_at DESC LIMIT 3000', [user.id])).map((r) => r.root_id);
    payload.threads = { following, unreadThreads: s.unreadThreads, mentionThreads: s.mentionThreads, unread: s.unread };
  }

  bus.on('message.created', async (e) => { if (e.message && e.message.parentId && !e.message.system) await onReply(e); });
  bus.on('message.updated', async (e) => { if (e.message && e.message.parentId) await onReplyEdited(e); });
  bus.on('message.deleted', async (e) => { if (e.message) await onDeleted(e); });
  bus.on('member.left', onMemberLeft);

  void mentions;
  return { follow, setFollowing, markRead, markAllRead, list, open, summary, threadState, bootstrap, queueSummary, loadRootForUser };
};
