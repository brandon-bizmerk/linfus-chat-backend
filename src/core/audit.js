// Append-only audit log for security-relevant actions. audit(...) and audit.list(...) are async (await them).
const db = require('../db');
const { newId } = require('./util');

async function audit(actorId, action, meta = {}) {
  try {
    await db.run('INSERT INTO audit_log (id, actor_id, action, meta, created_at) VALUES (?, ?, ?, ?, ?)',
      [newId('aud'), actorId || null, String(action), JSON.stringify(meta || {}), Date.now()]);
  } catch (e) { console.error('[audit]', e.message); }
}
audit.audit = audit;
audit.list = async ({ limit = 100, before } = {}) => {
  const b = before === undefined || before === null || before === '' || !Number.isFinite(Number(before)) ? null : Number(before);
  const rows = await db.all(
    'SELECT * FROM audit_log WHERE (?::bigint IS NULL OR created_at < ?::bigint) ORDER BY created_at DESC, id DESC LIMIT ?',
    [b, b, Math.min(Number(limit) || 100, 500)],
  );
  return rows.map((r) => ({ id: r.id, actorId: r.actor_id, action: r.action, meta: JSON.parse(r.meta || '{}'), at: r.created_at }));
};

module.exports = audit;
