// Read receipts (WhatsApp ticks) for DMs and group DMs — never channels.
// Each conversation view gets `receipts: {userId: seenAt}` for the OTHER human members who share theirs (null when the
// viewer turned receipts off); the client
// draws ✓ (sent) / ✓✓ (read by everyone) on the viewer's own messages and "Visto por" for groups. Realtime:
// 'receipt:read' {channelId, userId, at} to the members who see receipts when someone reads further.
// Privacy (Preferencias › Privacidad › "Mostrar confirmaciones de lectura", shell pref `readReceipts`): off means the
// person's reads are never shared and they receive / see nobody's.
function registerReceipts(ctx) {
  const { db, access, rt, views, bus } = ctx;
  const isDmLike = (ch) => !!ch && (ch.type === 'dm' || ch.type === 'group');
  const inList = (ids) => JSON.stringify([...ids]);
  // Missing row / key = default (on). user_prefs only stores what differs from the defaults.
  // (prefs are stored as JSON text; the key holds a JSON boolean, read here as text 'true' / 'false')
  const ENABLED_SQL = "COALESCE(up.prefs::jsonb ->> 'readReceipts', 'true') NOT IN ('false', '0')";
  const enabled = async (userId) => (ctx.prefs ? (await ctx.prefs.get(userId)).readReceipts !== false
    : !!(await db.get(`SELECT 1 AS x FROM users u LEFT JOIN user_prefs up ON up.user_id = u.id WHERE u.id = ? AND ${ENABLED_SQL}`, [userId])));

  // ---- conversation views (one query for every DM / group in the list)
  views.extendChannel(async (user, out) => {
    const dms = out.filter((c) => isDmLike(c) && c.isMember && c.members.length > 1);
    if (!dms.length) return;
    // explicit null (not a missing key): clients merge partial updates over what they had
    if (!(await enabled(user.id))) { for (const c of dms) c.receipts = null; return; }
    const byChannel = new Map(dms.map((c) => [c.id, {}]));
    for (const r of await db.all(`SELECT cm.channel_id, cm.user_id, GREATEST(cm.last_read_at, COALESCE(rr.seen_at, 0)) AS at
        FROM channel_members cm JOIN users u ON u.id = cm.user_id AND u.is_bot = 0
        LEFT JOIN read_receipts rr ON rr.channel_id = cm.channel_id AND rr.user_id = cm.user_id
        LEFT JOIN user_prefs up ON up.user_id = cm.user_id
        WHERE cm.channel_id IN (SELECT value FROM bz_each(?)) AND cm.user_id <> ? AND ${ENABLED_SQL}`, [inList(byChannel.keys()), user.id])) {
      byChannel.get(r.channel_id)[r.user_id] = r.at;
    }
    for (const c of dms) c.receipts = byChannel.get(c.id);
  });

  // ---- someone read further (markRead, or wrote in the conversation)
  async function seen(userId, ch) {
    if (!userId || !isDmLike(ch)) return;
    const row = await db.get(`SELECT cm.last_read_at, rr.seen_at FROM channel_members cm
      LEFT JOIN read_receipts rr ON rr.channel_id = cm.channel_id AND rr.user_id = cm.user_id
      WHERE cm.channel_id = ? AND cm.user_id = ?`, [ch.id, userId]);
    if (!row) return;
    const prev = row.seen_at || 0;
    const at = Math.min(row.last_read_at, Date.now()); // a client can't claim to have read the future
    if (at <= prev) return;
    await db.run(`INSERT INTO read_receipts (channel_id, user_id, seen_at) VALUES (?, ?, ?)
      ON CONFLICT (channel_id, user_id) DO UPDATE SET seen_at = GREATEST(read_receipts.seen_at, excluded.seen_at)`, [ch.id, userId, at]);
    if (!(await enabled(userId))) return;
    const to = (await db.all(`SELECT cm.user_id FROM channel_members cm JOIN users u ON u.id = cm.user_id AND u.is_bot = 0
      LEFT JOIN user_prefs up ON up.user_id = cm.user_id WHERE cm.channel_id = ? AND cm.user_id <> ? AND ${ENABLED_SQL}`, [ch.id, userId]))
      .map((r) => r.user_id);
    rt.toUsers(to, 'receipt:read', { channelId: ch.id, userId, at });
  }
  bus.on('channel.read', ({ user, channel }) => seen(user && user.id, channel));
  bus.on('message.created', async ({ message, channel, user }) => {
    if (message && !message.system && !(user && user.is_bot) && (!message.parentId || message.alsoInChannel)) await seen(message.userId, channel);
  });

  // ---- the toggle changed: everyone in the person's DMs / groups gets fresh views (markers appear / disappear)
  bus.on('prefs.changed', async ({ user, keys }) => {
    if (!user || !keys.includes('readReceipts')) return;
    const ids = (await db.all(`SELECT DISTINCT b.user_id FROM channel_members a JOIN channels c ON c.id = a.channel_id AND c.type IN ('dm', 'group')
      JOIN channel_members b ON b.channel_id = a.channel_id WHERE a.user_id = ?`, [user.id])).map((r) => r.user_id);
    await rt.sendChannels([...new Set([user.id, ...ids])]);
  });
  void access;
}

module.exports = { registerReceipts };
