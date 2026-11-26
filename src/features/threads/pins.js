// Pins: pin / unpin (100 per conversation), "X fijó un mensaje en este canal." notice, "Fijados" list, pin counts.

const MAX_PINS = 100;

module.exports = function pinsModule(ctx) {
  const { db, access, rt, bus, views, messages, conversations, util } = ctx;
  const err = (msg, code, status = 400) => new util.AppError(msg, { status, code });

  const pinCount = async (channelId) => (await db.get('SELECT COUNT(*) AS n FROM messages WHERE channel_id = ? AND pinned_at IS NOT NULL AND deleted = 0', [channelId])).n;

  async function canPinIn(user, ch) {
    if (access.isGuest(user)) return false;
    if (!(await access.isMember(user, ch)) || ch.archived) return false;
    if (ch.posting_policy === 'admins' && !access.isAdmin(user)) return false;
    return true;
  }

  // pinned: true | false | undefined (toggle)
  async function setPin(user, { id, pinned }) {
    const m = await db.get('SELECT * FROM messages WHERE id = ?', [String(id || '')]);
    const ch = m && await access.getChannel(m.channel_id);
    if (!m || !ch || !(await access.canSeeChannel(user, ch))) throw err('Ese mensaje no existe', 'not_found', 404);
    if (m.deleted) throw err('Ese mensaje fue eliminado', 'deleted');
    if (m.system) throw err('Los mensajes del sistema no se pueden fijar', 'forbidden', 403);
    if (ch.archived) throw err('Canal archivado', 'archived', 403);
    if (access.isGuest(user)) throw err('Los invitados no pueden fijar mensajes', 'forbidden', 403);
    if (!(await access.isMember(user, ch))) throw err('Únete al canal para fijar mensajes', 'not_member', 403);
    if (ch.posting_policy === 'admins' && !access.isAdmin(user)) throw err('Solo los administradores pueden fijar mensajes en este canal', 'forbidden', 403);
    const next = pinned === undefined ? !m.pinned_at : !!pinned;
    if (next === !!m.pinned_at) return { message: await views.msgView(m), pinned: next, pinCount: await pinCount(ch.id) };
    if (next && (await pinCount(ch.id)) >= MAX_PINS) throw err('Esta conversación ya tiene 100 mensajes fijados. Desfija uno para fijar otro.', 'pin_limit_reached', 409);
    const view = await messages.setPinned(user, { id: m.id, pinned: next });
    if (next) {
      const where = ch.type === 'dm' || ch.type === 'group' ? 'en esta conversación' : 'en este canal';
      await messages.createMessage({ trusted: true }, {
        channelId: ch.id, userId: user.id, system: true, subtype: 'pinned_item',
        text: `${conversations.displayName(user)} fijó un mensaje ${where}.`,
        blocks: [{ type: 'pinned_item', messageId: m.id, parentId: m.parent_id || null }],
      });
    }
    const count = await pinCount(ch.id);
    rt.toChannel(ch, 'pins:changed', { channelId: ch.id, messageId: m.id, pinned: next, pinCount: count, by: user.id });
    await bus.emit(next ? 'pin.added' : 'pin.removed', { channelId: ch.id, messageId: m.id, actorId: user.id });
    return { message: view, pinned: next, pinCount: count };
  }

  async function list(user, channelId) {
    const ch = await access.getChannel(String(channelId || ''));
    if (!ch || !(await access.canSeeChannel(user, ch))) throw err('No tienes acceso a esta conversación', 'not_found', 404);
    const rows = await db.all('SELECT * FROM messages WHERE channel_id = ? AND pinned_at IS NOT NULL AND deleted = 0 ORDER BY pinned_at DESC, seq DESC LIMIT ?', [ch.id, MAX_PINS]);
    const parents = [...new Set(rows.filter((r) => r.parent_id).map((r) => r.parent_id))];
    const roots = {};
    if (parents.length) {
      for (const p of await db.all('SELECT id, text, deleted FROM messages WHERE id IN (SELECT value FROM bz_each(?))', [JSON.stringify(parents)])) {
        roots[p.id] = p.deleted ? null : String(p.text || '').slice(0, 200);
      }
    }
    const byRow = new Map(rows.map((r) => [r.id, r]));
    const pins = (await views.messageViews(rows)).map((m) => ({ ...m, pinnedAt: byRow.get(m.id).pinned_at, rootPreview: m.parentId ? roots[m.parentId] ?? null : undefined }));
    return { channelId: ch.id, pins, pinCount: pins.length, canPin: await canPinIn(user, ch) };
  }

  // Per-user channel view: pinCount (one grouped query per batch).
  views.extendChannel(async (user, chViews) => {
    if (!chViews.length) return;
    const counts = new Map((await db.all(`SELECT channel_id, COUNT(*) AS n FROM messages WHERE pinned_at IS NOT NULL AND deleted = 0
      AND channel_id IN (SELECT value FROM bz_each(?)) GROUP BY channel_id`, [JSON.stringify(chViews.map((c) => c.id))])).map((r) => [r.channel_id, r.n]));
    for (const c of chViews) c.pinCount = counts.get(c.id) || 0;
  });

  // A pinned message deleted by its author disappears from the pins (core clears pinned_at): refresh the count.
  bus.on('message.deleted', async ({ message, channel }) => {
    if (!channel || !message) return;
    rt.toChannel(channel, 'pins:changed', { channelId: channel.id, messageId: message.id, pinned: false, pinCount: await pinCount(channel.id), deleted: true });
  });

  return { setPin, list, pinCount, canPinIn, MAX_PINS };
};
