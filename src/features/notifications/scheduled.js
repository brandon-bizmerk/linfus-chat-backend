// Mensajes programados: "Programar mensaje" from the send button (mañana a las 9:00, el lunes a las 9:00,
// personalizado), list in "Borradores y enviados › Programados", editar / reprogramar / enviar ahora / cancelar.
// Messages are sent through the normal pipeline as the author, with every permission re-checked at send time.
// Everything that touches the database (and the send job) is async.
const MAX_PENDING = 100;
const MAX_AHEAD = 120 * 86400e3;
const MAX_TEXT = 40000;

function createScheduled({ ctx, reminders }) {
  const { db, access, messages, util, rt, jobs, storage } = ctx;
  const { AppError } = util;
  const err = (msg, code = 'bad_request', status = 400) => new AppError(msg, { status, code });
  const getRow = (id) => db.get('SELECT * FROM scheduled_messages WHERE id = ?', [String(id || '')]);

  async function fileViews(ids) {
    if (!ids.length) return [];
    const rows = await db.all('SELECT * FROM files WHERE id IN (SELECT value FROM bz_each(?))', [JSON.stringify(ids)]);
    const map = new Map(rows.map((f) => [f.id, storage.fileView ? storage.fileView(f) : { id: f.id, name: f.name, size: f.size, mime: f.mime }]));
    return ids.map((id) => map.get(id)).filter(Boolean);
  }
  async function view(r) {
    return {
      id: r.id, channelId: r.channel_id, parentId: r.parent_id || null, alsoInChannel: !!r.also_in_channel, text: r.text,
      files: await fileViews(util.parseJson(r.files, [])), sendAt: r.send_at, status: r.status, error: r.error || null,
      createdAt: r.created_at, updatedAt: r.updated_at,
    };
  }
  async function listFor(user, { channelId } = {}) {
    const rows = channelId
      ? await db.all('SELECT * FROM scheduled_messages WHERE user_id = ? AND channel_id = ? ORDER BY send_at, id', [user.id, String(channelId)])
      : await db.all('SELECT * FROM scheduled_messages WHERE user_id = ? ORDER BY send_at, id LIMIT 500', [user.id]);
    const out = [];
    for (const r of rows) if (await access.canSeeChannel(user, r.channel_id)) out.push(await view(r));
    return out;
  }
  const changed = async (userId) => {
    const u = await access.getUser(userId);
    if (u) rt.toUser(userId, 'scheduled:changed', { items: await listFor(u) });
  };

  async function checkTarget(user, channelId, parentId) {
    const ch = await access.getChannel(String(channelId || ''));
    if (!ch || !(await access.canSeeChannel(user, ch))) throw err('Esa conversación no existe o no tienes acceso', 'not_found', 404);
    if (!(await access.isMember(user, ch))) throw err('Únete al canal para programar mensajes', 'not_member', 403);
    if (ch.archived) throw err('Canal archivado', 'archived', 403);
    let parent = null;
    if (parentId) {
      parent = await db.get('SELECT id, parent_id, deleted, reply_count FROM messages WHERE id = ? AND channel_id = ?', [String(parentId), ch.id]);
      if (parent && parent.parent_id) parent = await db.get('SELECT id, parent_id, deleted, reply_count FROM messages WHERE id = ?', [parent.parent_id]);
      if (!parent || (parent.deleted && !parent.reply_count)) throw err('El mensaje original ya no existe', 'bad_parent');
    }
    if (!(await access.canPost(user, ch, { threadReply: !!parent }))) throw err('Solo los administradores pueden publicar en este canal', 'posting_restricted', 403);
    return { ch, parent };
  }
  function checkWhen(sendAt) {
    const t = Number(sendAt);
    const now = Date.now();
    if (!Number.isFinite(t) || t < now + 10e3) throw err('Elige una fecha y hora en el futuro', 'past');
    if (t > now + MAX_AHEAD) throw err('Puedes programar mensajes hasta con 120 días de anticipación', 'too_far');
    return Math.floor(t);
  }
  async function checkFiles(user, ch, files) {
    const ids = [...new Set((Array.isArray(files) ? files : []).map((f) => (typeof f === 'string' ? f : f && f.id)).filter(Boolean).map(String))].slice(0, 10);
    if (!ids.length) return [];
    const rows = await db.all('SELECT id FROM files WHERE id IN (SELECT value FROM bz_each(?)) AND channel_id = ? AND user_id = ? AND message_id IS NULL',
      [JSON.stringify(ids), ch.id, user.id]);
    if (rows.length !== ids.length) throw err('Algún archivo adjunto ya no está disponible', 'bad_file');
    return ids;
  }

  // scheduled:create {channelId, text, parentId?, alsoInChannel?, files?, sendAt}
  async function create(user, d) {
    const { ch, parent } = await checkTarget(user, d.channelId, d.parentId);
    const text = String(d.text ?? '').replace(/\u0000/g, '').slice(0, MAX_TEXT);
    const files = await checkFiles(user, ch, d.files);
    if (!text.trim() && !files.length) throw err('El mensaje está vacío', 'empty');
    const sendAt = checkWhen(d.sendAt);
    const id = util.newId('sch');
    const now = Date.now();
    // count + insert + job in one transaction (the per-person limit holds with parallel requests)
    await db.tx(async () => {
      const n = (await db.get('SELECT COUNT(*) AS n FROM scheduled_messages WHERE user_id = ?', [user.id])).n;
      if (n >= MAX_PENDING) throw err(`Tienes demasiados mensajes programados (máximo ${MAX_PENDING})`, 'too_many');
      await db.run(`INSERT INTO scheduled_messages (id, user_id, channel_id, parent_id, also_in_channel, text, files, send_at, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      [id, user.id, ch.id, parent ? parent.id : null, parent && d.alsoInChannel ? 1 : 0, text, files.length ? JSON.stringify(files) : null, sendAt, now, now]);
      await jobs.schedule('scheduled.send', sendAt, { id, at: sendAt }, { dedupeKey: `sched:${id}` });
    });
    await changed(user.id);
    return view(await getRow(id));
  }

  async function own(user, id) {
    const r = await getRow(id);
    if (!r || r.user_id !== user.id) throw err('Ese mensaje programado no existe', 'not_found', 404);
    return r;
  }

  // scheduled:update {id, text?, sendAt?}
  async function update(user, d) {
    const r = await own(user, d.id);
    const text = d.text !== undefined ? String(d.text ?? '').replace(/\u0000/g, '').slice(0, MAX_TEXT) : r.text;
    if (!text.trim() && !util.parseJson(r.files, []).length) throw err('El mensaje está vacío', 'empty');
    const sendAt = d.sendAt !== undefined ? checkWhen(d.sendAt) : (r.send_at < Date.now() + 10e3 ? checkWhen(d.sendAt) : r.send_at);
    await db.tx(async () => {
      await db.run("UPDATE scheduled_messages SET text = ?, send_at = ?, status = 'pending', error = NULL, updated_at = ? WHERE id = ?", [text, sendAt, Date.now(), r.id]);
      await jobs.schedule('scheduled.send', sendAt, { id: r.id, at: sendAt }, { dedupeKey: `sched:${r.id}` });
    });
    await changed(user.id);
    return view(await getRow(r.id));
  }

  async function remove(user, id) {
    const r = await own(user, id);
    await db.run('DELETE FROM scheduled_messages WHERE id = ?', [r.id]);
    await jobs.cancel(`sched:${r.id}`);
    await changed(user.id);
    return { ok: true };
  }

  // Send one scheduled message now. Throws the pipeline's AppError when it cannot be sent.
  // The row is claimed first (deleted in a transaction), so "Enviar ahora" and the job never both send it.
  async function sendRow(r) {
    const user = await access.getUser(r.user_id);
    if (!user || !access.isActive(user)) throw err('Tu cuenta ya no está activa', 'unauthorized', 401);
    return db.tx(async () => {
      const claimed = (await db.run('DELETE FROM scheduled_messages WHERE id = ?', [r.id])).changes;
      if (!claimed) throw err('Ese mensaje programado ya se envió o se canceló', 'not_found', 404);
      const message = await messages.createMessage({ user }, {
        channelId: r.channel_id, userId: user.id, text: r.text, parentId: r.parent_id, alsoInChannel: !!r.also_in_channel,
        files: util.parseJson(r.files, []),
      });
      await jobs.cancel(`sched:${r.id}`);
      return message;
    });
  }

  async function sendNow(user, id) {
    const r = await own(user, id);
    const message = await sendRow(r);
    await changed(user.id);
    return { ok: true, message };
  }

  jobs.define('scheduled.send', async ({ id, at }) => {
    const r = await getRow(id);
    if (!r || r.status !== 'pending' || (at && r.send_at !== at)) return;
    try {
      await sendRow(r);
    } catch (e) {
      if (!e || !e.expose) throw e; // unexpected: let the scheduler retry
      if (e.code === 'not_found' && !(await getRow(r.id))) return; // sent / cancelled meanwhile
      await db.run("UPDATE scheduled_messages SET status = 'failed', error = ?, updated_at = ? WHERE id = ?", [String(e.message).replace(/\u0000/g, '').slice(0, 300), Date.now(), r.id]);
      const u = await access.getUser(r.user_id);
      if (u && access.isActive(u)) {
        const ch = await access.getChannel(r.channel_id);
        const where = ch && await access.canSeeChannel(u, ch) ? (ch.type === 'dm' || ch.type === 'group' ? 'en una conversación directa' : `en <#${ch.id}>`) : 'en una conversación a la que ya no tienes acceso';
        try { await reminders.postToUser(u, `No pudimos enviar tu mensaje programado ${where}: ${e.message}. Lo encuentras en *Borradores y enviados › Programados*.`, 'scheduled_failed'); } catch (x) { console.error('[scheduled] notice', x); }
      }
    }
    await changed(r.user_id);
  });

  return { listFor, create, update, remove, sendNow };
}

module.exports = { createScheduled };
