// Exportar datos: ZIP in the Slack export format (users.json, channels.json, groups.json, dms.json, mpims.json,
// usergroups.json, workspace.json + one folder per conversation with a JSON file per day). Admins export public
// channels; the owner can also export everything (private channels and DMs). Built by a background job, stored
// under DATA_DIR/exports, downloadable for 7 days.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Zip, ZipDeflate, strToU8 } = require('fflate');

const KEEP_DAYS = 7;

async function register(ctx, kit) {
  const { app, db, config, auth, access, rt, jobs, audit, util } = ctx;
  const { h, bad, forbid, notFound, dayKey, workspaceTz } = kit;
  const dir = () => path.join(config.DATA_DIR, 'exports');
  const fileOf = (disk) => path.join(dir(), path.basename(String(disk)));
  const getExport = (id) => db.get('SELECT * FROM data_exports WHERE id = ?', [String(id)]);

  const view = async (r) => {
    const by = r.requested_by ? await access.getUser(r.requested_by) : null;
    return {
      id: r.id, scope: r.scope, from: r.range_from, to: r.range_to, status: r.status, progress: r.progress, size: r.size || null,
      error: r.error || null, createdAt: r.created_at, finishedAt: r.finished_at, expiresAt: r.expires_at, downloads: r.download_count,
      requestedBy: r.requested_by, requestedByName: by ? by.name : '',
    };
  };
  // Owners see every export; admins only public ones.
  const visibleTo = (u, r) => access.isOwner(u) || (access.isAdmin(u) && r.scope === 'public');
  const notifyAdmins = async (r) => {
    if (!r) return;
    const v = await view(r);
    for (const u of await db.all("SELECT id, role FROM users WHERE role IN ('owner', 'admin') AND deactivated = 0")) {
      if (visibleTo(u, r)) rt.toUser(u.id, 'admin:export', v);
    }
  };

  app.get('/api/admin/exports', auth.requireAdmin, h(async (req) => {
    const out = [];
    for (const r of await db.all('SELECT * FROM data_exports ORDER BY created_at DESC LIMIT 50')) if (visibleTo(req.user, r)) out.push(await view(r));
    return { exports: out, canExportAll: access.isOwner(req.user) };
  }));

  // POST /api/admin/exports {scope: 'public'|'all', range: 'all'|'1d'|'7d'|'30d'|'custom', from?, to?}
  app.post('/api/admin/exports', auth.requireAdmin, h(async (req) => {
    const b = req.body || {};
    const scope = b.scope === 'all' ? 'all' : 'public';
    if (scope === 'all' && !access.isOwner(req.user)) throw forbid('Solo el propietario puede exportar canales privados y mensajes directos');
    const now = Date.now();
    let from = null; let to = null;
    const ranges = { '1d': 1, '7d': 7, '30d': 30 };
    if (ranges[b.range]) from = now - ranges[b.range] * 864e5;
    else if (b.range === 'custom') {
      from = Number(b.from); to = Number(b.to);
      if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) throw bad('Elige un rango de fechas válido', 'bad_range');
      from = Math.floor(from); to = Math.floor(to); // BIGINT columns
    } else if (b.range && b.range !== 'all') throw bad('Rango inválido', 'bad_range');
    const id = util.newId('exp');
    await db.tx(async () => {
      // one export at a time: checked inside the (serialised) transaction
      if (await db.get("SELECT 1 AS x FROM data_exports WHERE status IN ('queued', 'running')")) throw bad('Ya hay una exportación en curso. Espera a que termine.', 'export_in_progress');
      await db.run('INSERT INTO data_exports (id, requested_by, scope, range_from, range_to, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, req.user.id, scope, from, to, 'queued', now]);
    });
    await jobs.schedule('admin.export', now, { id }, { dedupeKey: `admin.export:${id}` });
    await audit(req.user.id, 'export.requested', { exportId: id, scope, from, to });
    const r = await getExport(id);
    await notifyAdmins(r);
    return { ok: true, export: await view(r) };
  }));

  app.get('/api/admin/exports/:id/download', auth.requireAdmin, async (req, res) => {
    const r = await getExport(req.params.id);
    if (!r || !visibleTo(req.user, r)) return res.status(404).json({ error: 'Esa exportación no existe', code: 'not_found' });
    if (r.status !== 'ready' || !r.disk) return res.status(409).json({ error: 'La exportación todavía no está lista', code: 'not_ready' });
    const file = fileOf(r.disk);
    let stat;
    try { stat = fs.statSync(file); } catch { return res.status(410).json({ error: 'La exportación ya no está disponible', code: 'expired' }); }
    await db.run('UPDATE data_exports SET download_count = download_count + 1 WHERE id = ?', [r.id]);
    await audit(req.user.id, 'export.downloaded', { exportId: r.id, scope: r.scope });
    const ws = (await db.getSetting('workspace', null)) || {};
    const tz = await workspaceTz();
    const d = (t) => dayKey(t || Date.now(), tz);
    const name = `${ws.name || 'Bizmerk'} exportacion ${r.range_from ? d(r.range_from) : 'inicio'} - ${d(r.range_to || r.finished_at)}.zip`;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.setHeader('Cache-Control', 'no-store');
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
    return undefined;
  });

  app.delete('/api/admin/exports/:id', auth.requireAdmin, h(async (req) => {
    const r = await getExport(req.params.id);
    if (!r || !visibleTo(req.user, r)) throw notFound('Esa exportación no existe');
    if (r.status === 'running') throw bad('Espera a que la exportación termine', 'running');
    if (r.disk) { try { fs.unlinkSync(fileOf(r.disk)); } catch { /* gone */ } }
    await db.run('DELETE FROM data_exports WHERE id = ?', [r.id]);
    await jobs.cancel(`admin.export:${r.id}`);
    await audit(req.user.id, 'export.deleted', { exportId: r.id });
    return { ok: true };
  }));

  // ---------- builder ----------
  const ts = (ms) => (ms / 1000).toFixed(6);
  const slackUser = (u) => ({
    id: u.id, name: (u.email || '').split('@')[0] || u.id, real_name: u.name, deleted: !!u.deactivated, is_bot: !!u.is_bot,
    is_admin: u.role === 'admin' || u.role === 'owner', is_owner: u.role === 'owner', is_restricted: u.role === 'guest', tz: u.tz || '',
    profile: { real_name: u.name, display_name: u.display_name || '', title: u.title || '', phone: u.phone || '', email: u.is_bot ? undefined : u.email, pronouns: u.pronouns || '' },
  });
  // Only the columns the export writes (never seq / the tsvector).
  const MSG_COLS = 'id, user_id, text, subtype, system, parent_id, also_in_channel, blocks, files, edited_at, pinned_at, reply_count, last_reply_at, reply_users, created_at';

  async function build(exp) {
    fs.mkdirSync(dir(), { recursive: true });
    const disk = `${exp.id}-${crypto.randomBytes(8).toString('hex')}.zip`;
    const tmp = `${fileOf(disk)}.part`;
    const out = fs.createWriteStream(tmp);
    let zipErr = null;
    const finished = new Promise((resolve, reject) => { out.on('finish', resolve); out.on('error', reject); });
    const zip = new Zip((err, chunk, final) => {
      if (err) { zipErr = err; out.destroy(err); return; }
      out.write(chunk);
      if (final) out.end();
    });
    const add = (name, value) => {
      const f = new ZipDeflate(name, { level: 6 });
      zip.add(f);
      f.push(strToU8(typeof value === 'string' ? value : JSON.stringify(value, null, 2)), true);
    };
    const tick = () => new Promise((r) => setImmediate(r));
    const tz = await workspaceTz();

    const types = exp.scope === 'all' ? ['public', 'private', 'dm', 'group'] : ['public'];
    const convs = await db.all('SELECT * FROM channels WHERE type IN (SELECT value FROM bz_each(?)) ORDER BY created_at, id', [JSON.stringify(types)]);
    // members of every exported conversation in one query
    const memberMap = new Map(convs.map((c) => [c.id, []]));
    for (const r of await db.all('SELECT channel_id, user_id FROM channel_members WHERE channel_id IN (SELECT value FROM bz_each(?)) ORDER BY joined_at, user_id', [JSON.stringify(convs.map((c) => c.id))])) {
      memberMap.get(r.channel_id)?.push(r.user_id);
    }
    const members = (cid) => memberMap.get(cid) || [];
    const users = await db.all(`SELECT ${access.USER_COLS} FROM users ORDER BY created_at, id`);
    const ws = (await db.getSetting('workspace', null)) || {};
    add('workspace.json', { name: ws.name || 'Bizmerk', created: ws.createdAt ? ts(ws.createdAt) : null, exported_at: ts(Date.now()), scope: exp.scope, timezone: tz,
      range: { from: exp.range_from ? ts(exp.range_from) : null, to: exp.range_to ? ts(exp.range_to) : null } });
    add('users.json', users.map(slackUser));
    const folderOf = new Map();
    const used = new Set();
    for (const c of convs) {
      let name = c.type === 'public' || c.type === 'private' ? c.name : c.id;
      name = String(name || c.id).replace(/[\\/:*?"<>|]+/g, '_') || c.id;
      while (used.has(name)) name = `${name}-${c.id.slice(-4)}`;
      used.add(name);
      folderOf.set(c.id, name);
    }
    const chanJson = (c) => ({
      id: c.id, name: folderOf.get(c.id), created: Math.floor(c.created_at / 1000), creator: c.created_by, is_archived: !!c.archived, is_general: c.name === 'general',
      members: members(c.id), topic: { value: c.topic || '' }, purpose: { value: c.description || '' },
    });
    add('channels.json', convs.filter((c) => c.type === 'public').map(chanJson));
    if (exp.scope === 'all') {
      add('groups.json', convs.filter((c) => c.type === 'private').map(chanJson));
      add('dms.json', convs.filter((c) => c.type === 'dm').map((c) => ({ id: c.id, created: Math.floor(c.created_at / 1000), members: members(c.id) })));
      add('mpims.json', convs.filter((c) => c.type === 'group').map((c) => ({ id: c.id, name: folderOf.get(c.id), created: Math.floor(c.created_at / 1000), creator: c.created_by, members: members(c.id) })));
    }
    const groups = await db.all('SELECT * FROM user_groups ORDER BY handle');
    const groupUsers = new Map(groups.map((g) => [g.id, []]));
    for (const r of await db.all('SELECT group_id, user_id FROM user_group_members ORDER BY added_at, user_id')) groupUsers.get(r.group_id)?.push(r.user_id);
    add('usergroups.json', groups.map((g) => ({
      id: g.id, handle: g.handle, name: g.name, description: g.description, date_create: Math.floor(g.created_at / 1000), date_delete: g.disabled_at ? Math.floor(g.disabled_at / 1000) : 0,
      users: groupUsers.get(g.id) || [],
    })));
    add('integration_logs.json', []);

    let done = 0;
    let messagesOut = 0;
    const from = exp.range_from || 0;
    const to = exp.range_to || Date.now();
    for (const c of convs) {
      // insertion order (seq) breaks ties between messages of the same millisecond, like rowid did
      const rows = await db.all(`SELECT ${MSG_COLS} FROM messages WHERE channel_id = ? AND created_at >= ? AND created_at <= ? AND deleted = 0 ORDER BY created_at, seq`, [c.id, from, to]);
      if (rows.length) {
        const reacts = new Map();
        for (const r of await db.all('SELECT r.message_id, r.user_id, r.emoji FROM reactions r JOIN messages m ON m.id = r.message_id WHERE m.channel_id = ? AND m.created_at >= ? AND m.created_at <= ? ORDER BY r.created_at, r.ctid', [c.id, from, to])) {
          const m = reacts.get(r.message_id) || new Map();
          (m.get(r.emoji) || m.set(r.emoji, []).get(r.emoji)).push(r.user_id);
          reacts.set(r.message_id, m);
        }
        const parents = new Map(rows.filter((m) => !m.parent_id).map((m) => [m.id, m]));
        // thread parents outside the range (replies inside it still point at them)
        const missing = [...new Set(rows.filter((m) => m.parent_id && !parents.has(m.parent_id)).map((m) => m.parent_id))];
        if (missing.length) {
          for (const p of await db.all('SELECT id, created_at FROM messages WHERE id IN (SELECT value FROM bz_each(?))', [JSON.stringify(missing)])) parents.set(p.id, p);
        }
        const days = new Map();
        for (const m of rows) {
          const parent = m.parent_id ? parents.get(m.parent_id) : null;
          const r = reacts.get(m.id);
          const files = util.parseJson(m.files, []) || [];
          const msg = {
            type: 'message', ...(m.subtype ? { subtype: m.subtype } : m.system ? { subtype: 'bizmerk_system' } : {}),
            user: m.user_id, text: m.text, ts: ts(m.created_at), client_msg_id: m.id,
            ...(parent ? { thread_ts: ts(parent.created_at) } : {}),
            ...(!m.parent_id && m.reply_count ? { thread_ts: ts(m.created_at), reply_count: m.reply_count, reply_users: util.parseJson(m.reply_users, []), latest_reply: m.last_reply_at ? ts(m.last_reply_at) : undefined } : {}),
            ...(m.also_in_channel ? { subtype: 'thread_broadcast' } : {}),
            ...(m.edited_at ? { edited: { ts: ts(m.edited_at) } } : {}),
            ...(m.pinned_at ? { pinned_to: [c.id] } : {}),
            ...(r ? { reactions: [...r].map(([name, us]) => ({ name, users: us, count: us.length })) } : {}),
            ...(files.length ? { files: files.map((f) => ({ id: f.id, name: f.name, title: f.name, mimetype: f.mime, size: f.size, url_private: `${config.PUBLIC_URL || ''}/files/${f.id}` })) } : {}),
            ...(util.parseJson(m.blocks, null) ? { blocks: util.parseJson(m.blocks, null) } : {}),
          };
          const k = dayKey(m.created_at, tz);
          (days.get(k) || days.set(k, []).get(k)).push(msg);
        }
        for (const [day, list] of days) add(`${folderOf.get(c.id)}/${day}.json`, list);
        messagesOut += rows.length;
      }
      done++;
      const progress = Math.floor((done / convs.length) * 100);
      if (progress !== exp.progress && (done % 5 === 0 || done === convs.length)) {
        await db.run('UPDATE data_exports SET progress = ? WHERE id = ?', [progress, exp.id]);
        exp.progress = progress;
        await notifyAdmins(await getExport(exp.id));
      }
      await tick();
      if (!(await db.get('SELECT 1 AS x FROM data_exports WHERE id = ?', [exp.id]))) { zip.terminate(); out.destroy(); try { fs.unlinkSync(tmp); } catch { /* */ } return null; }
    }
    zip.end();
    await finished;
    if (zipErr) throw zipErr;
    fs.renameSync(tmp, fileOf(disk));
    return { disk, size: fs.statSync(fileOf(disk)).size, messages: messagesOut, conversations: convs.length };
  }

  jobs.define('admin.export', async ({ id }) => {
    const exp = await getExport(id);
    if (!exp || exp.status === 'ready' || exp.status === 'expired') return;
    await db.run("UPDATE data_exports SET status = 'running', progress = 0 WHERE id = ?", [id]);
    await notifyAdmins(await getExport(id));
    try {
      const r = await build({ ...exp, progress: 0 });
      if (!r) return; // deleted while running
      const now = Date.now();
      await db.run("UPDATE data_exports SET status = 'ready', progress = 100, disk = ?, size = ?, finished_at = ?, expires_at = ? WHERE id = ?",
        [r.disk, r.size, now, now + KEEP_DAYS * 864e5, id]);
      await jobs.schedule('admin.exportExpire', now + KEEP_DAYS * 864e5, { id }, { dedupeKey: `admin.exportExpire:${id}` });
      await audit(exp.requested_by, 'export.completed', { exportId: id, scope: exp.scope, size: r.size, messages: r.messages });
    } catch (e) {
      console.error('[admin export]', e);
      await db.run("UPDATE data_exports SET status = 'failed', error = ?, finished_at = ? WHERE id = ?", ['No se pudo generar la exportación', Date.now(), id]);
    }
    await notifyAdmins(await getExport(id));
  }, { maxAttempts: 1 });

  jobs.define('admin.exportExpire', async ({ id }) => {
    const r = await getExport(id);
    if (!r) return;
    if (r.disk) { try { fs.unlinkSync(fileOf(r.disk)); } catch { /* gone */ } }
    await db.run("UPDATE data_exports SET status = 'expired', disk = NULL WHERE id = ?", [id]);
  });

  // An export interrupted by a restart starts again (its job is re-queued by the scheduler); partial files are removed.
  await db.run("UPDATE data_exports SET status = 'queued', progress = 0 WHERE status = 'running'");
  try { for (const f of fs.readdirSync(dir())) if (f.endsWith('.part')) fs.unlinkSync(path.join(dir(), f)); } catch { /* no dir yet */ }

  kit.buildExport = build;
}

module.exports = { register };
