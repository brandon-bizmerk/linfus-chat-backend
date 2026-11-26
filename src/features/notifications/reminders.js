// Recordatorios: /recordar (/remind) for me, @persona or #canal, "Recordarme sobre esto" on a message, recurring
// reminders, list / completar / posponer / eliminar. Delivered as a DM from "Bizmerk Bot" (or posted in the channel).
// Everything that touches the database (and the jobs that deliver reminders) is async.
const tp = require('./timeparse');
const tzu = require('./tz');

const MAX_PENDING = 300;
const MAX_TEXT = 1000;

function createReminders({ ctx, prefs }) {
  const { db, access, bots, conversations, util, rt, views, jobs, messages } = ctx;
  const { AppError } = util;
  const err = (msg, code = 'bad_request', status = 400) => new AppError(msg, { status, code });

  const bot = async () => (await bots.byKey('bizmerk')) || await bots.ensure('bizmerk', { name: 'Bizmerk Bot', title: 'Recordatorios y avisos del espacio de trabajo' });
  const getRow = (id) => db.get('SELECT * FROM reminders WHERE id = ?', [String(id || '')]);

  // ------------------------------------------------------------------ views
  function view(r, viewer) {
    return {
      id: r.id,
      creatorId: r.creator_id,
      targetType: r.target_type,
      targetId: r.target_id,
      text: r.text,
      messageId: r.message_id || null,
      messageChannelId: r.message_id ? r.message_channel_id : null,
      at: r.remind_at,
      recurrence: util.parseJson(r.recurrence, null),
      recurring: !!r.recurrence,
      status: r.status,
      deliveredAt: r.delivered_at || null,
      completedAt: r.completed_at || null,
      createdAt: r.created_at,
      mine: r.creator_id === viewer.id,
      forMe: r.target_type === 'user' && r.target_id === viewer.id,
    };
  }

  // Reminders the person set (for anyone) + reminders others set for them. Completed ones for 30 days.
  async function listFor(user) {
    const cut = Date.now() - 30 * 86400e3;
    const rows = await db.all(`SELECT * FROM reminders WHERE (creator_id = ? OR (target_type = 'user' AND target_id = ?))
      AND (status <> 'completed' OR completed_at > ?) ORDER BY remind_at, id LIMIT 500`, [user.id, user.id, cut]);
    return rows.filter((r) => r.target_type !== 'channel' || r.creator_id === user.id).map((r) => view(r, user));
  }
  async function changed(...userIds) {
    for (const id of new Set(userIds.filter(Boolean))) {
      const u = await access.getUser(id);
      if (u) rt.toUser(id, 'reminders:changed', { reminders: await listFor(u) });
    }
  }

  // ------------------------------------------------------------------ create
  async function resolveTarget(user, { targetType, targetId }) {
    if (!targetType || targetType === 'me' || (targetType === 'user' && (!targetId || targetId === user.id))) return { type: 'user', id: user.id };
    if (targetType === 'user') {
      const t = await access.getUser(String(targetId));
      if (!t || t.is_bot || !access.isActive(t) || !(await access.canDM(user, [t.id]))) throw err('No puedes crear recordatorios para esa persona', 'bad_target', 403);
      return { type: 'user', id: t.id };
    }
    if (targetType === 'channel') {
      const ch = await access.getChannel(String(targetId));
      if (!ch || !(await access.canSeeChannel(user, ch)) || !(await access.isMember(user, ch))) throw err('Solo puedes crear recordatorios en canales de los que eres miembro', 'bad_target', 403);
      if (ch.type === 'dm' || ch.type === 'group') throw err('Para una conversación privada, crea el recordatorio para ti o para una persona', 'bad_target');
      if (!(await access.canPost(user, ch))) throw err('No puedes publicar en ese canal', 'bad_target', 403);
      return { type: 'channel', id: ch.id };
    }
    throw err('Destino del recordatorio inválido', 'bad_target');
  }

  // Bizmerk Bot posts channel reminders as a trusted message, so the creator's own message rules (guest read-only
  // channels, @channel / @here policy, group mentions…) are checked here, at creation and again at delivery.
  async function channelRules(user, channel, text) {
    await messages.runValidators({ user, channel, text: `Recordatorio: ${text}`, parent: null, files: [], blocks: null, edit: false });
  }

  function formatWhen(at, tz) {
    try {
      return new Intl.DateTimeFormat('es', { weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit', timeZone: tz }).format(new Date(at));
    } catch { return new Date(at).toISOString(); }
  }

  async function create(user, { text = '', at, recurrence = null, targetType, targetId, messageId = null, tz: tzHint } = {}) {
    const target = await resolveTarget(user, { targetType, targetId });
    const cleanText = String(text || '').replace(/\u0000/g, '').trim().slice(0, MAX_TEXT);
    let msgChannelId = null;
    if (messageId) {
      const m = await db.get('SELECT id, channel_id, deleted FROM messages WHERE id = ?', [String(messageId)]);
      if (!m || m.deleted || !(await access.canSeeChannel(user, m.channel_id))) throw err('Ese mensaje no existe o no tienes acceso', 'not_found', 404);
      if (target.type !== 'user' || target.id !== user.id) throw err('Los recordatorios sobre un mensaje son solo para ti', 'bad_target');
      msgChannelId = m.channel_id;
    } else if (!cleanText) throw err('Escribe sobre qué quieres que te recuerde', 'empty');
    if (target.type === 'channel') await channelRules(user, await access.getChannel(target.id), cleanText);
    const tz = await prefs.tzOf(user.id, tzHint);
    const rec = recurrence ? tp.cleanRecurrence(recurrence) : null;
    if (recurrence && !rec) throw err('Repetición inválida', 'bad_recurrence');
    let when = Number(at);
    if (rec) when = tp.nextOccurrence(rec, Date.now(), tz);
    const now = Date.now();
    if (!Number.isFinite(when) || when < now - 60e3) throw err('Elige una fecha y hora en el futuro', 'past');
    if (when > now + 5 * 365 * 86400e3) throw err('Esa fecha está demasiado lejos', 'too_far');
    when = Math.max(Math.floor(when), now + 1000);
    const id = util.newId('rem');
    // count + insert + job in one transaction (the per-person limit holds with parallel requests)
    await db.tx(async () => {
      const pending = (await db.get("SELECT COUNT(*) AS n FROM reminders WHERE creator_id = ? AND status = 'pending'", [user.id])).n;
      if (pending >= MAX_PENDING) throw err(`Tienes demasiados recordatorios pendientes (máximo ${MAX_PENDING})`, 'too_many');
      await db.run(`INSERT INTO reminders (id, creator_id, target_type, target_id, text, message_id, message_channel_id, remind_at, recurrence, tz, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      [id, user.id, target.type, target.id, cleanText, messageId ? String(messageId) : null, msgChannelId, when, rec ? JSON.stringify(rec) : null, tz, now]);
      await jobs.schedule('reminder.due', when, { id, at: when }, { dedupeKey: `rem:${id}` });
    });
    // Someone set a reminder for another person: tell them now (like Slack).
    if (target.type === 'user' && target.id !== user.id) {
      const t = await access.getUser(target.id);
      const whenTxt = rec ? describeRecurrence(rec) : formatWhen(when, await prefs.tzOf(t.id));
      await postToUser(t, `<@${user.id}> configuró un recordatorio para ti: «${cleanText}» — ${whenTxt}.`, 'reminder_set');
    }
    await changed(user.id, target.type === 'user' ? target.id : null);
    return view(await getRow(id), user);
  }

  const DAY_NAMES = ['domingos', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábados'];
  function describeRecurrence(rec) {
    const hm = `${rec.h}:${String(rec.mi).padStart(2, '0')}`;
    if (rec.freq === 'daily') return `todos los días a las ${hm}`;
    if (rec.freq === 'weekly') {
      if (rec.days.join() === '1,2,3,4,5') return `entre semana a las ${hm}`;
      const names = rec.days.map((d) => DAY_NAMES[d]);
      return `los ${names.length > 1 ? `${names.slice(0, -1).join(', ')} y ${names[names.length - 1]}` : names[0]} a las ${hm}`;
    }
    if (rec.freq === 'monthly') return `el día ${rec.dom} de cada mes a las ${hm}`;
    return `cada año el ${rec.dom}/${rec.month} a las ${hm}`;
  }

  // ------------------------------------------------------------------ /recordar command
  async function findUserByName(user, raw) {
    const name = raw.replace(/^@/, '').trim().toLocaleLowerCase('es');
    if (!name) return null;
    const flat = (v) => String(v || '').toLocaleLowerCase('es');
    const rows = access.isGuest(user)
      ? await db.all(`SELECT ${access.USER_COLS} FROM users WHERE id IN (SELECT value FROM bz_each(?))`, [JSON.stringify(await access.visibleUserIds(user))])
      : await db.all(`SELECT ${access.USER_COLS} FROM users`);
    const ok = rows.filter((u) => !u.is_bot && !u.deactivated && [u.display_name, u.name, flat(u.name).replace(/\s+/g, ''), flat(u.display_name).replace(/\s+/g, ''),
      String(u.email || '').split('@')[0]].some((v) => v && flat(v) === name));
    return ok.length === 1 ? ok[0] : null;
  }
  async function findChannelByName(user, raw) {
    const name = raw.replace(/^#/, '').trim().toLowerCase();
    const ch = await db.get("SELECT * FROM channels WHERE name = ? AND type IN ('public','private')", [name]);
    return ch && await access.canSeeChannel(user, ch) ? ch : null;
  }

  const PARSE_ERRORS = {
    no_time: 'No entendí cuándo. Prueba con «en 20 minutos», «mañana a las 9», «el viernes a las 3pm» o «cada lunes».',
    past: 'Esa hora ya pasó. Elige una fecha y hora en el futuro.',
    too_far: 'Esa fecha está demasiado lejos.',
    bad_time: 'Esa fecha no existe. Revisa el día y el mes.',
  };

  // reminder:command {text, tz} — the text after /recordar or /remind.
  async function command(user, { text, tz: tzHint }) {
    let s = String(text || '').replace(/\u0000/g, '').trim().slice(0, 2000);
    if (!s || /^(help|ayuda|\?)$/i.test(s)) return { help: true };
    if (/^(list|lista|listar|ver)$/i.test(s)) return { list: await listFor(user) };
    let targetType = 'me'; let targetId = null;
    let m;
    if ((m = /^(?:a\s+)?(me|mí|myself)(?=\s|$)\s*/iu.exec(s))) { s = s.slice(m[0].length); } else if ((m = /^(?:a\s+)?<@((?:usr|bot)_[a-z0-9]+)(?:\|[^>]*)?>\s*/i.exec(s))) {
      targetType = 'user'; targetId = m[1]; s = s.slice(m[0].length);
    } else if ((m = /^<#(cnv_[a-z0-9]+)(?:\|[^>]*)?>\s*/i.exec(s))) {
      targetType = 'channel'; targetId = m[1]; s = s.slice(m[0].length);
    } else if ((m = /^(?:a\s+)?@([\p{L}\p{N}._-]+)/iu.exec(s))) {
      // "@ana" or "@Ana Pérez": try two words first, then one.
      let rest = s.slice(m[0].length);
      let u = null;
      const second = /^\s+([\p{L}\p{N}._-]+)/u.exec(rest);
      if (second) { u = await findUserByName(user, `${m[1]} ${second[1]}`); if (u) rest = rest.slice(second[0].length); }
      if (!u) u = await findUserByName(user, m[1]);
      if (!u) throw err(`No encontré a @${m[1]}. Menciona a la persona con @ y elígela de la lista.`, 'bad_target');
      targetType = 'user'; targetId = u.id; s = rest.trim();
    } else if ((m = /^#([\p{L}\p{N}_-]+)\s*/iu.exec(s))) {
      const ch = await findChannelByName(user, m[1]);
      if (!ch) throw err(`No encontré el canal #${m[1]} o no eres miembro.`, 'bad_target');
      targetType = 'channel'; targetId = ch.id; s = s.slice(m[0].length);
    }
    if (targetType === 'user' && targetId === user.id) targetType = 'me';
    const tz = await prefs.tzOf(user.id, tzHint);
    const parsed = tp.parseWhen(s, { now: Date.now(), tz });
    if (parsed.error) throw err(PARSE_ERRORS[parsed.error] || PARSE_ERRORS.no_time, `when_${parsed.error}`);
    if (!parsed.what) throw err('Escribe sobre qué quieres que te recuerde. Ejemplo: /recordar me llamar a Juan mañana a las 9', 'empty');
    const reminder = await create(user, { text: parsed.what, at: parsed.at, recurrence: parsed.recurrence, targetType, targetId, tz });
    return { ok: true, reminder, when: reminder.recurrence ? describeRecurrence(reminder.recurrence) : formatWhen(reminder.at, tz) };
  }

  // ------------------------------------------------------------------ actions
  async function load(user, id, { manage = true } = {}) {
    const r = await getRow(id);
    const allowed = r && (r.creator_id === user.id || (r.target_type === 'user' && r.target_id === user.id));
    if (!allowed) throw err('Ese recordatorio no existe', 'not_found', 404);
    if (manage && r.target_type === 'channel' && r.creator_id !== user.id) throw err('Ese recordatorio no existe', 'not_found', 404);
    return r;
  }
  async function refreshDelivered(r) {
    if (!r || !r.delivered_message_id) return;
    const m = await db.get('SELECT * FROM messages WHERE id = ?', [r.delivered_message_id]);
    if (m) rt.toChannel(m.channel_id, 'message:updated', await views.msgView(m));
  }

  async function complete(user, id) {
    const r = await load(user, id);
    if (r.recurrence && r.status === 'pending') {
      // Recurring: "completar" only acknowledges the last delivery; it keeps repeating.
      await db.run('UPDATE reminders SET completed_at = ? WHERE id = ?', [Date.now(), r.id]);
    } else {
      await db.run("UPDATE reminders SET status = 'completed', completed_at = ? WHERE id = ?", [Date.now(), r.id]);
      await jobs.cancel(`rem:${r.id}`);
    }
    await refreshDelivered(await getRow(r.id));
    await changed(r.creator_id, r.target_type === 'user' ? r.target_id : null);
    return view(await getRow(r.id), user);
  }
  async function reopen(user, id) {
    const r = await load(user, id);
    if (r.status !== 'completed') return view(r, user);
    await db.run('UPDATE reminders SET status = ?, completed_at = NULL WHERE id = ?', [r.remind_at > Date.now() ? 'pending' : 'due', r.id]);
    if (r.remind_at > Date.now()) await jobs.schedule('reminder.due', r.remind_at, { id: r.id, at: r.remind_at }, { dedupeKey: `rem:${r.id}` });
    await refreshDelivered(await getRow(r.id));
    await changed(r.creator_id, r.target_type === 'user' ? r.target_id : null);
    return view(await getRow(r.id), user);
  }

  // snooze {id, minutes | until | preset:'20m'|'1h'|'3h'|'tomorrow'|'nextweek', tz}
  async function snooze(user, { id, minutes, until, preset, tz: tzHint }) {
    const r = await load(user, id);
    let when = null;
    const now = Date.now();
    if (preset) {
      const tz = await prefs.tzOf(user.id, tzHint);
      const today = tzu.parts(now, tz);
      if (preset === 'tomorrow') when = tzu.toUtc({ ...tzu.addDays(today, 1), h: 9, mi: 0 }, tz);
      else if (preset === 'nextweek') when = tzu.toUtc({ ...tzu.addDays(today, ((8 - today.wd) % 7) || 7), h: 9, mi: 0 }, tz);
      else when = now + ({ '15m': 15, '20m': 20, '30m': 30, '1h': 60, '2h': 120, '3h': 180 }[preset] || 0) * 60e3;
      if (when <= now) throw err('Opción de posponer inválida', 'bad_snooze');
    } else if (minutes !== undefined) {
      const n = Number(minutes);
      if (!Number.isFinite(n) || n < 1 || n > 60 * 24 * 365) throw err('Tiempo inválido', 'bad_snooze');
      when = now + n * 60e3;
    } else {
      when = Number(until);
      if (!Number.isFinite(when) || when <= now) throw err('Elige una fecha y hora en el futuro', 'past');
      if (when > now + 5 * 365 * 86400e3) throw err('Esa fecha está demasiado lejos', 'too_far');
    }
    when = Math.floor(when);
    if (r.recurrence) {
      // Snoozing a recurring reminder creates a one-off copy (the series keeps its schedule).
      const copy = util.newId('rem');
      await db.tx(async () => {
        await db.run(`INSERT INTO reminders (id, creator_id, target_type, target_id, text, message_id, message_channel_id, remind_at, recurrence, tz, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'pending', ?)`, [copy, r.creator_id, r.target_type, r.target_id, r.text, r.message_id, r.message_channel_id, when, r.tz, now]);
        await jobs.schedule('reminder.due', when, { id: copy, at: when }, { dedupeKey: `rem:${copy}` });
      });
      await changed(r.creator_id, r.target_type === 'user' ? r.target_id : null);
      return view(await getRow(copy), user);
    }
    await db.tx(async () => {
      await db.run("UPDATE reminders SET remind_at = ?, status = 'pending', completed_at = NULL WHERE id = ?", [when, r.id]);
      await jobs.schedule('reminder.due', when, { id: r.id, at: when }, { dedupeKey: `rem:${r.id}` });
    });
    await refreshDelivered(await getRow(r.id));
    await changed(r.creator_id, r.target_type === 'user' ? r.target_id : null);
    return view(await getRow(r.id), user);
  }

  async function remove(user, id) {
    const r = await load(user, id);
    await db.run('DELETE FROM reminders WHERE id = ?', [r.id]);
    await jobs.cancel(`rem:${r.id}`);
    await refreshDelivered(r);
    await changed(r.creator_id, r.target_type === 'user' ? r.target_id : null);
    return { ok: true };
  }

  // ------------------------------------------------------------------ delivery
  async function postToUser(target, text, subtype = 'reminder') {
    const b = await bot();
    const { channel } = await conversations.openDm(target, [b.id]);
    return bots.post(b.id, channel.id, { text, subtype });
  }

  async function deliver(r) {
    const creator = await access.getUser(r.creator_id);
    if (!creator || !access.isActive(creator)) { await db.run("UPDATE reminders SET status = 'completed', completed_at = ? WHERE id = ?", [Date.now(), r.id]); return; }
    let msg = null;
    if (r.target_type === 'user') {
      const target = await access.getUser(r.target_id);
      if (!target || !access.isActive(target) || (target.id !== creator.id && !(await access.canDM(creator, [target.id])))) {
        await db.run("UPDATE reminders SET status = 'completed', completed_at = ? WHERE id = ?", [Date.now(), r.id]);
        await changed(r.creator_id);
        return;
      }
      let text;
      if (r.message_id) {
        const m = await db.get('SELECT id, channel_id, user_id, deleted FROM messages WHERE id = ?', [r.message_id]);
        const ch = m ? await access.getChannel(m.channel_id) : null;
        if (!m || m.deleted || !ch || !(await access.canSeeChannel(target, ch))) text = 'Recordatorio sobre un mensaje que ya no está disponible.';
        else {
          const where = ch.type === 'dm' || ch.type === 'group' ? 'en una conversación directa' : `en <#${ch.id}>`;
          text = `Recordatorio sobre un mensaje${m.user_id ? ` de <@${m.user_id}>` : ''} ${where}${r.text ? `: ${r.text}` : '.'}`;
        }
      } else if (target.id === creator.id) text = `Recordatorio: ${r.text}`;
      else text = `<@${creator.id}> te pidió que te recordara: ${r.text}`;
      msg = await postToUser(target, text);
    } else {
      const ch = await access.getChannel(r.target_id);
      let allowed = !!ch && !ch.archived && await access.isMember(creator, ch) && await access.canPost(creator, ch);
      if (allowed) { try { await channelRules(creator, ch, r.text); } catch (e) { if (!e || !e.expose) throw e; allowed = false; } }
      if (!allowed) {
        await db.run("UPDATE reminders SET status = 'completed', completed_at = ? WHERE id = ?", [Date.now(), r.id]);
        await changed(r.creator_id);
        return;
      }
      msg = await bots.post((await bot()).id, ch.id, { text: `Recordatorio: ${r.text}`, subtype: 'reminder' });
    }
    const now = Date.now();
    const rec = util.parseJson(r.recurrence, null);
    if (rec) {
      const next = tp.nextOccurrence(rec, Math.max(now, r.remind_at), tzu.pickTz(r.tz));
      await db.run("UPDATE reminders SET remind_at = ?, delivered_at = ?, delivered_message_id = ?, completed_at = NULL, status = 'pending' WHERE id = ?", [next, now, msg && msg.id, r.id]);
      if (Number.isFinite(next)) await jobs.schedule('reminder.due', next, { id: r.id, at: next }, { dedupeKey: `rem:${r.id}` });
    } else {
      const status = r.target_type === 'channel' ? 'completed' : 'due';
      await db.run('UPDATE reminders SET status = ?, delivered_at = ?, delivered_message_id = ?, completed_at = ? WHERE id = ?', [status, now, msg && msg.id, status === 'completed' ? now : null, r.id]);
    }
    if (msg) await refreshDelivered(await getRow(r.id));
    await changed(r.creator_id, r.target_type === 'user' ? r.target_id : null);
  }

  jobs.define('reminder.due', async ({ id, at }) => {
    const r = await getRow(id);
    if (!r || r.status !== 'pending' || (at && r.remind_at !== at)) return; // changed / rescheduled / deleted
    await deliver(r);
  });

  // Delivered reminder messages carry their reminder (for the Completar / Posponer / Eliminar buttons).
  views.extendMessage(async (list) => {
    const ids = list.filter((m) => m.subtype === 'reminder').map((m) => m.id);
    if (!ids.length) return;
    const map = new Map((await db.all('SELECT * FROM reminders WHERE delivered_message_id IN (SELECT value FROM bz_each(?))', [JSON.stringify(ids)])).map((r) => [r.delivered_message_id, r]));
    for (const m of list) {
      const r = map.get(m.id);
      if (r) m.reminder = { id: r.id, status: r.status, recurring: !!r.recurrence, targetType: r.target_type, messageId: r.message_id || null, messageChannelId: r.message_id ? r.message_channel_id : null, at: r.remind_at };
    }
  });

  // A deleted person's / left channel: channel reminders by people who are no longer members are dropped at delivery.
  return { listFor, create, command, complete, reopen, snooze, remove, deliver, describeRecurrence, formatWhen, bot, postToUser };
}

module.exports = { createReminders };
