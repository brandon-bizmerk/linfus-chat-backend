// Credentials follow their owner's access (Slack behaviour): an incoming webhook stops working when the person who
// created it leaves its conversation, becomes a guest or is deactivated; personal tokens stop when their owner becomes a
// guest or is deactivated. deliver()/resolveToken() also check this on every use; these listeners revoke proactively so
// the credentials show as revoked and never come back if the person regains access.
const db = require('../../db');
const audit = require('../../core/audit');

async function revokeWebhooks(where, params, reason, actorId = null) {
  const now = Date.now();
  // one conditional UPDATE: only rows still active are revoked (and audited) exactly once
  const r = await db.run(`UPDATE int_webhooks SET revoked_at = ? WHERE app_id IS NULL AND revoked_at IS NULL AND ${where}
    RETURNING id, channel_id, created_by`, [now, ...params]);
  const rows = r.rows || [];
  for (const w of rows) await audit(actorId, 'webhook.revoke', { webhookId: w.id, channelId: w.channel_id, userId: w.created_by, reason });
  return rows.length;
}

async function revokeUserTokens(userId, reason, actorId = null) {
  const now = Date.now();
  const r = await db.run("UPDATE int_tokens SET revoked_at = ? WHERE kind = 'user' AND user_id = ? AND revoked_at IS NULL RETURNING id", [now, userId]);
  const rows = r.rows || [];
  for (const t of rows) await audit(actorId, 'token.revoke', { tokenId: t.id, userId, reason });
  return rows.length;
}

function register(ctx) {
  const { bus } = ctx;
  bus.on('member.left', async ({ channel, userId, actorId }) => {
    if (channel && userId) await revokeWebhooks('created_by = ? AND channel_id = ?', [userId, channel.id], 'creator_lost_access', actorId);
  });
  bus.on('user.updated', async ({ user, changes, actorId }) => {
    if (!user || !changes) return;
    const c = Array.isArray(changes) ? {} : changes;
    const reason = c.deactivated ? 'deactivated' : c.role === 'guest' ? 'role_change' : null;
    if (!reason) return;
    await revokeWebhooks('created_by = ?', [user.id], reason === 'deactivated' ? 'deactivated' : 'creator_lost_access', actorId);
    await revokeUserTokens(user.id, reason, actorId);
  });
}

module.exports = { register, revokeWebhooks, revokeUserTokens };
