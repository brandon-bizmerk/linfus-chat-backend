// Profiles: edit own profile (names, title, pronouns, phone, time zone, custom fields), profile photo, full profile
// (for the profile panel / hover card) and the admin-defined custom profile fields.
const FIELD_TYPES = ['text', 'long_text', 'date', 'link', 'options'];
const RESERVED_NAMES = new Set(['channel', 'here', 'everyone', 'bizmerk', 'bizmerkbot', 'slackbot', 'admin', 'admins']);
const PHOTO_MAX = 10 * 1024 * 1024;

async function register(ctx, kit) {
  const { app, db, auth, access, rt, bus, views, storage, audit, util, on } = ctx;
  const { h, bad, forbid, notFound, policies, cleanLine, isValidTz } = kit;

  // ---------- custom field definitions ----------
  const fieldRow = (f) => ({
    id: f.id, label: f.label, hint: f.hint || '', type: f.type, options: util.parseJson(f.options, []) || [],
    position: f.position, editableByMember: !!f.editable_by_member, hidden: !!f.hidden,
  });
  const listFields = async () => (await db.all('SELECT * FROM profile_fields ORDER BY position, created_at')).map(fieldRow);
  kit.listFields = listFields;

  function normalizeFieldValue(field, raw) {
    if (raw === null || raw === undefined) return null;
    if (field.type === 'link') {
      const o = util.isObj(raw) ? raw : { url: String(raw) };
      const url = String(o.url || '').trim().slice(0, 2048);
      if (!url) return null;
      let u;
      try { u = new URL(url); } catch { throw bad(`«${field.label}» debe ser un enlace válido (https://…)`, 'bad_field'); }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw bad(`«${field.label}» debe ser un enlace http o https`, 'bad_field');
      return JSON.stringify({ url: u.href, label: cleanLine(o.label, 64) });
    }
    const s = field.type === 'long_text' ? kit.cleanText(raw, 2000) : cleanLine(raw, 256);
    if (!s) return null;
    if (field.type === 'date') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`)) || s < '1900-01-01' || s > '2100-12-31') throw bad(`«${field.label}» debe ser una fecha válida`, 'bad_field');
    }
    if (field.type === 'options' && !field.options.some((o) => o.id === s)) throw bad(`Elige una opción válida para «${field.label}»`, 'bad_field');
    return s;
  }

  // Values of a user's custom fields as seen by viewer (hidden fields: only the person and admins).
  async function fieldValues(target, viewer) {
    const canSeeHidden = viewer && (viewer.id === target.id || access.isAdmin(viewer));
    const values = new Map((await db.all('SELECT field_id, value FROM profile_field_values WHERE user_id = ?', [target.id])).map((r) => [r.field_id, r.value]));
    return (await listFields()).filter((f) => !f.hidden || canSeeHidden).map((f) => {
      const v = values.get(f.id);
      let value = v === undefined ? null : v;
      if (value !== null && f.type === 'link') value = util.parseJson(value, null);
      if (value !== null && f.type === 'options') {
        const opt = f.options.find((o) => o.id === value);
        return { ...f, value, display: opt ? opt.label : '' };
      }
      return { ...f, value };
    });
  }

  async function setFieldValues(user, values, { admin = false } = {}) {
    if (!util.isObj(values)) return [];
    const defs = new Map((await listFields()).map((f) => [f.id, f]));
    const changed = [];
    await db.tx(async () => {
      for (const [id, raw] of Object.entries(values)) {
        const f = defs.get(id);
        if (!f) continue;
        if (!f.editableByMember && !admin) throw forbid(`Solo los administradores pueden editar «${f.label}»`);
        const v = normalizeFieldValue(f, raw);
        if (v === null) await db.run('DELETE FROM profile_field_values WHERE user_id = ? AND field_id = ?', [user.id, id]);
        else await db.run('INSERT INTO profile_field_values (user_id, field_id, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, field_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', [user.id, id, v, Date.now()]);
        changed.push(id);
      }
    });
    return changed;
  }

  // ---------- own profile ----------
  const cleanPersonName = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
  function checkName(v, label, { required }) {
    if (required && !v) throw bad('Tu nombre completo no puede quedar vacío', 'bad_name');
    if (/[@#]/.test(v)) throw bad(`${label} no puede contener @ ni #`, 'bad_name');
    if (RESERVED_NAMES.has(v.toLowerCase())) throw bad('Ese nombre visible está reservado', 'reserved_name');
  }

  // profile {name?, displayName?, title?, pronouns?, phone?, tz?, fields?: {fieldId: value}} -> {ok, me}
  async function updateProfile(user, d, { actor = user } = {}) {
    const pol = policies.get().names;
    const asAdmin = access.isAdmin(actor);
    const sets = []; const params = []; const changes = [];
    const setCol = (col, v, key) => { sets.push(`${col} = ?`); params.push(v); changes.push(key); };
    if (d.name !== undefined && d.name !== null) {
      const v = cleanPersonName(d.name);
      if (v !== user.name) {
        if (!pol.editFull && !asAdmin) throw forbid('En este espacio de trabajo solo los administradores pueden cambiar el nombre completo');
        checkName(v, 'El nombre completo', { required: true });
        setCol('name', v, 'name');
      }
    }
    if (d.displayName !== undefined && d.displayName !== null) {
      const v = cleanPersonName(d.displayName);
      if (v !== (user.display_name || '')) {
        if (!pol.editDisplay && !asAdmin) throw forbid('En este espacio de trabajo solo los administradores pueden cambiar el nombre visible');
        checkName(v, 'El nombre visible', { required: false });
        setCol('display_name', v, 'displayName');
      }
    }
    if (d.title !== undefined && d.title !== null) setCol('title', cleanLine(d.title, 100), 'title');
    if (d.pronouns !== undefined && d.pronouns !== null) setCol('pronouns', cleanLine(d.pronouns, 30), 'pronouns');
    if (d.phone !== undefined && d.phone !== null) {
      const v = cleanLine(d.phone, 30);
      if (v && !/^[+0-9 ()\-.x]{3,30}$/i.test(v)) throw bad('Escribe un teléfono válido (solo números, espacios y + ( ) - .)', 'bad_phone');
      setCol('phone', v, 'phone');
    }
    if (d.tz !== undefined && d.tz !== null) {
      const v = cleanLine(d.tz, 64);
      if (v && !isValidTz(v)) throw bad('Zona horaria inválida', 'bad_tz');
      setCol('tz', v, 'tz');
    }
    let fieldChanges = [];
    await db.tx(async () => {
      if (sets.length) await db.run(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, [...params, user.id]);
      if (d.fields !== undefined) fieldChanges = await setFieldValues(user, d.fields, { admin: asAdmin });
    });
    if (changes.includes('tz') && user.role === 'owner') kit.invalidateTz();
    if (sets.length || fieldChanges.length) {
      await rt.userChanged(user.id);
      rt.toUser(user.id, 'profile:updated', { userId: user.id });
      await bus.emit('user.updated', { user: await access.getUser(user.id), changes: [...changes, ...(fieldChanges.length ? ['fields'] : [])], actorId: actor.id });
      if (actor.id !== user.id) await audit(actor.id, 'member.profile_edited_by_admin', { userId: user.id, fields: [...changes, ...fieldChanges] });
    }
    return access.getUser(user.id);
  }
  kit.updateProfile = updateProfile;

  on('profile', async (user, d) => {
    const me = await updateProfile(user, d);
    return { ok: true, me: views.publicUser(me, me) };
  }, { rateLimit: { max: 20, windowMs: 60e3 } });

  // Admin edits someone's name/title/fields (Administración > Miembros > Editar perfil)
  app.post('/api/admin/members/:id/profile', auth.requireAdmin, h(async (req) => {
    const t = await access.getUser(String(req.params.id));
    if (!t || t.is_bot) throw notFound('Esa persona no existe');
    if (t.role === 'owner' && !access.isOwner(req.user)) throw forbid('Solo el propietario puede editar su perfil');
    if (t.role === 'admin' && !access.isOwner(req.user) && t.id !== req.user.id) throw forbid('Solo el propietario puede editar el perfil de un administrador');
    const b = req.body || {};
    const u = await updateProfile(t, { name: b.name, displayName: b.displayName, title: b.title, fields: b.fields }, { actor: req.user });
    return { ok: true, user: views.publicUser(u, req.user) };
  }));

  // Full profile for the profile panel / hover card. Guests only reach people who share a channel with them.
  app.get('/api/users/:id/profile', auth.requireAuth, h(async (req) => {
    const viewer = req.user;
    const t = await access.getUser(String(req.params.id));
    if (!t || !(await access.canSeeUser(viewer, t.id))) throw notFound('No tienes acceso al perfil de esta persona');
    const user = (await views.userViews(viewer, [t]))[0];
    const self = viewer.id === t.id;
    const colleague = !access.isGuest(viewer);
    const groups = colleague ? await db.all(`SELECT g.id, g.handle, g.name FROM user_groups g JOIN user_group_members m ON m.group_id = g.id
      WHERE m.user_id = ? AND g.disabled_at IS NULL ORDER BY g.handle`, [t.id]) : [];
    const shared = await db.all(`SELECT c.id, c.name, c.type FROM channels c
      JOIN channel_members a ON a.channel_id = c.id AND a.user_id = ? JOIN channel_members b ON b.channel_id = c.id AND b.user_id = ?
      WHERE c.type IN ('public', 'private') AND c.archived = 0 ORDER BY c.name LIMIT 50`, [viewer.id, t.id]);
    return {
      user,
      phone: !t.is_bot && (self || colleague) ? (t.phone || '') : '',
      fields: t.is_bot ? [] : (await fieldValues(t, viewer)).filter((f) => self || f.value !== null),
      groups,
      sharedChannels: self ? [] : shared,
      canDM: self || (await access.canDM(viewer, [t.id])),
      guestExpiresAt: t.role === 'guest' && (self || access.isAdmin(viewer)) ? (t.guest_expires_at || null) : null,
      lastActiveAt: access.isAdmin(viewer) ? ((await db.get('SELECT MAX(last_seen_at) AS t FROM sessions WHERE user_id = ?', [t.id]))?.t || null) : null,
    };
  }));

  // ---------- profile photo ----------
  const photoUpload = storage.uploader({ maxFiles: 1, maxBytes: PHOTO_MAX });
  const discard = (f) => { if (f) storage.remove(f.filename); };
  async function setAvatar(user, fileId) {
    const old = user.avatar_file_id;
    await db.run('UPDATE users SET avatar_file_id = ? WHERE id = ?', [fileId, user.id]);
    if (old && old !== fileId) {
      const f = await storage.getFile(old);
      if (f && f.kind === 'avatar') { await db.run('DELETE FROM files WHERE id = ?', [f.id]); storage.remove(f.disk); }
    }
    await rt.userChanged(user.id);
    await bus.emit('user.updated', { user: await access.getUser(user.id), changes: ['avatar'], actorId: user.id });
  }
  app.post('/api/profile/photo', auth.requireAuth, (req, res, next) => photoUpload.single('photo')(req, res, (e) => {
    if (e) return ctx.http.sendError(res, e.code === 'LIMIT_FILE_SIZE' ? new util.AppError('Tu foto debe pesar menos de 10 MB', { status: 413, code: 'image_too_large' }) : e);
    next();
  }), h(async (req) => {
    const f = req.file;
    if (!f) throw bad('No llegó ninguna imagen', 'no_file');
    const mime = storage.sniffMime(storage.pathOf(f.filename), f.mimetype);
    if (!/^image\/(png|jpeg|gif|webp)$/.test(mime)) { discard(f); throw bad('Sube una imagen JPG, PNG, GIF o WebP', 'unsupported_image_type'); }
    const row = await storage.createFile({ disk: f.filename, name: f.originalname || 'foto', size: f.size, mime, userId: req.user.id, kind: 'avatar' });
    if (row.width && row.height && (row.width < 32 || row.height < 32)) {
      await db.run('DELETE FROM files WHERE id = ?', [row.id]); storage.remove(row.disk);
      throw bad('La imagen es demasiado pequeña (mínimo 32 × 32 píxeles)', 'image_too_small');
    }
    await setAvatar(req.user, row.id);
    const me = await access.getUser(req.user.id);
    return { ok: true, avatarUrl: `/files/${row.id}`, me: views.publicUser(me, me) };
  }));
  app.delete('/api/profile/photo', auth.requireAuth, h(async (req) => {
    if (req.user.avatar_file_id) await setAvatar(req.user, null);
    const me = await access.getUser(req.user.id);
    return { ok: true, me: views.publicUser(me, me) };
  }));

  // ---------- custom profile field definitions ----------
  // Everyone signed in can read the definitions (the profile editor needs them).
  // Hidden fields are listed too: each person edits their own hidden answers ("Oculto en tu perfil").
  app.get('/api/profile-fields', auth.requireAuth, h(async () => ({ fields: await listFields() })));

  function readFieldDef(b, existing) {
    const label = cleanLine(b.label ?? existing?.label, 64);
    if (!label) throw bad('Escribe el nombre del campo', 'bad_field');
    const type = existing ? existing.type : String(b.type || 'text');
    if (!FIELD_TYPES.includes(type)) throw bad('Tipo de campo inválido', 'bad_field');
    if (existing && b.type !== undefined && b.type !== existing.type) throw bad('No se puede cambiar el tipo de un campo; crea uno nuevo', 'type_locked');
    let options = existing ? existing.options : [];
    if (type === 'options' && b.options !== undefined) {
      if (!Array.isArray(b.options)) throw bad('Opciones inválidas', 'bad_field');
      const prev = new Map(options.map((o) => [o.label.toLowerCase(), o.id]));
      options = b.options.map((o) => {
        const lbl = cleanLine(typeof o === 'string' ? o : o && o.label, 64);
        const id = (o && typeof o === 'object' && /^opt_[a-z0-9]+$/.test(String(o.id || ''))) ? o.id : (prev.get(lbl.toLowerCase()) || util.newId('opt'));
        return { id, label: lbl };
      }).filter((o) => o.label).slice(0, 100);
      if (!options.length) throw bad('Agrega al menos una opción', 'bad_field');
    }
    if (type === 'options' && !options.length) throw bad('Agrega al menos una opción', 'bad_field');
    return {
      label, type, options, hint: cleanLine(b.hint ?? existing?.hint, 150),
      editable_by_member: b.editableByMember === undefined ? (existing ? existing.editableByMember : true) : !!b.editableByMember,
      hidden: b.hidden === undefined ? (existing ? existing.hidden : false) : !!b.hidden,
    };
  }
  const fieldsChanged = async () => rt.toAll('profile:fields', { fields: await listFields() });
  const findField = async (id) => (await listFields()).find((f) => f.id === id);

  app.post('/api/admin/profile-fields', auth.requireAdmin, h(async (req) => {
    const d = readFieldDef(req.body || {});
    const id = util.newId('pfd');
    await db.tx(async () => {
      if ((await db.get('SELECT COUNT(*) AS n FROM profile_fields')).n >= 50) throw bad('Máximo 50 campos personalizados', 'limit');
      const pos = ((await db.get('SELECT MAX(position) AS p FROM profile_fields')).p ?? -1) + 1;
      await db.run(`INSERT INTO profile_fields (id, label, hint, type, options, position, editable_by_member, hidden, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, d.label, d.hint, d.type, JSON.stringify(d.options), pos, d.editable_by_member ? 1 : 0, d.hidden ? 1 : 0, Date.now()]);
    });
    await audit(req.user.id, 'profile_field.created', { fieldId: id, label: d.label, type: d.type });
    await fieldsChanged();
    return { ok: true, field: await findField(id) };
  }));

  app.patch('/api/admin/profile-fields/:id', auth.requireAdmin, h(async (req) => {
    const cur = await findField(String(req.params.id));
    if (!cur) throw notFound('Ese campo no existe');
    const d = readFieldDef(req.body || {}, cur);
    await db.tx(async () => {
      await db.run('UPDATE profile_fields SET label = ?, hint = ?, options = ?, editable_by_member = ?, hidden = ? WHERE id = ?',
        [d.label, d.hint, JSON.stringify(d.options), d.editable_by_member ? 1 : 0, d.hidden ? 1 : 0, cur.id]);
      if (d.type === 'options') { // values pointing at removed options are cleared
        const ids = d.options.map((o) => o.id);
        await db.run('DELETE FROM profile_field_values WHERE field_id = ? AND value NOT IN (SELECT value FROM bz_each(?))', [cur.id, JSON.stringify(ids)]);
      }
    });
    await audit(req.user.id, 'profile_field.updated', { fieldId: cur.id, label: d.label });
    await fieldsChanged();
    return { ok: true, field: await findField(cur.id) };
  }));

  app.delete('/api/admin/profile-fields/:id', auth.requireAdmin, h(async (req) => {
    const cur = await findField(String(req.params.id));
    if (!cur) throw notFound('Ese campo no existe');
    await db.run('DELETE FROM profile_fields WHERE id = ?', [cur.id]);
    await audit(req.user.id, 'profile_field.deleted', { fieldId: cur.id, label: cur.label });
    await fieldsChanged();
    return { ok: true };
  }));

  app.post('/api/admin/profile-fields/reorder', auth.requireAdmin, h(async (req) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    await db.tx(async () => { for (const [i, id] of ids.entries()) await db.run('UPDATE profile_fields SET position = ? WHERE id = ?', [i, id]); });
    await fieldsChanged();
    return { ok: true, fields: await listFields() };
  }));
}

module.exports = { register, RESERVED_NAMES };
