// Retención: "conservar todo" (default) or "eliminar los mensajes de más de N días". A background job (every hour)
// permanently deletes old messages — thread parents older than the limit go with all their replies (Slack behavior) —
// their reactions, mentions, search index entries (FTS triggers) and attached files. Shortening the policy takes
// effect 24 hours after the change.
const BATCH = 500;
const EVERY = 60 * 60e3;

async function register(ctx, kit) {
  const { app, db, auth, rt, jobs, storage, audit } = ctx;
  const { h, bad, policies } = kit;

  const cutoffFor = (days, now = Date.now()) => now - days * 864e5;

  async function preview(days) {
    const cutoff = cutoffFor(days);
    const messages = (await db.get(`SELECT COUNT(*) AS n FROM messages WHERE (parent_id IS NULL AND created_at < ?)
      OR parent_id IN (SELECT id FROM messages WHERE parent_id IS NULL AND created_at < ?)`, [cutoff, cutoff])).n;
    const files = await db.get(`SELECT COUNT(*) AS n, COALESCE(SUM(f.size), 0) AS bytes FROM files f JOIN messages m ON m.id = f.message_id
      WHERE (m.parent_id IS NULL AND m.created_at < ?) OR m.parent_id IN (SELECT id FROM messages WHERE parent_id IS NULL AND created_at < ?)`, [cutoff, cutoff]);
    return { days, cutoff, messages, files: files.n, bytes: files.bytes };
  }

  app.get('/api/admin/retention/preview', auth.requireAdmin, h(async (req) => {
    const days = Number(req.query.days);
    if (!Number.isInteger(days) || days < 1 || days > 36500) throw bad('Los días de retención deben estar entre 1 y 36500');
    return preview(days);
  }));

  // Deletes one batch; returns how many messages were removed.
  async function purgeBatch(cutoff) {
    const parents = (await db.all('SELECT id FROM messages WHERE parent_id IS NULL AND created_at < ? ORDER BY created_at LIMIT ?', [cutoff, BATCH])).map((r) => r.id);
    if (!parents.length) return { messages: 0, files: 0, byChannel: new Map() };
    const list = JSON.stringify(parents);
    const { rows, files } = await db.tx(async () => {
      const rs = await db.all('SELECT id, channel_id, parent_id FROM messages WHERE id IN (SELECT value FROM bz_each(?)) OR parent_id IN (SELECT value FROM bz_each(?))', [list, list]);
      const ids = JSON.stringify(rs.map((r) => r.id));
      const fl = await db.all('SELECT id, disk FROM files WHERE message_id IN (SELECT value FROM bz_each(?))', [ids]);
      await db.run('DELETE FROM reactions WHERE message_id IN (SELECT value FROM bz_each(?))', [ids]);
      await db.run('DELETE FROM message_mentions WHERE message_id IN (SELECT value FROM bz_each(?))', [ids]);
      await db.run('DELETE FROM files WHERE message_id IN (SELECT value FROM bz_each(?))', [ids]);
      await db.run('DELETE FROM messages WHERE id IN (SELECT value FROM bz_each(?))', [ids]);
      return { rows: rs, files: fl };
    });
    files.forEach((f) => storage.remove(f.disk));
    const byChannel = new Map();
    for (const r of rows) (byChannel.get(r.channel_id) || byChannel.set(r.channel_id, []).get(r.channel_id)).push(r);
    return { messages: rows.length, files: files.length, byChannel };
  }

  async function runPurge({ now = Date.now() } = {}) {
    const p = policies.get().retention;
    if (p.mode !== 'delete' || !p.days) return { messages: 0, files: 0 };
    if (p.effectiveAt && p.effectiveAt > now) return { messages: 0, files: 0, pending: true };
    const cutoff = cutoffFor(p.days, now);
    let total = 0; let totalFiles = 0;
    for (let i = 0; i < 200; i++) { // up to 100k messages per run
      const r = await purgeBatch(cutoff);
      if (!r.messages) break;
      total += r.messages; totalFiles += r.files;
      for (const [channelId, list] of r.byChannel) {
        for (const m of list) rt.toChannel(channelId, 'message:deleted', { id: m.id, channelId, parentId: m.parent_id || null, retention: true });
      }
      await new Promise((res) => setImmediate(res));
    }
    if (total) await audit(null, 'retention.purge', { messages: total, files: totalFiles, days: p.days });
    return { messages: total, files: totalFiles };
  }
  kit.runRetention = runPurge;

  // The job only exists while a "delete after N days" policy is on; it re-arms itself every hour.
  const KEY = 'admin.retention:next';
  jobs.define('admin.retention', async () => {
    try { await runPurge(); } finally {
      if (policies.get().retention.mode === 'delete') await jobs.schedule('admin.retention', Date.now() + EVERY, {}, { dedupeKey: KEY });
    }
  });
  const arm = async () => {
    const p = policies.get().retention;
    if (p.mode !== 'delete') { await jobs.cancel(KEY); return; }
    await jobs.schedule('admin.retention', Math.max(Date.now() + 5e3, p.effectiveAt || 0), {}, { dedupeKey: KEY });
  };
  if (policies.get().retention.mode === 'delete' && !(await jobs.get(KEY))) await arm();
  ctx.bus.on('workspace.policies_changed', async ({ policies: p, before }) => {
    if (JSON.stringify(p.retention) !== JSON.stringify(before && before.retention)) await arm();
  });
}

module.exports = { register };
