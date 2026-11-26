// Feature #03 — Channels, direct messages, groups of up to 100 people and the sidebar.
//   index.js    channel lifecycle (create, browse, join, leave, add/remove people, rename, topic, description,
//               archive, delete, convert, posting permissions) + DMs / groups (open, add people, rename, leave, close)
//   sidebar.js  per-person prefs (star, mute, section, closed), custom sections, sidebar state, bookmarks
const sidebar = require('./sidebar');

// Names nobody can take for a new channel (they collide with mentions / app routes).
const RESERVED = new Set(['here', 'channel', 'channels', 'everyone', 'group', 'groups', 'archive', 'archived', 'archives',
  'create', 'delete', 'deleted-channel', 'edit', 'me', 'today', 'you', 'bizmerk', 'app', 'apps', 'settings', 'admin']);
const MAX_ADD = 500;

function register(ctx) {
  const { on, access, conversations, messages, rt, db, bus, views, util, audit, storage } = ctx;
  const { AppError } = util;
  const err = (msg, code = 'forbidden', status = 403) => new AppError(msg, { status, code });
  const name = (u) => conversations.displayName(u);
  const isDmLike = (ch) => ch.type === 'dm' || ch.type === 'group';
  const canManage = (user, ch) => access.isAdmin(user) || (ch.created_by === user.id && !access.isGuest(user));

  // A conversation the user can see; anything else looks like it doesn't exist (no existence leaks).
  const visibleChannel = async (user, channelId) => {
    const ch = await access.getChannel(String(channelId || ''));
    if (!ch || !(await access.canSeeChannel(user, ch))) throw err('Esa conversación no existe o no tienes acceso', 'not_found', 404);
    return ch;
  };
  const memberChannel = async (user, channelId) => {
    const ch = await access.getChannel(String(channelId || ''));
    if (!ch || !(await access.canSeeChannel(user, ch)) || !(await access.isMember(user, ch))) throw err('No tienes acceso a esta conversación');
    return ch;
  };

  // ---------- names ----------
  async function checkName(raw, exceptId = null) {
    const clean = conversations.normalizeName(raw);
    if (!clean) return { name: clean, error: 'Escribe un nombre para el canal', code: 'bad_name' };
    if (String(raw || '').trim().length > 80) return { name: clean, error: 'Los nombres de canal deben tener 80 caracteres o menos', code: 'name_too_long' };
    if (RESERVED.has(clean)) return { name: clean, error: 'Ese nombre está reservado. Prueba con otro.', code: 'name_reserved' };
    const taken = await db.get("SELECT archived FROM channels WHERE name = ? AND type IN ('public','private') AND id IS DISTINCT FROM ?::text", [clean, exceptId]);
    if (taken) {
      return { name: clean, code: 'name_taken',
        error: taken.archived ? 'Ya existe un canal archivado con ese nombre.' : 'Ya existe un canal con ese nombre.' };
    }
    return { name: clean, available: true };
  }

  // channel:name-check {name, channelId?} -> {name, available, reason?, code?}
  on('channel:name-check', async (user, { name: raw, channelId }) => {
    if (access.isGuest(user)) throw err('Los invitados no pueden crear canales');
    const r = await checkName(raw, channelId ? String(channelId) : null);
    return { name: r.name, available: !!r.available, ...(r.error ? { reason: r.error, code: r.code } : {}) };
  }, { rateLimit: { max: 60, windowMs: 10e3 } });

  // ---------- create ----------
  // channel:create {name, isPrivate, topic, description?, userIds?} -> {id, channel}
  on('channel:create', async (user, d) => {
    if (access.isGuest(user)) throw err('Los invitados no pueden crear canales');
    const check = await checkName(d.name);
    if (!check.available) throw err(check.error, check.code, 400);
    const extra = [...new Set((Array.isArray(d.userIds) ? d.userIds : []).map(String))].filter((id) => id !== user.id).slice(0, MAX_ADD);
    if (extra.length && !(await access.canDM(user, extra))) throw err('No puedes agregar a esas personas');
    const ch = await conversations.createChannel({
      name: check.name, type: d.isPrivate ? 'private' : 'public', topic: oneLine(d.topic, 250), description: clip(d.description, 1000), createdBy: user.id,
    });
    if (extra.length) await conversations.addMembers(ch, extra, { actorId: user.id });
    await audit(user.id, 'channel.create', { channelId: ch.id, name: ch.name, type: ch.type });
    return { id: ch.id, channel: await views.chView(user, await access.getChannel(ch.id)) };
  }, { rateLimit: { max: 20, windowMs: 60e3 } });

  // ---------- browse ----------
  // channel:browse {q, type:'all'|'public'|'private'|'archived', membership:'any'|'joined'|'not_joined', sort, limit, offset}
  //   -> {channels:[{id,name,type,topic,description,memberCount,isMember,archived,isDefault,createdAt,createdBy,lastMessageAt}], total}
  on('channel:browse', async (user, d) => {
    const where = ["c.type IN ('public','private')"];
    const params = [];
    const vis = access.visibleChannelsSql(user, 'c.id');
    where.push(vis.sql); params.push(...vis.params);
    const type = ['public', 'private', 'archived'].includes(d.type) ? d.type : 'all';
    const q = String(d.q || '').replace(/\u0000/g, '').trim().toLowerCase().slice(0, 80);
    if (type === 'archived') where.push('c.archived = 1');
    else {
      if (type === 'public' || type === 'private') where.push('c.type = ?'), params.push(type);
      if (!q) where.push('c.archived = 0'); // archived channels only show up when searching or filtering by them
    }
    const mine = 'EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id = c.id AND m.user_id = ?)';
    if (d.membership === 'joined') { where.push(mine); params.push(user.id); }
    if (d.membership === 'not_joined') { where.push(`NOT ${mine}`); params.push(user.id); }
    if (q) {
      const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push("(lower(c.name) LIKE ? ESCAPE '\\' OR lower(c.topic) LIKE ? ESCAPE '\\' OR lower(c.description) LIKE ? ESCAPE '\\')");
      params.push(like, like, like);
    }
    const order = {
      az: 'c.name ASC', za: 'c.name DESC', newest: 'c.created_at DESC', oldest: 'c.created_at ASC',
      most: 'member_count DESC, c.name ASC', fewest: 'member_count ASC, c.name ASC', recent: 'COALESCE(c.last_message_at, c.created_at) DESC',
    }[d.sort] || 'c.name ASC';
    const limit = Math.min(Math.max(Number(d.limit) || 50, 1), 200);
    const offset = Math.max(Math.floor(Number(d.offset) || 0), 0);
    const whereSql = where.join(' AND ');
    const total = (await db.get(`SELECT COUNT(*) AS n FROM channels c WHERE ${whereSql}`, params)).n;
    const rows = await db.all(`SELECT c.*,
        (SELECT COUNT(*) FROM channel_members cm JOIN users u ON u.id = cm.user_id WHERE cm.channel_id = c.id AND u.deactivated = 0 AND u.is_bot = 0) AS member_count,
        ${mine} AS is_member
      FROM channels c WHERE ${whereSql} ORDER BY ${order}, c.id LIMIT ? OFFSET ?`, [user.id, ...params, limit, offset]);
    return {
      total,
      channels: rows.map((c) => ({
        id: c.id, name: c.name, type: c.type, topic: c.topic || '', description: c.description || '', memberCount: c.member_count,
        isMember: !!c.is_member, archived: !!c.archived, isDefault: !!c.is_default, createdAt: c.created_at, createdBy: c.created_by,
        lastMessageAt: c.last_message_at || null,
      })),
    };
  }, { rateLimit: { max: 60, windowMs: 10e3 } });

  // channel:info {channelId} -> {channel} (per-user view of any conversation the user can see, e.g. to preview it)
  on('channel:info', async (user, { channelId }) => ({ channel: await views.chView(user, await visibleChannel(user, channelId)) }), { rateLimit: { max: 60, windowMs: 10e3 } });

  // ---------- join / leave ----------
  // channel:join {channelId} — public channels only
  on('channel:join', async (user, { channelId }) => {
    const ch = await access.getChannel(String(channelId || ''));
    if (!ch || ch.type !== 'public' || !(await access.canSeeChannel(user, ch))) throw err('No puedes unirte a este canal');
    if (ch.archived) throw err('Este canal está archivado', 'archived', 409);
    await conversations.addMembers(ch, [user.id], { actorId: user.id });
    await sidebar.reopen(user.id, ch.id);
    return { ok: true, channel: await views.chView(user, await access.getChannel(ch.id)) };
  }, { rateLimit: { max: 30, windowMs: 60e3 } });

  // channel:leave {channelId} — channels and groups (a 1:1 DM can only be closed)
  on('channel:leave', async (user, { channelId }) => {
    const ch = await memberChannel(user, channelId);
    if (ch.type === 'dm') throw err('Los mensajes directos no se abandonan: puedes cerrar la conversación', 'cannot_leave', 400);
    if (ch.is_default) throw err(`Nadie puede salir de #${ch.name}`, 'cannot_leave', 400);
    if (ch.type === 'group') {
      await conversations.removeMember(ch, user.id, { actorId: user.id, silent: true });
      await messages.systemMessage(ch, `${name(user)} salió de la conversación`, { actorId: user.id, subtype: 'group_leave' });
      await rekeyGroup(ch.id);
      await sidebar.forget(user.id, ch.id);
      return { ok: true };
    }
    await conversations.removeMember(ch, user.id, { actorId: user.id });
    await sidebar.forget(user.id, ch.id);
    // The last person out of a private channel archives it (checked after leaving: nobody else can slip out in between).
    const lastOne = ch.type === 'private' && !(await db.get('SELECT 1 AS x FROM channel_members WHERE channel_id = ? LIMIT 1', [ch.id]));
    if (lastOne && !ch.archived) {
      const r = await db.run('UPDATE channels SET archived = 1 WHERE id = ? AND archived = 0', [ch.id]);
      if (r.changes) await audit(user.id, 'channel.archive', { channelId: ch.id, reason: 'last_member_left' });
    }
    return { ok: true, archived: !!lastOne };
  });

  // ---------- members ----------
  // channel:add {channelId, userIds, all?} — channels (anyone but guests) and groups (any member, up to 100 people)
  on('channel:add', async (user, { channelId, userIds, all }) => {
    const ch = await memberChannel(user, channelId);
    if (ch.type === 'dm') throw err('Para sumar personas a un mensaje directo inicia una conversación nueva con todos', 'kind_mismatch', 400);
    if (ch.archived) throw err('Este canal está archivado', 'archived', 409);
    if (ch.type === 'group') return addToGroup(user, ch, userIds);
    if (access.isGuest(user)) throw err('Los invitados no pueden agregar personas a canales');
    let ids;
    if (all) {
      if (ch.type !== 'public') throw err('Solo puedes agregar a todo el equipo en canales públicos', 'bad_request', 400);
      ids = (await db.all("SELECT id FROM users WHERE role <> 'guest' AND is_bot = 0 AND deactivated = 0 AND id NOT IN (SELECT user_id FROM channel_members WHERE channel_id = ?)", [ch.id])).map((r) => r.id);
    } else {
      ids = [...new Set((Array.isArray(userIds) ? userIds : []).map(String))];
      if (ids.length > MAX_ADD) throw err(`Puedes agregar hasta ${MAX_ADD} personas a la vez`, 'too_many', 400);
      if (!ids.length) throw err('Elige al menos una persona', 'empty', 400);
      if (!(await access.canDM(user, ids))) throw err('No puedes agregar a esas personas');
    }
    const added = ids.length ? await conversations.addMembers(ch, ids, { actorId: user.id }) : [];
    if (added.length) await audit(user.id, 'channel.add', { channelId: ch.id, userIds: added });
    return { ok: true, added };
  }, { rateLimit: { max: 20, windowMs: 60e3 } });

  async function addToGroup(user, ch, userIds) {
    const ids = [...new Set((Array.isArray(userIds) ? userIds : []).map(String))];
    if (!ids.length) throw err('Elige al menos una persona', 'empty', 400);
    if (!(await access.canDM(user, ids))) throw err('No puedes agregar a esas personas');
    // (not wrapped in db.tx: addMembers emits events and pushes views, which must not run under the write lock)
    const current = new Set((await db.all('SELECT user_id FROM channel_members WHERE channel_id = ?', [ch.id])).map((r) => r.user_id));
    const fresh = ids.filter((id) => !current.has(id));
    if (current.size + fresh.length > conversations.MAX_GROUP) {
      throw err(`Un grupo puede tener máximo ${conversations.MAX_GROUP} personas`, 'too_many', 400);
    }
    const added = fresh.length ? await conversations.addMembers(ch, fresh, { actorId: user.id, silent: true }) : [];
    if (added.length) {
      const names = [];
      for (const id of added) names.push(name(await access.getUser(id)));
      await messages.systemMessage(ch, `${name(user)} agregó a ${listEs(names)} a la conversación`, { actorId: user.id, subtype: 'group_add' });
      await rekeyGroup(ch.id);
      await audit(user.id, 'group.add', { channelId: ch.id, userIds: added });
    }
    return { ok: true, added };
  }

  // A group's find-or-create key follows its people; if another conversation already has that exact set, it keeps none.
  async function rekeyGroup(channelId) {
    await db.tx(async () => {
      const ids = (await db.all('SELECT user_id FROM channel_members WHERE channel_id = ? ORDER BY user_id', [channelId])).map((r) => r.user_id);
      const key = ids.length >= 3 ? ids.join(',') : null;
      const clash = key && await db.get('SELECT id FROM channels WHERE dm_key = ? AND id <> ?', [key, channelId]);
      await db.run('UPDATE channels SET dm_key = ? WHERE id = ?', [clash ? null : key, channelId]);
    });
  }

  // channel:remove {channelId, userId} — channel creator or admins; never from the default channel, groups or DMs
  on('channel:remove', async (user, { channelId, userId }) => {
    const ch = await memberChannel(user, channelId);
    if (isDmLike(ch)) throw err('En las conversaciones directas cada persona decide si sale', 'kind_mismatch', 400);
    if (!canManage(user, ch)) throw err('Solo quien creó el canal o un administrador puede quitar personas');
    if (ch.is_default) throw err(`No se puede quitar a nadie de #${ch.name}`, 'cannot_remove', 400);
    const target = String(userId || '');
    if (target === user.id) throw err('Para salir usa «Salir del canal»', 'cannot_remove_self', 400);
    if (!(await access.isMember(target, ch))) throw err('Esa persona no está en el canal', 'not_member', 404);
    await conversations.removeMember(ch, target, { actorId: user.id });
    await sidebar.forget(target, ch.id);
    rt.toUser(target, 'channel:kicked', { id: ch.id, name: ch.name, by: user.id });
    await audit(user.id, 'channel.remove', { channelId: ch.id, userId: target });
    return { ok: true };
  }, { rateLimit: { max: 30, windowMs: 60e3 } });

  // ---------- update ----------
  // channel:update {channelId, topic?, description?, name?, archived?, postingPolicy?, isPrivate?}
  on('channel:update', async (user, d) => {
    const ch = await memberChannel(user, d.channelId);
    if (ch.type === 'dm') return updateDm(user, ch, d);
    if (ch.type === 'group') return updateGroup(user, ch, d);
    if (access.isGuest(user)) throw err('Los invitados no pueden cambiar la configuración del canal');
    const manage = canManage(user, ch);
    const sets = []; const params = []; const notes = []; const changes = {};
    if (d.archived !== undefined && !!d.archived === !!ch.archived) delete d.archived;
    if (ch.archived && d.archived === undefined) throw err('Este canal está archivado', 'archived', 409);
    if (d.topic !== undefined && oneLine(d.topic, 250) !== ch.topic) {
      const topic = oneLine(d.topic, 250);
      sets.push('topic = ?'); params.push(topic); changes.topic = topic;
      notes.push([topic ? `${name(user)} cambió el tema del canal: ${topic}` : `${name(user)} borró el tema del canal`, 'channel_topic']);
    }
    if (d.description !== undefined && clip(d.description, 1000) !== ch.description) {
      const description = clip(d.description, 1000);
      sets.push('description = ?'); params.push(description); changes.description = description;
      notes.push([description ? `${name(user)} cambió la descripción del canal: ${description}` : `${name(user)} borró la descripción del canal`, 'channel_purpose']);
    }
    let newName = null;
    if (d.name !== undefined) {
      const check = await checkName(d.name, ch.id);
      if (check.name !== ch.name) {
        if (!manage) throw err('Solo quien creó el canal o un administrador puede renombrarlo');
        if (ch.is_default && !access.isAdmin(user)) throw err('Solo un administrador puede renombrar este canal');
        if (!check.available) throw err(check.error, check.code, 400);
        newName = check.name;
        sets.push('name = ?'); params.push(check.name); changes.name = check.name;
        notes.push([`${name(user)} renombró el canal de #${ch.name} a #${check.name}`, 'channel_name']);
      }
    }
    if (d.postingPolicy !== undefined && ['all', 'admins'].includes(d.postingPolicy) && d.postingPolicy !== ch.posting_policy) {
      if (!access.isAdmin(user)) throw err('Solo un administrador puede cambiar quién publica en este canal');
      sets.push('posting_policy = ?'); params.push(d.postingPolicy); changes.postingPolicy = d.postingPolicy;
      notes.push([d.postingPolicy === 'admins' ? `${name(user)} hizo que solo los administradores puedan publicar en este canal`
        : `${name(user)} permitió que todos publiquen en este canal`, 'channel_posting_permissions']);
    }
    if (d.isPrivate !== undefined && (d.isPrivate ? 'private' : 'public') !== ch.type) {
      if (ch.is_default) throw err('Este canal no se puede convertir', 'cannot_convert', 400);
      if (d.isPrivate ? !manage : !access.isAdmin(user)) {
        throw err(d.isPrivate ? 'Solo quien creó el canal o un administrador puede hacerlo privado' : 'Solo un administrador puede hacer público un canal privado');
      }
      const type = d.isPrivate ? 'private' : 'public';
      sets.push('type = ?'); params.push(type); changes.type = type;
      notes.push([d.isPrivate ? `${name(user)} convirtió este canal en privado` : `${name(user)} convirtió este canal en público`, d.isPrivate ? 'channel_convert_private' : 'channel_convert_public']);
    }
    let archiving = null;
    if (d.archived !== undefined) {
      if (ch.is_default) throw err('Este canal no se puede archivar', 'cannot_archive', 400);
      if (!manage) throw err('Solo quien creó el canal o un administrador puede archivarlo o desarchivarlo');
      archiving = !!d.archived;
      sets.push('archived = ?'); params.push(archiving ? 1 : 0); changes.archived = archiving;
    }
    if (!sets.length) return { ok: true, unchanged: true, channel: await views.chView(user, ch) };
    const before = await access.channelAudienceIds(ch);
    if (archiving === true) notes.push([`${name(user)} archivó el canal. Su contenido seguirá disponible para consultar y buscar.`, 'channel_archive']);
    if (archiving === false) notes.push([`${name(user)} desarchivó el canal`, 'channel_unarchive']);
    // notices go in before archiving (so they are the last thing people see) and after unarchiving
    if (archiving === true) for (const [text, subtype] of notes) await messages.systemMessage(ch, text, { actorId: user.id, subtype });
    await db.tx(async () => {
      // the name check above ran outside this transaction: re-check it under the write lock
      if (newName && (await db.get("SELECT 1 AS x FROM channels WHERE name = ? AND type IN ('public','private') AND id <> ?", [newName, ch.id]))) {
        throw err('Ya existe un canal con ese nombre.', 'name_taken', 400);
      }
      await db.run(`UPDATE channels SET ${sets.join(', ')} WHERE id = ?`, [...params, ch.id]);
    });
    const fresh = await access.getChannel(ch.id);
    if (archiving !== true) for (const [text, subtype] of notes) await messages.systemMessage(fresh, text, { actorId: user.id, subtype });
    const after = new Set(await access.channelAudienceIds(fresh));
    const lost = before.filter((id) => !after.has(id));
    const gained = [...after].filter((id) => !before.includes(id));
    if (archiving === true || changes.type === 'private') rt.clearPreview(ch.id);
    await rt.emitChannel(fresh, { removedFor: lost, fullFor: gained });
    await bus.emit('channel.updated', { channel: fresh, actorId: user.id, changes });
    if (archiving !== null) await audit(user.id, archiving ? 'channel.archive' : 'channel.unarchive', { channelId: ch.id });
    if (changes.type) await audit(user.id, 'channel.convert', { channelId: ch.id, type: changes.type });
    if (changes.name) await audit(user.id, 'channel.rename', { channelId: ch.id, from: ch.name, to: changes.name });
    return { ok: true, channel: await views.chView(user, fresh) };
  }, { rateLimit: { max: 30, windowMs: 60e3 } });

  // Groups: optional name, topic and description, editable by anyone in the group (guests too — it's their conversation).
  async function updateGroup(user, ch, d) {
    const changes = {}; const notes = [];
    if (d.name !== undefined) {
      const nm = oneLine(d.name, 80);
      if (nm !== ch.name) { changes.name = nm; notes.push(nm ? `${name(user)} llamó a esta conversación «${nm}»` : `${name(user)} quitó el nombre de la conversación`); }
    }
    if (d.topic !== undefined && oneLine(d.topic, 250) !== ch.topic) {
      changes.topic = oneLine(d.topic, 250);
      notes.push(changes.topic ? `${name(user)} cambió el tema: ${changes.topic}` : `${name(user)} borró el tema`);
    }
    if (d.description !== undefined && clip(d.description, 1000) !== ch.description) changes.description = clip(d.description, 1000);
    if (!Object.keys(changes).length) return { ok: true, unchanged: true, channel: await views.chView(user, ch) };
    const cols = Object.keys(changes);
    await db.run(`UPDATE channels SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...cols.map((c) => changes[c]), ch.id]);
    const fresh = await access.getChannel(ch.id);
    for (const text of notes) await messages.systemMessage(fresh, text, { actorId: user.id, subtype: 'group_update' });
    await rt.emitChannel(fresh);
    await bus.emit('channel.updated', { channel: fresh, actorId: user.id, changes });
    return { ok: true, channel: await views.chView(user, fresh) };
  }
  async function updateDm(user, ch, d) {
    if (d.topic === undefined || oneLine(d.topic, 250) === ch.topic) return { ok: true, unchanged: true, channel: await views.chView(user, ch) };
    await db.run('UPDATE channels SET topic = ? WHERE id = ?', [oneLine(d.topic, 250), ch.id]);
    const fresh = await access.getChannel(ch.id);
    await rt.emitChannel(fresh);
    return { ok: true, channel: await views.chView(user, fresh) };
  }

  // ---------- delete ----------
  // channel:delete {channelId, confirm:true} — owners/admins; removes the channel, its messages, files and bookmarks forever.
  on('channel:delete', async (user, { channelId, confirm }) => {
    const ch = await visibleChannel(user, channelId);
    if (isDmLike(ch)) throw err('Las conversaciones directas no se eliminan', 'kind_mismatch', 400);
    if (!access.isAdmin(user)) throw err('Solo los administradores pueden eliminar canales');
    if (ch.is_default) throw err('Este canal no se puede eliminar', 'cannot_delete', 400);
    if (confirm !== true) throw err('Confirma que quieres eliminar el canal', 'confirm_required', 400);
    const audience = await access.channelAudienceIds(ch);
    const guestIds = (await db.all("SELECT cm.user_id FROM channel_members cm JOIN users u ON u.id = cm.user_id WHERE cm.channel_id = ? AND u.role = 'guest'", [ch.id])).map((r) => r.user_id);
    const files = await db.tx(async () => {
      const r = await db.run('DELETE FROM files WHERE channel_id = ? RETURNING id, disk', [ch.id]);
      await db.run('DELETE FROM channels WHERE id = ?', [ch.id]); // cascades: members, messages (+reactions, mentions), prefs, bookmarks
      return r.rows;
    });
    for (const f of files) storage.remove(f.disk);
    rt.clearPreview(ch.id);
    if (rt.io) rt.io.in(`c:${ch.id}`).socketsLeave(`c:${ch.id}`);
    rt.toUsers(audience, 'channel:removed', { id: ch.id, deleted: true, name: ch.name });
    if (guestIds.length) rt.refreshUsers(guestIds); // guests may no longer see the people they met there
    await bus.emit('channel.deleted', { channel: ch, actorId: user.id });
    await audit(user.id, 'channel.delete', { channelId: ch.id, name: ch.name, type: ch.type });
    return { ok: true };
  }, { rateLimit: { max: 10, windowMs: 60e3 } });

  // ---------- DMs & groups ----------
  // dm:open {userIds} — 1:1 (or yourself) -> 'dm'; 3..100 people incl. you -> 'group'
  on('dm:open', async (user, { userIds }) => {
    const { channel } = await conversations.openDm(user, Array.isArray(userIds) ? userIds.slice(0, 200) : []);
    await sidebar.reopen(user.id, channel.id);
    return { id: channel.id, channel: await views.chView(user, await access.getChannel(channel.id)) };
  }, { rateLimit: { max: 30, windowMs: 60e3 } });

  sidebar.register(ctx, { visibleChannel, memberChannel, err }); // await-ok: synchronous (registers handlers only)
}

function clip(v, max) { return String(v ?? '').replace(/\u0000/g, '').trim().slice(0, max); }
function oneLine(v, max) { return clip(String(v ?? '').replace(/\s*[\r\n]+\s*/g, ' '), max); }
function listEs(names) {
  if (names.length <= 1) return names.join('');
  if (names.length <= 4) return `${names.slice(0, -1).join(', ')} y ${names[names.length - 1]}`;
  return `${names.slice(0, 3).join(', ')} y ${names.length - 3} personas más`;
}

module.exports = { register, RESERVED };
