// Votaciones: a poll lives in a message (blocks [{type:'poll', pollId}]) and is rendered as an interactive card.
// Everything that reaches clients goes through pollView(); anonymous voters are never included.
const { EMOJI_RE, MAX_OPTIONS, MIN_OPTIONS, fmtDate } = require('./common');

const RESULTS_MODES = new Set(['live', 'creator', 'closed']);
const REMIND_COOLDOWN = 10 * 60e3;

function createPolls(ctx, h) {
  const { db, access, messages, rt, jobs, bus, util, conversations, bots } = ctx;
  const { bad, str, bool, safeText, futureTime } = h;

  const getPoll = async (id) => (id ? db.get('SELECT * FROM polls WHERE id = ?', [String(id)]) : null);
  const isClosed = (p) => !!p.closed_at || (!!p.closes_at && p.closes_at <= Date.now());
  const displayName = (u) => (u && (u.display_name || u.name)) || 'Alguien';

  // Polls are members-only: public-channel previewers (non-members) never read or receive them.
  const canRead = async (user, p) => !!user && !!p && access.isActive(user) && (await access.isMember(user, p.channel_id));
  async function load(user, id) {
    const p = await getPoll(id);
    if (!p || !(await canRead(user, p))) throw util.notFound('Esa votación no existe o no tienes acceso');
    return p;
  }
  const canManage = async (user, p) => (await canRead(user, p)) && (p.creator_id === user.id || access.isAdmin(user));
  const activeOnly = async (ids) => {
    const out = [];
    for (const uid of ids) if (access.isActive(await access.getUser(uid))) out.push(uid);
    return out;
  };
  // Active people currently in the conversation (the only audience of poll events).
  const memberIds = async (channelId) => activeOnly((await db.all('SELECT user_id FROM channel_members WHERE channel_id = ?', [channelId]))
    .map((r) => r.user_id));
  const resultsVisible = (p, viewer) => isClosed(p) || p.results_mode === 'live' || (p.results_mode === 'creator' && !!viewer && viewer.id === p.creator_id);

  // viewer = null -> the broadcast view (identical for everyone in the channel, no per-user fields).
  async function pollView(p, viewer = null) {
    const options = await db.all('SELECT * FROM poll_options WHERE poll_id = ? ORDER BY position, created_at', [p.id]);
    const counts = new Map((await db.all('SELECT option_id, COUNT(*) AS n FROM poll_votes WHERE poll_id = ? GROUP BY option_id', [p.id]))
      .map((r) => [r.option_id, Number(r.n)]));
    const voterCount = Number((await db.get('SELECT COUNT(DISTINCT user_id) AS n FROM poll_votes WHERE poll_id = ?', [p.id])).n);
    const visible = resultsVisible(p, viewer);
    // Named voters: only people who are still in the conversation (never leaks users to guests of the channel).
    const voters = new Map();
    if (visible && !p.anonymous) {
      for (const r of await db.all(`SELECT v.option_id, v.user_id FROM poll_votes v
          JOIN channel_members cm ON cm.channel_id = ? AND cm.user_id = v.user_id
          WHERE v.poll_id = ? ORDER BY v.created_at, v.ctid`, [p.channel_id, p.id])) {
        (voters.get(r.option_id) || voters.set(r.option_id, []).get(r.option_id)).push(r.user_id);
      }
    }
    let total = 0;
    for (const n of counts.values()) total += n;
    const view = {
      id: p.id,
      kind: 'poll',
      channelId: p.channel_id,
      messageId: p.message_id,
      creatorId: p.creator_id,
      question: p.question,
      anonymous: !!p.anonymous,
      multi: !!p.multi,
      maxChoices: p.multi ? (p.max_choices || 0) : 1,
      allowAdd: !!p.allow_add,
      resultsMode: p.results_mode,
      resultsVisible: visible,
      closesAt: p.closes_at || null,
      closed: isClosed(p),
      closedAt: p.closed_at || (p.closes_at && p.closes_at <= Date.now() ? p.closes_at : null),
      createdAt: p.created_at,
      voterCount,
      totalVotes: visible ? total : null,
      options: options.map((o) => ({
        id: o.id,
        label: o.label,
        emoji: o.emoji || '',
        addedBy: o.added_by && o.added_by !== p.creator_id ? o.added_by : null,
        count: visible ? (counts.get(o.id) || 0) : null,
        voters: visible && !p.anonymous ? (voters.get(o.id) || []) : null,
      })),
    };
    if (viewer) {
      view.mine = (await db.all('SELECT option_id FROM poll_votes WHERE poll_id = ? AND user_id = ?', [p.id, viewer.id])).map((r) => r.option_id);
      view.canVote = !view.closed && (await access.isMember(viewer, p.channel_id)) && !(await access.getChannel(p.channel_id))?.archived;
      view.canManage = await canManage(viewer, p);
      view.canAddOption = view.canVote && (!!p.allow_add || p.creator_id === viewer.id) && options.length < MAX_OPTIONS;
    }
    return view;
  }

  // Push the fresh card to the current members only; the creator gets live results in 'creator' mode, but only
  // while still an active member (a removed creator — e.g. a guest — gets nothing).
  async function broadcast(p) {
    const fresh = await getPoll(p.id);
    if (!fresh) return;
    const ids = await memberIds(fresh.channel_id);
    const creatorGetsPrivate = fresh.results_mode === 'creator' && !isClosed(fresh) && ids.includes(fresh.creator_id);
    rt.toUsers(creatorGetsPrivate ? ids.filter((id) => id !== fresh.creator_id) : ids, 'poll:updated', await pollView(fresh, null));
    if (creatorGetsPrivate) rt.toUser(fresh.creator_id, 'poll:updated', await pollView(fresh, await access.getUser(fresh.creator_id)));
  }

  function parseOptions(list) {
    if (!Array.isArray(list)) throw bad('Agrega al menos dos opciones', 'bad_options');
    const out = [];
    const seen = new Set();
    for (const raw of list) {
      const o = typeof raw === 'string' ? { label: raw } : (raw || {});
      const label = str(o.label, 200);
      if (!label) continue;
      const key = label.toLocaleLowerCase('es');
      if (seen.has(key)) throw bad(`La opción «${label}» está repetida`, 'duplicate_option');
      seen.add(key);
      const emoji = str(o.emoji, 16);
      if (emoji && !EMOJI_RE.test(emoji)) throw bad('Emoji inválido en una opción', 'bad_emoji');
      out.push({ label, emoji });
    }
    if (out.length < MIN_OPTIONS) throw bad('Agrega al menos dos opciones', 'bad_options');
    if (out.length > MAX_OPTIONS) throw bad(`Máximo ${MAX_OPTIONS} opciones`, 'too_many_options');
    return out;
  }

  // poll:create {channelId, parentId?, question, options:[{label, emoji}], anonymous, multi, maxChoices, allowAdd, resultsMode, closesAt}
  async function create(user, d) {
    const ch = await access.getChannel(String(d.channelId || ''));
    if (!ch || !(await access.canSeeChannel(user, ch))) throw util.notFound('Esa conversación no existe');
    const parentId = d.parentId ? String(d.parentId) : null;
    if (!(await access.canPost(user, ch, { threadReply: !!parentId }))) {
      if (!(await access.isMember(user, ch))) throw util.forbidden('Únete al canal para crear una votación');
      throw util.forbidden(ch.archived ? 'Canal archivado' : 'Solo los administradores pueden publicar en este canal');
    }
    const question = str(d.question, 300);
    if (!question) throw bad('Escribe la pregunta de la votación', 'bad_question');
    const options = parseOptions(d.options);
    const multi = bool(d.multi);
    let maxChoices = multi ? Math.max(0, Math.floor(Number(d.maxChoices) || 0)) : 1;
    if (multi && maxChoices >= options.length) maxChoices = 0;
    if (multi && maxChoices === 1) maxChoices = 1;
    const resultsMode = RESULTS_MODES.has(d.resultsMode) ? d.resultsMode : 'live';
    const closesAt = futureTime(d.closesAt);
    const id = util.newId('pol');
    const now = Date.now();
    await db.tx(async () => {
      await db.run(`INSERT INTO polls (id, channel_id, creator_id, question, anonymous, multi, max_choices, allow_add, results_mode, closes_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, ch.id, user.id, question, bool(d.anonymous) ? 1 : 0, multi ? 1 : 0, multi ? maxChoices : 1, bool(d.allowAdd) ? 1 : 0, resultsMode, closesAt, now]);
      for (const [i, o] of options.entries()) {
        await db.run('INSERT INTO poll_options (id, poll_id, position, label, emoji, added_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [util.newId('pop'), id, i, o.label, o.emoji, user.id, now]);
      }
    });
    let message;
    try {
      message = await messages.createMessage({ user }, {
        channelId: ch.id, parentId, alsoInChannel: !!(parentId && d.alsoInChannel),
        text: `📊 Votación: ${question}`, blocks: [{ type: 'poll', pollId: id }],
      });
    } catch (e) {
      await db.run('DELETE FROM polls WHERE id = ?', [id]);
      throw e;
    }
    await db.run('UPDATE polls SET message_id = ? WHERE id = ?', [message.id, id]);
    if (closesAt) await jobs.schedule('polls.close', closesAt, { pollId: id }, { dedupeKey: `poll-close:${id}` });
    const p = await getPoll(id);
    await broadcast(p);
    await bus.emit('poll.created', { poll: await pollView(p, null), channel: ch, user });
    return { poll: await pollView(p, user), message };
  }

  async function requireVoter(user, p) {
    if (isClosed(p)) throw bad('La votación está cerrada', 'closed');
    const ch = await access.getChannel(p.channel_id);
    if (!ch || !(await access.isMember(user, ch))) throw util.forbidden('Únete al canal para votar');
    if (ch.archived) throw util.forbidden('Canal archivado');
  }

  // poll:vote {id, optionId} — toggles the option (single choice: replaces the previous vote).
  async function vote(user, { id, optionId }) {
    const p0 = await load(user, id);
    await db.tx(async () => {
      // Re-read inside the write lock: a concurrent close / delete / vote must be seen before counting.
      const p = await getPoll(p0.id);
      if (!p) throw util.notFound('Esa votación no existe o no tienes acceso');
      await requireVoter(user, p);
      const opt = await db.get('SELECT * FROM poll_options WHERE id = ? AND poll_id = ?', [String(optionId || ''), p.id]);
      if (!opt) throw bad('Esa opción ya no existe', 'bad_option');
      const mine = (await db.all('SELECT option_id FROM poll_votes WHERE poll_id = ? AND user_id = ?', [p.id, user.id])).map((r) => r.option_id);
      if (mine.includes(opt.id)) {
        await db.run('DELETE FROM poll_votes WHERE poll_id = ? AND option_id = ? AND user_id = ?', [p.id, opt.id, user.id]);
        return;
      }
      if (!p.multi) await db.run('DELETE FROM poll_votes WHERE poll_id = ? AND user_id = ?', [p.id, user.id]);
      else if (p.max_choices && mine.length >= p.max_choices) {
        throw bad(`Puedes elegir máximo ${p.max_choices} ${p.max_choices === 1 ? 'opción' : 'opciones'}`, 'max_choices');
      }
      await db.run('INSERT INTO poll_votes (poll_id, option_id, user_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
        [p.id, opt.id, user.id, Date.now()]);
    });
    await afterVote(user, p0);
    return { poll: await pollView(await getPoll(p0.id), user) };
  }

  // poll:clear {id} — "Cambiar voto": removes all my votes so I can choose again.
  async function clear(user, { id }) {
    const p0 = await load(user, id);
    await db.tx(async () => {
      const p = await getPoll(p0.id);
      if (!p) throw util.notFound('Esa votación no existe o no tienes acceso');
      await requireVoter(user, p);
      await db.run('DELETE FROM poll_votes WHERE poll_id = ? AND user_id = ?', [p.id, user.id]);
    });
    await afterVote(user, p0);
    return { poll: await pollView(await getPoll(p0.id), user) };
  }

  async function afterVote(user, p) {
    await broadcast(p);
    const fresh = await getPoll(p.id);
    if (!fresh) return;
    // sync my other devices (they need 'mine', which is never broadcast)
    rt.toUser(user.id, 'poll:mine', { id: p.id, mine: (await pollView(fresh, user)).mine });
    await bus.emit('poll.voted', { pollId: p.id, channelId: p.channel_id, userId: p.anonymous ? null : user.id });
  }

  // poll:addOption {id, label, emoji}
  async function addOption(user, { id, label, emoji }) {
    const p = await load(user, id);
    await requireVoter(user, p);
    if (!p.allow_add && p.creator_id !== user.id) throw util.forbidden('En esta votación no se pueden agregar opciones');
    const l = str(label, 200);
    if (!l) throw bad('Escribe el texto de la opción', 'bad_option');
    const e = str(emoji, 16);
    if (e && !EMOJI_RE.test(e)) throw bad('Emoji inválido', 'bad_emoji');
    await db.tx(async () => {
      const opts = await db.all('SELECT label, position FROM poll_options WHERE poll_id = ?', [p.id]);
      if (opts.length >= MAX_OPTIONS) throw bad(`Máximo ${MAX_OPTIONS} opciones`, 'too_many_options');
      if (opts.some((o) => o.label.toLocaleLowerCase('es') === l.toLocaleLowerCase('es'))) throw bad('Esa opción ya existe', 'duplicate_option');
      const pos = opts.reduce((m, o) => Math.max(m, Number(o.position)), -1) + 1;
      await db.run('INSERT INTO poll_options (id, poll_id, position, label, emoji, added_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [util.newId('pop'), p.id, pos, l, e, user.id, Date.now()]);
    });
    await broadcast(p);
    return { poll: await pollView(await getPoll(p.id), user) };
  }

  async function winnersText(p) {
    const rows = (await db.all(`SELECT o.label, o.emoji, COUNT(v.user_id) AS n FROM poll_options o LEFT JOIN poll_votes v ON v.option_id = o.id
      WHERE o.poll_id = ? GROUP BY o.id ORDER BY n DESC, o.position`, [p.id])).map((r) => ({ ...r, n: Number(r.n) }));
    const total = rows.reduce((s, r) => s + r.n, 0);
    if (!total) return 'No hubo votos.';
    const top = rows.filter((r) => r.n === rows[0].n);
    const pct = (n) => Math.round((n / total) * 100);
    const names = top.map((r) => `*${safeText(r.label)}*`).join(', ');
    return top.length > 1
      ? `Empate entre ${names} con ${top[0].n} ${top[0].n === 1 ? 'voto' : 'votos'} cada una (${pct(top[0].n)} %).`
      : `Ganó ${names} con ${top[0].n} ${top[0].n === 1 ? 'voto' : 'votos'} (${pct(top[0].n)} %).`;
  }

  // Close (manual or scheduled). Posts a notice from Bizmerk Bot in the poll's thread.
  async function doClose(p, actor) {
    const now = Date.now();
    const r = await db.run('UPDATE polls SET closed_at = ?, closed_by = ? WHERE id = ? AND closed_at IS NULL', [now, actor ? actor.id : null, p.id]);
    await jobs.cancel(`poll-close:${p.id}`);
    if (!r.changes) return false;
    const fresh = await getPoll(p.id);
    if (!fresh) return false;
    await broadcast(fresh);
    const msg = fresh.message_id ? await db.get('SELECT id, parent_id, deleted FROM messages WHERE id = ?', [fresh.message_id]) : null;
    if (msg && !msg.deleted) {
      const who = actor ? `${displayName(actor)} cerró la votación` : 'La votación se cerró automáticamente';
      try {
        await bots.post((await h.bot()).id, fresh.channel_id, {
          parentId: msg.parent_id || msg.id,
          text: `📊 ${who} «${safeText(fresh.question)}». ${await winnersText(fresh)}`,
        });
      } catch (e) { console.error('[polls] aviso de cierre', e.message); }
    }
    await bus.emit('poll.closed', { poll: await pollView(fresh, null), actorId: actor ? actor.id : null });
    return true;
  }

  async function close(user, { id }) {
    const p = await load(user, id);
    if (!(await canManage(user, p))) throw util.forbidden('Solo quien creó la votación o un administrador puede cerrarla');
    if (p.closed_at) return { poll: await pollView(p, user) };
    if (!p.closed_at && p.closes_at && p.closes_at <= Date.now()) await doClose(p, null);
    else await doClose(p, user);
    return { poll: await pollView(await getPoll(p.id), user) };
  }

  // poll:reopen {id, closesAt?}
  async function reopen(user, { id, closesAt }) {
    const p = await load(user, id);
    if (!(await canManage(user, p))) throw util.forbidden('Solo quien creó la votación o un administrador puede reabrirla');
    if (!isClosed(p)) return { poll: await pollView(p, user) };
    const next = futureTime(closesAt);
    await db.run('UPDATE polls SET closed_at = NULL, closed_by = NULL, closes_at = ? WHERE id = ?', [next, p.id]);
    if (next) await jobs.schedule('polls.close', next, { pollId: p.id }, { dedupeKey: `poll-close:${p.id}` });
    else await jobs.cancel(`poll-close:${p.id}`);
    await broadcast(p);
    return { poll: await pollView(await getPoll(p.id), user) };
  }

  // People of the conversation who have not voted yet (bots, deactivated and the actor excluded).
  async function pendingVoters(p, exceptId) {
    return activeOnly((await db.all(`SELECT u.id FROM channel_members cm JOIN users u ON u.id = cm.user_id
      WHERE cm.channel_id = ? AND u.is_bot = 0 AND u.deactivated = 0 AND u.id <> ?
        AND NOT EXISTS (SELECT 1 FROM poll_votes v WHERE v.poll_id = ? AND v.user_id = u.id)`, [p.channel_id, exceptId || '', p.id]))
      .map((r) => r.id));
  }

  // poll:remind {id} — DM from Bizmerk Bot to channel members who haven't voted (sent by a job).
  async function remind(user, { id }) {
    const p = await load(user, id);
    if (!(await canManage(user, p))) throw util.forbidden('Solo quien creó la votación o un administrador puede enviar recordatorios');
    if (isClosed(p)) throw bad('La votación está cerrada', 'closed');
    if (p.last_remind_at && p.last_remind_at > Date.now() - REMIND_COOLDOWN) {
      throw bad('Ya enviaste un recordatorio hace poco. Intenta de nuevo en unos minutos.', 'too_soon');
    }
    const pending = await pendingVoters(p, user.id);
    if (!pending.length) return { ok: true, count: 0 };
    // Claim the cooldown atomically: two simultaneous reminders send only one batch of DMs.
    const claimed = await db.run('UPDATE polls SET last_remind_at = ? WHERE id = ? AND (last_remind_at IS NULL OR last_remind_at <= ?)',
      [Date.now(), p.id, Date.now() - REMIND_COOLDOWN]);
    if (!claimed.changes) throw bad('Ya enviaste un recordatorio hace poco. Intenta de nuevo en unos minutos.', 'too_soon');
    await jobs.schedule('polls.remind', Date.now(), { pollId: p.id, actorId: user.id });
    return { ok: true, count: pending.length };
  }

  async function runRemind({ pollId, actorId }) {
    const p = await getPoll(pollId);
    if (!p || isClosed(p)) return;
    const actor = await access.getUser(actorId);
    const ch = await access.getChannel(p.channel_id);
    const b = await h.bot();
    const where = ch && (ch.type === 'public' || ch.type === 'private') ? ` en #${ch.name}` : '';
    for (const uid of await pendingVoters(p, actorId)) {
      try {
        const { channel } = await conversations.openDm(b, [uid]);
        await bots.post(b.id, channel.id, {
          text: `👋 ${safeText(displayName(actor))} te recuerda votar${where}: «${safeText(p.question)}»`,
          blocks: [{ type: 'poll', pollId: p.id }],
        });
      } catch (e) { console.error('[polls] recordatorio', e.message); }
    }
  }

  // polls:get {ids} -> {polls} (silently skips the ones the user cannot see)
  async function getMany(user, { ids }) {
    const list = [...new Set((Array.isArray(ids) ? ids : [ids]).map(String))].slice(0, 100);
    const out = [];
    for (const id of list) {
      const p = await getPoll(id);
      if (p && (await canRead(user, p))) out.push(await pollView(p, user));
    }
    return { polls: out };
  }

  async function csv(user, id) {
    const p = await load(user, id);
    if (!resultsVisible(p, user)) throw util.forbidden('Los resultados se verán cuando se cierre la votación');
    const v = await pollView(p, user);
    const total = v.totalVotes || 0;
    const users = new Map();
    for (const o of v.options) {
      for (const uid of o.voters || []) if (!users.has(uid)) users.set(uid, await access.getUser(uid));
    }
    const nameOf = (uid) => {
      const u = users.get(uid);
      return u ? `${displayName(u)}${u.email && !u.is_bot && !access.isGuest(user) ? ` <${u.email}>` : ''}` : '';
    };
    const rows = [
      ['Votación', v.question],
      ['Estado', v.closed ? 'Cerrada' : 'Abierta'],
      ['Creada', fmtDate(v.createdAt)],
      ['Participantes', v.voterCount],
      [],
      v.anonymous ? ['Opción', 'Votos', 'Porcentaje'] : ['Opción', 'Votos', 'Porcentaje', 'Votantes'],
    ];
    for (const o of v.options) {
      const pct = total ? `${Math.round((o.count / total) * 1000) / 10} %` : '0 %';
      const row = [`${o.emoji ? `${o.emoji} ` : ''}${o.label}`, o.count, pct];
      if (!v.anonymous) row.push((o.voters || []).map(nameOf).join('; '));
      rows.push(row);
    }
    return { name: `votacion-${v.question}`, rows };
  }

  // Lists for the "Votaciones y encuestas" view.
  async function listFor(user) {
    const rows = await db.all(`SELECT p.* FROM polls p WHERE p.message_id IS NOT NULL
      AND p.channel_id IN (SELECT channel_id FROM channel_members WHERE user_id = ?)
      ORDER BY p.created_at DESC LIMIT 200`, [user.id]);
    const out = [];
    for (const p of rows) out.push(await pollView(p, user));
    return out;
  }

  async function onMessageDeleted(messageId) {
    const p = await db.get('SELECT * FROM polls WHERE message_id = ?', [messageId]);
    if (!p) return;
    await jobs.cancel(`poll-close:${p.id}`);
    await db.run('DELETE FROM polls WHERE id = ?', [p.id]);
    rt.toUsers(await memberIds(p.channel_id), 'poll:deleted', { id: p.id });
  }

  jobs.define('polls.close', async ({ pollId }) => {
    const p = await getPoll(pollId);
    if (p && !p.closed_at) await doClose(p, null);
  });
  jobs.define('polls.remind', runRemind);

  return {
    getPoll, pollView, create, vote, clear, addOption, close, reopen, remind, getMany, csv, listFor, onMessageDeleted, isClosed, resultsVisible,
  };
}

module.exports = { createPolls };
