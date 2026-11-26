// Plumbing shared by canvases and lists: Socket.IO rooms with access re-checks, sharing to people/conversations with
// a card message, and bot notifications (mentions in comments, due-date reminders). Everything that reads the
// database is async (await it).
const { uniq } = require('../../core/util');

function makeShared(ctx) {
  const { db, access, rt, conversations, messages, bots, util } = ctx;
  const { AppError } = util;

  // ---------- rooms ----------
  // A room per open document. Every time access may have changed (membership, share removed, permission, role,
  // archive, deletion) the sockets in the room are re-checked: those who lost access are removed and told.
  function makeRooms({ prefix, perm, table, event }) {
    const room = (id) => `${prefix}:${id}`;
    const sockets = (id) => {
      const io = rt.io;
      const set = io && io.sockets.adapter.rooms.get(room(id));
      return set ? [...set].map((sid) => io.sockets.sockets.get(sid)).filter(Boolean) : [];
    };
    const levelKey = (r) => (r ? `${r.level}${r.manage ? '+' : ''}` : '');
    function join(socket, id, r) {
      socket.join(room(id));
      (socket.data.docLevels = socket.data.docLevels || {})[room(id)] = levelKey(r);
    }
    function leave(socket, id) {
      socket.leave(room(id));
      if (socket.data.docLevels) delete socket.data.docLevels[room(id)];
    }
    const onLeave = [];
    async function recheck(id) {
      const row = await db.get(`SELECT * FROM ${table} WHERE id = ?`, [id]);
      for (const s of sockets(id)) {
        const u = await access.getUser(s.data.userId);
        const r = row && u ? await perm.resolve(u, row) : null;
        if (!s.rooms.has(room(id))) continue; // left while we were checking
        if (!r) {
          leave(s, id);
          for (const fn of onLeave) await fn(id, s);
          s.emit(`${event}:revoked`, { id, deleted: !row || !!row.deleted });
          continue;
        }
        const key = levelKey(r);
        const prev = s.data.docLevels && s.data.docLevels[room(id)];
        if (prev !== key) {
          (s.data.docLevels = s.data.docLevels || {})[room(id)] = key;
          s.emit(`${event}:access`, { id, canEdit: r.level === 'edit', canManage: r.manage });
        }
      }
    }
    // documents tied to or shared with a conversation
    const idsForChannel = async (channelId, shareTable, fk) => (await db.all(`SELECT id FROM ${table} WHERE channel_id = ? AND deleted = 0
      UNION SELECT ${fk} AS id FROM ${shareTable} WHERE target_type = 'channel' AND target_id = ?`, [channelId, channelId])).map((r) => r.id);
    const idsForUserSockets = (userId) => uniq(rt.socketsOf(userId).flatMap((s) => [...s.rooms])
      .filter((r) => r.startsWith(`${prefix}:`)).map((r) => r.slice(prefix.length + 1)));
    const emit = (id, ev, payload, { except } = {}) => {
      const io = rt.io;
      if (!io) return;
      let op = io.to(room(id));
      if (except) op = op.except(except);
      op.emit(ev, payload);
    };
    return { room, sockets, join, leave, recheck, idsForChannel, idsForUserSockets, emit, onLeave };
  }

  // ---------- sharing ----------
  /**
   * Validate share targets for `user`: conversations where they can post, people they can DM.
   * Returns {channels: [row], users: [row]}. Throws AppError (Spanish) on any invalid target.
   */
  async function shareTargets(user, { channelIds, userIds }) {
    if (access.isGuest(user)) throw new AppError('Los invitados no pueden compartir', { status: 403, code: 'forbidden' });
    const cids = uniq((Array.isArray(channelIds) ? channelIds : []).map(String)).slice(0, 20);
    const uids = uniq((Array.isArray(userIds) ? userIds : []).map(String)).filter((id) => id !== user.id).slice(0, 50);
    if (!cids.length && !uids.length) throw new AppError('Elige un canal o una persona', { code: 'empty' });
    const channels = [];
    for (const id of cids) {
      const ch = await access.getChannel(id);
      if (!ch || !(await access.canPost(user, ch))) throw new AppError('No puedes compartir en esa conversación', { status: 403, code: 'forbidden' });
      channels.push(ch);
    }
    if (uids.length && !(await access.canDM(user, uids))) throw new AppError('No puedes compartir con esas personas', { status: 403, code: 'forbidden' });
    const users = [];
    for (const id of uids) users.push(await access.getUser(id));
    return { channels, users };
  }

  // Post the card message (as the sharer) in a conversation.
  async function postCard(user, channelId, block, text = '') {
    return messages.createMessage({ user }, { channelId, userId: user.id, text: util.clampStr(text, 4000), blocks: [block] });
  }
  // DM (1:1) between sharer and target, then the card.
  async function dmCard(user, targetId, block, text = '') {
    const { channel } = await conversations.openDm(user, [targetId]);
    return postCard(user, channel.id, block, text);
  }

  // ---------- notifications ----------
  let bot = null;
  const theBot = async () => {
    if (bot && (await access.getUser(bot.id))) return bot;
    bot = await bots.ensure('canvases', { name: 'Canvas y listas', title: 'Avisos de canvas y listas' });
    return bot;
  };
  async function notify(userId, text, blocks = null) {
    const u = await access.getUser(userId);
    if (!u || !access.isActive(u) || u.is_bot) return null;
    const b = await theBot();
    const { channel } = await conversations.openDm(b, [userId]);
    return bots.post(b.id, channel.id, { text, blocks });
  }

  const displayName = (u) => conversations.displayName(u);
  // Name of a user / conversation as `viewer` may see it (never leaks names to guests).
  const userNameFor = async (viewer, id) => { const u = (await access.canSeeUser(viewer, id)) ? await access.getUser(id) : null; return u ? displayName(u) : 'usuario'; };
  const channelNameFor = async (viewer, id) => { const c = (await access.canSeeChannel(viewer, id)) ? await access.getChannel(id) : null; return c && c.name ? c.name : 'conversación'; };

  // Preload the names referenced by runs (mentions / channel links) as `viewer` may see them, for the synchronous
  // text/Markdown renderers in content.js. -> {userName(id), channelName(id)}
  async function namesFor(viewer, refs) {
    const users = new Map(); const chans = new Map();
    for (const id of refs.users || []) users.set(id, await userNameFor(viewer, id));
    for (const id of refs.channels || []) chans.set(id, await channelNameFor(viewer, id));
    return { userName: (id) => users.get(id) || 'usuario', channelName: (id) => chans.get(id) || 'conversación' };
  }

  return { makeRooms, shareTargets, postCard, dmCard, notify, theBot, userNameFor, channelNameFor, namesFor, displayName };
}

module.exports = { makeShared };
