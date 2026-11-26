// Reactions (limits, validation, usage tracking), custom emoji (upload, aliases, permissions, admin list/delete),
// frequently used emoji and emoji preferences (skin tone, one-click reactions).
//
// Reaction keys: standard emoji are stored as normalized Unicode (legacy compatible); custom emoji as ':name:'.
const fs = require('fs');
const path = require('path');

const MAX_EMOJI_BYTES = 128 * 1024;
const MAX_GIF_FRAMES = 50;
const PER_USER_REACTIONS = 23;
const NAME_RE = /^[a-z0-9_-]{1,60}$/; // same charset the client renderer matches as :shortcode:
const RESERVED = new Set(['skin-tone-1', 'skin-tone-2', 'skin-tone-3', 'skin-tone-4', 'skin-tone-5', 'skin-tone-6']);
const CUSTOM_KEY_RE = /^:([a-z0-9_+'-]{1,60}):$/;
const EMOJI_CHAR_RE = /^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|\p{Emoji_Modifier}|\u200D|\uFE0F|\u20E3)+$/u;
const EMOJI_CORE_RE = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3/u;
const VS16 = String.fromCharCode(0xfe0f);
const DEFAULT_FREQUENT = ['👍', '✅', '👀', '🙌', '😂', '❤️', '🙏', '🎉', '🔥', '💯', '🙂', '👏', '🚀', '💪', '🤔', '👌', '👋', '✨'];
const DEFAULT_ONE_CLICK = { enabled: true, mode: 'custom', emoji: ['✅', '👀', '🙌'] };

// Same normalization as the client (public/js/core/emoji.js): drop VS16 after default-emoji-presentation chars.
const normalizeEmoji = (s) => String(s || '').replace(/(\p{Emoji_Presentation})\uFE0F/gu, '$1');

let standardCache = null;
function standardShortcodes() {
  if (standardCache) return standardCache;
  try {
    const file = path.join(__dirname, '..', '..', '..', 'public', 'vendor', 'emoji', 'shortcodes.json');
    const map = JSON.parse(fs.readFileSync(file, 'utf8'));
    standardCache = new Map(Object.entries(map).map(([k, v]) => [k.toLowerCase(), normalizeEmoji(v)]));
  } catch { standardCache = new Map(); }
  return standardCache;
}

// Count GIF frames by walking its blocks. Returns -1 for malformed files.
function gifFrames(buf) {
  if (buf.length < 13 || buf.toString('ascii', 0, 3) !== 'GIF') return -1;
  let i = 13;
  const flags = buf[10];
  if (flags & 0x80) i += 3 * (1 << ((flags & 7) + 1));
  let frames = 0;
  const skipSubBlocks = () => { while (i < buf.length && buf[i] !== 0) i += buf[i] + 1; i++; };
  while (i < buf.length) {
    const b = buf[i];
    if (b === 0x3b) return frames;
    if (b === 0x21) { i += 2; skipSubBlocks(); continue; }
    if (b === 0x2c) {
      frames++;
      if (frames > 1000) return frames;
      const f = buf[i + 9];
      i += 10;
      if (f & 0x80) i += 3 * (1 << ((f & 7) + 1));
      i++; // LZW minimum code size
      skipSubBlocks();
      continue;
    }
    return frames || -1;
  }
  return frames || -1;
}

module.exports = function emojiModule(ctx) {
  const { db, access, rt, bus, views, messages, storage, audit, util } = ctx;
  const err = (msg, code, status = 400) => new util.AppError(msg, { status, code });

  // ---------- custom emoji catalog ----------
  const live = (name) => db.get('SELECT * FROM custom_emoji WHERE name = ? AND deleted_at IS NULL', [name]);
  const byId = (id) => db.get('SELECT * FROM custom_emoji WHERE id = ?', [id]);

  // target: the custom emoji an alias points to (row or null) — looked up by the caller.
  function dto(row, viewer, target) {
    const img = row.file_id || (target && !target.deleted_at ? target.file_id : null);
    const out = {
      id: row.id,
      name: row.name,
      url: img ? `/files/${img}` : null,
      unicode: row.alias_unicode || null,
      aliasOf: target ? target.name : (row.alias_unicode ? row.alias_unicode : null),
      isAlias: !!(row.alias_custom || row.alias_unicode),
      createdAt: row.created_at,
    };
    if (viewer && !access.isGuest(viewer)) {
      out.userId = row.user_id;
      out.canDelete = canDelete(viewer, row);
    }
    return out;
  }
  const dtoOf = async (row, viewer) => dto(row, viewer, row.alias_custom ? await byId(row.alias_custom) : null);

  const listRows = () => db.all('SELECT * FROM custom_emoji WHERE deleted_at IS NULL ORDER BY name');
  async function catalog(viewer) {
    const rows = await listRows();
    const targets = new Map();
    const ids = [...new Set(rows.map((r) => r.alias_custom).filter(Boolean))];
    if (ids.length) for (const t of await db.all('SELECT * FROM custom_emoji WHERE id IN (SELECT value FROM bz_each(?))', [JSON.stringify(ids)])) targets.set(t.id, t);
    return rows.map((r) => dto(r, viewer, r.alias_custom ? targets.get(r.alias_custom) || null : null));
  }

  const addPolicy = async () => {
    const p = await db.getSetting('emoji.addPolicy', 'everyone');
    return p === 'admins' ? 'admins' : 'everyone';
  };
  const canAdd = async (user) => !!user && !access.isGuest(user) && !user.is_bot && ((await addPolicy()) === 'everyone' || access.isAdmin(user));
  const canDelete = (user, row) => !!user && !access.isGuest(user) && (access.isAdmin(user) || row.user_id === user.id);

  async function checkName(raw) {
    const name = String(raw || '').normalize('NFC').trim().toLowerCase().replace(/^:+|:+$/g, '');
    if (!name) throw err('Escribe un nombre para el emoji', 'emoji_name_required');
    if (!NAME_RE.test(name) || name.includes('::') || RESERVED.has(name)) {
      throw err('Los nombres solo pueden tener letras minúsculas sin tildes, números, guiones y guiones bajos (máximo 60)', 'emoji_name_invalid');
    }
    if (standardShortcodes().has(name)) throw err('Ese nombre ya lo usa un emoji estándar', 'emoji_name_standard');
    if (await live(name)) throw err('Ese nombre ya está en uso', 'emoji_name_taken');
    return name;
  }
  // Insert a custom emoji row; the name check is repeated under the write lock (two uploads with the same name).
  async function insertEmoji(cols, values) {
    await db.tx(async () => {
      if (await live(values[1])) throw err('Ese nombre ya está en uso', 'emoji_name_taken');
      await db.run(`INSERT INTO custom_emoji (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, values);
    });
  }

  // Resolve ':name:' (custom or alias) / unicode / standard shortcode to the stored reaction key. null = unknown.
  async function resolveKey(input) {
    const s = String(input || '').trim();
    const m = CUSTOM_KEY_RE.exec(s.toLowerCase());
    if (m) {
      const row = await live(m[1]);
      if (row) {
        if (row.alias_unicode) return row.alias_unicode;
        if (row.alias_custom) { const t = await byId(row.alias_custom); return t && !t.deleted_at ? `:${t.name}:` : null; }
        return `:${row.name}:`;
      }
      const std = standardShortcodes().get(m[1]);
      return std || null;
    }
    // A lone text-default pictograph (e.g. U+2764) gets VS16 so it matches the picker's fully-qualified form.
    const u = normalizeEmoji(s).replace(/^(\p{Extended_Pictographic})$/u, (c) => (/\p{Emoji_Presentation}/u.test(c) ? c : c + VS16));
    if (u.length <= 48 && EMOJI_CHAR_RE.test(u) && EMOJI_CORE_RE.test(u)) return u;
    return null;
  }

  async function broadcastAdded(row) {
    const view = await dtoOf(row, null);
    rt.toWorkspaceMembers('emoji:added', { emoji: view });
    await guestsEmit('emoji:added', { emoji: view });
  }
  // Guests are not in the 'ws' room: send catalog changes to their own rooms (catalog holds no private data).
  async function guestsEmit(ev, payload) {
    const ids = (await db.all("SELECT id FROM users WHERE role = 'guest' AND deactivated = 0")).map((r) => r.id);
    if (ids.length) rt.toUsers(ids, ev, payload);
  }

  async function createImage(user, { disk, name, originalName, size, mime }) {
    let fileRow = null;
    try {
      if (!(await canAdd(user))) throw err(access.isGuest(user) ? 'Los invitados no pueden añadir emojis' : 'Solo los administradores pueden añadir emojis personalizados', 'forbidden', 403);
      const full = storage.pathOf(disk);
      const real = storage.sniffMime(full, mime);
      if (!['image/png', 'image/gif', 'image/jpeg'].includes(real)) throw err('Usa una imagen PNG, GIF o JPG', 'emoji_file_type');
      const bytes = fs.statSync(full).size;
      if (bytes > MAX_EMOJI_BYTES) throw err('La imagen debe pesar menos de 128 KB', 'emoji_too_large');
      if (real === 'image/gif') {
        const frames = gifFrames(fs.readFileSync(full));
        if (frames < 1) throw err('No pudimos leer ese GIF', 'emoji_file_type');
        if (frames > MAX_GIF_FRAMES) throw err('Los GIF pueden tener máximo 50 cuadros', 'emoji_too_many_frames');
      }
      const clean = await checkName(name || String(originalName || '').replace(/\.[a-z0-9]+$/i, '').toLowerCase().replace(/\s+/g, '-').normalize('NFD').replace(/[^a-z0-9_-]/g, '').slice(0, 60));
      fileRow = await storage.createFile({ disk, name: `${clean}${real === 'image/gif' ? '.gif' : real === 'image/png' ? '.png' : '.jpg'}`, size: bytes, mime: real, userId: user.id, kind: 'emoji' });
      const id = util.newId('emj');
      await insertEmoji(['id', 'name', 'file_id', 'user_id', 'created_at'], [id, clean, fileRow.id, user.id, Date.now()]);
      const row = await byId(id);
      if (audit.audit) await audit.audit(user.id, 'emoji.add', { id, name: clean });
      await broadcastAdded(row);
      await bus.emit('emoji.changed', { subtype: 'add', names: [clean], emojiIds: [id], userId: user.id });
      return dtoOf(row, user);
    } catch (e) {
      if (fileRow) await db.run('DELETE FROM files WHERE id = ?', [fileRow.id]);
      storage.remove(disk);
      throw e;
    }
  }

  async function createAlias(user, { name, target }) {
    if (!(await canAdd(user))) throw err(access.isGuest(user) ? 'Los invitados no pueden añadir emojis' : 'Solo los administradores pueden añadir emojis personalizados', 'forbidden', 403);
    const clean = await checkName(name);
    const key = await resolveKey(target);
    if (!key) throw err('Elige un emoji válido para el alias', 'emoji_alias_target');
    let aliasCustom = null; let aliasUnicode = null;
    const m = CUSTOM_KEY_RE.exec(key);
    if (m) { const t = await live(m[1]); if (!t) throw err('Elige un emoji válido para el alias', 'emoji_alias_target'); aliasCustom = t.id; } else aliasUnicode = key;
    const id = util.newId('emj');
    await insertEmoji(['id', 'name', 'alias_custom', 'alias_unicode', 'user_id', 'created_at'], [id, clean, aliasCustom, aliasUnicode, user.id, Date.now()]);
    const row = await byId(id);
    if (audit.audit) await audit.audit(user.id, 'emoji.alias', { id, name: clean, target: key });
    await broadcastAdded(row);
    await bus.emit('emoji.changed', { subtype: 'add', names: [clean], emojiIds: [id], userId: user.id });
    return dtoOf(row, user);
  }

  async function remove(user, id) {
    const row = await byId(String(id || ''));
    if (!row || row.deleted_at) throw err('Ese emoji no existe', 'not_found', 404);
    if (!canDelete(user, row)) throw err(access.isGuest(user) ? 'Los invitados no pueden eliminar emojis' : 'Solo puedes eliminar los emojis que agregaste', 'forbidden', 403);
    const now = Date.now();
    const affected = [row, ...(await db.all('SELECT * FROM custom_emoji WHERE alias_custom = ? AND deleted_at IS NULL', [row.id]))];
    const fileIds = affected.map((r) => r.file_id).filter(Boolean);
    const files = fileIds.length ? await db.all('SELECT id, disk FROM files WHERE id IN (SELECT value FROM bz_each(?))', [JSON.stringify(fileIds)]) : [];
    await db.tx(async () => {
      for (const r of affected) await db.run('UPDATE custom_emoji SET deleted_at = ? WHERE id = ?', [now, r.id]);
      for (const f of files) await db.run('DELETE FROM files WHERE id = ?', [f.id]);
    });
    for (const f of files) storage.remove(f.disk);
    const payload = { ids: affected.map((r) => r.id), names: affected.map((r) => r.name) };
    rt.toWorkspaceMembers('emoji:removed', payload);
    await guestsEmit('emoji:removed', payload);
    if (audit.audit) await audit.audit(user.id, 'emoji.remove', { id: row.id, name: row.name });
    await bus.emit('emoji.changed', { subtype: 'remove', ...payload, userId: user.id });
    return payload;
  }

  async function setPolicy(user, policy) {
    if (!access.isAdmin(user)) throw err('Solo los administradores pueden cambiar este ajuste', 'forbidden', 403);
    const p = policy === 'admins' ? 'admins' : policy === 'everyone' ? 'everyone' : null;
    if (!p) throw err('Opción inválida', 'bad_request');
    await db.setSetting('emoji.addPolicy', p);
    if (audit.audit) await audit.audit(user.id, 'emoji.policy', { addPolicy: p });
    rt.toWorkspaceMembers('emoji:settings', { addPolicy: p });
    return { addPolicy: p };
  }

  // ---------- usage + preferences ----------
  async function recordUsage(userId, keys) {
    const now = Date.now();
    for (const k of [...new Set(keys)].slice(0, 10)) {
      await db.run(`INSERT INTO emoji_usage (user_id, emoji, uses, last_used_at) VALUES (?, ?, 1, ?)
        ON CONFLICT (user_id, emoji) DO UPDATE SET uses = emoji_usage.uses + 1, last_used_at = excluded.last_used_at`, [userId, k, now]);
    }
  }

  // Score = uses × 0.5^(days since last use / 14). Filled with Slack's defaults up to 18.
  async function frequent(userId, n = 18) {
    const now = Date.now();
    const rows = await db.all('SELECT emoji, uses, last_used_at FROM emoji_usage WHERE user_id = ? ORDER BY last_used_at DESC LIMIT 200', [userId]);
    const names = [...new Set(rows.map((r) => CUSTOM_KEY_RE.exec(r.emoji)).filter(Boolean).map((m) => m[1]))];
    const liveNames = new Set(names.length ? (await db.all('SELECT name FROM custom_emoji WHERE deleted_at IS NULL AND name IN (SELECT value FROM bz_each(?))', [JSON.stringify(names)])).map((r) => r.name) : []);
    const scored = rows.map((r) => ({ k: r.emoji, s: r.uses * 0.5 ** ((now - r.last_used_at) / 86400000 / 14) }))
      .filter((r) => { const m = CUSTOM_KEY_RE.exec(r.k); return !m || liveNames.has(m[1]); })
      .sort((a, b) => b.s - a.s).map((r) => r.k);
    const out = [...new Set([...scored, ...DEFAULT_FREQUENT])];
    return out.slice(0, n);
  }

  async function getPrefs(userId) {
    const r = await db.get('SELECT * FROM emoji_prefs WHERE user_id = ?', [userId]);
    let oneClick = DEFAULT_ONE_CLICK;
    if (r && r.one_click) { oneClick = { ...DEFAULT_ONE_CLICK, ...util.parseJson(r.one_click, {}) }; }
    return { skinTone: r ? r.skin_tone : 1, oneClick };
  }

  async function setPrefs(user, { skinTone, oneClick }) {
    const cur = await getPrefs(user.id);
    let tone = cur.skinTone;
    if (skinTone !== undefined) {
      tone = Number(skinTone);
      if (!Number.isInteger(tone) || tone < 1 || tone > 6) throw err('Tono de piel inválido', 'bad_request');
    }
    let oc = cur.oneClick;
    if (oneClick !== undefined) {
      if (!util.isObj(oneClick)) throw err('Preferencia inválida', 'bad_request');
      const list = Array.isArray(oneClick.emoji) ? await Promise.all(oneClick.emoji.slice(0, 3).map((k) => resolveKey(k))) : oc.emoji;
      if (list.some((k) => !k)) throw err('Elige emojis válidos', 'bad_request');
      oc = { enabled: oneClick.enabled === undefined ? oc.enabled : !!oneClick.enabled, mode: oneClick.mode === 'frequent' ? 'frequent' : 'custom', emoji: list };
    }
    await db.run(`INSERT INTO emoji_prefs (user_id, skin_tone, one_click, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (user_id) DO UPDATE SET skin_tone = excluded.skin_tone, one_click = excluded.one_click, updated_at = excluded.updated_at`,
    [user.id, tone, JSON.stringify(oc), Date.now()]);
    const prefs = await getPrefs(user.id);
    rt.toUser(user.id, 'emoji:prefs', prefs);
    return prefs;
  }

  // ---------- reactions ----------
  async function loadMessageForReaction(user, id) {
    const m = await db.get('SELECT id, channel_id, deleted FROM messages WHERE id = ?', [String(id || '')]);
    const ch = m && await access.getChannel(m.channel_id);
    if (!m || !ch || !(await access.canSeeChannel(user, ch))) throw err('Ese mensaje no existe', 'not_found', 404);
    if (!(await access.isMember(user, ch))) throw err('Únete al canal para reaccionar', 'not_member', 403);
    if (ch.archived) throw err('Canal archivado', 'archived', 403);
    if (m.deleted) throw err('Ese mensaje fue eliminado', 'deleted');
    return { m, ch };
  }

  // mode: 'toggle' | 'add' | 'remove'
  async function react(user, { id, emoji }, mode = 'toggle') {
    const { m } = await loadMessageForReaction(user, id);
    const raw = normalizeEmoji(String(emoji || '').trim());
    const had = raw && await db.get('SELECT emoji FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?', [m.id, user.id, raw]);
    if (had) {
      if (mode === 'add') return { ok: true, added: false, emoji: raw };
      await messages.toggleReaction(user, { id: m.id, emoji: raw });
      return { ok: true, added: false, emoji: raw };
    }
    if (mode === 'remove') return { ok: true, added: false, emoji: raw };
    const key = await resolveKey(raw);
    if (!key) throw err('Ese emoji no existe', 'bad_emoji');
    if (await db.get('SELECT 1 AS x FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?', [m.id, user.id, key])) {
      if (mode === 'add') return { ok: true, added: false, emoji: key };
      await messages.toggleReaction(user, { id: m.id, emoji: key });
      return { ok: true, added: false, emoji: key };
    }
    const { n: mine } = await db.get('SELECT COUNT(*) AS n FROM reactions WHERE message_id = ? AND user_id = ?', [m.id, user.id]);
    if (mine >= PER_USER_REACTIONS) throw err('Puedes añadir hasta 23 reacciones a un mensaje', 'too_many_reactions_user');
    const { n: distinct } = await db.get('SELECT COUNT(DISTINCT emoji) AS n FROM reactions WHERE message_id = ?', [m.id]);
    if (distinct >= 50 && !(await db.get('SELECT 1 AS x FROM reactions WHERE message_id = ? AND emoji = ?', [m.id, key]))) {
      throw err('Este mensaje alcanzó el máximo de 50 reacciones diferentes', 'too_many_reactions_message');
    }
    await messages.toggleReaction(user, { id: m.id, emoji: key });
    await recordUsage(user.id, [key]);
    return { ok: true, added: true, emoji: key };
  }

  // Emoji used in sent messages feed "Frecuentes": :custom:/:standard: shortcodes and Unicode emoji (max 10).
  const SHORTCODE_RE = /:([a-z0-9_+'-]{1,60}):/giu;
  const UNICODE_RE = /(?:\p{Regional_Indicator}{2}|[#*0-9]️?⃣|\p{Extended_Pictographic}(?:️|\p{Emoji_Modifier})?(?:‍\p{Extended_Pictographic}(?:️|\p{Emoji_Modifier})?)*)/gu;
  bus.on('message.created', async ({ message, user }) => {
    if (!message || !user || user.is_bot || message.system || !message.text) return;
    const text = String(message.text).replace(/```[\s\S]*?```|`[^`]*`/g, '').slice(0, 4000);
    const keys = [];
    for (const m of text.matchAll(SHORTCODE_RE)) { const k = await resolveKey(`:${m[1]}:`); if (k) keys.push(k); if (keys.length >= 10) break; }
    for (const m of text.matchAll(UNICODE_RE)) { if (keys.length >= 10) break; keys.push(normalizeEmoji(m[0])); }
    if (keys.length) await recordUsage(user.id, keys);
  });

  // Custom emoji images are workspace-wide (like avatars): any signed-in, active user may load them.
  access.registerFileRule('emoji', (user) => access.isActive(user));

  async function bootstrap(user, payload) {
    payload.emoji = {
      custom: await catalog(user), addPolicy: await addPolicy(), canAdd: await canAdd(user), frequent: await frequent(user.id), prefs: await getPrefs(user.id),
    };
  }

  void views;
  return {
    catalog, addPolicy, canAdd, createImage, createAlias, remove, setPolicy, frequent, getPrefs, setPrefs, react, resolveKey, bootstrap,
    MAX_EMOJI_BYTES, gifFrames, normalizeEmoji,
  };
};
module.exports.gifFrames = gifFrames;
module.exports.normalizeEmoji = normalizeEmoji;
