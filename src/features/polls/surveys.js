// Encuestas: multi-question forms sent to a channel (card in the channel) or to specific people (card in a DM from
// Bizmerk Bot). One response per person, editable until the survey closes. Anonymous surveys never expose who
// answered (identities are stored only to keep one response per person).
const { MAX_OPTIONS, MIN_OPTIONS, DAY, scrambleKey, fmtDate } = require('./common');

const TYPES = new Set(['short', 'paragraph', 'single', 'multi', 'scale', 'nps', 'yesno', 'date']);
const REMINDERS = new Set(['none', 'before', 'daily']);
const MAX_QUESTIONS = 50;
const MAX_PEOPLE = 500;
const REMIND_COOLDOWN = 10 * 60e3;
const MAX_AUTO_REMINDERS = 7;
const TEXT_MAX = { short: 300, paragraph: 5000 };
const TYPE_LABEL = {
  short: 'Respuesta corta', paragraph: 'Párrafo', single: 'Opción única', multi: 'Opción múltiple',
  scale: 'Escala 1-5', nps: 'NPS 0-10', yesno: 'Sí / No', date: 'Fecha',
};

function createSurveys(ctx, h) {
  const { db, access, messages, rt, jobs, bus, util, conversations, bots } = ctx;
  const { bad, str, bool, safeText, futureTime } = h;

  const getSurvey = async (id) => (id ? db.get('SELECT * FROM surveys WHERE id = ?', [String(id)]) : null);
  const isClosed = (s) => !!s.closed_at || (!!s.deadline && s.deadline <= Date.now());
  const displayName = (u) => (u && (u.display_name || u.name)) || 'Alguien';
  const questionsOf = async (s) => (await db.all('SELECT * FROM survey_questions WHERE survey_id = ? ORDER BY position', [s.id]))
    .map((q) => ({ id: q.id, type: q.type, label: q.label, help: q.help || '', required: !!q.required, options: q.options ? JSON.parse(q.options) : null }));

  // A stored recipient row is not enough: the relationship with the creator is re-checked on every use, so a guest
  // who no longer shares a channel with the creator (or a deactivated / expired account) loses the survey.
  async function eligibleRecipient(s, uid) {
    const t = typeof uid === 'string' ? await access.getUser(uid) : uid;
    if (!t || t.is_bot || !access.isActive(t) || t.id === s.creator_id) return false;
    const creator = await access.getUser(s.creator_id);
    if (!creator) return false;
    return (await access.canSeeUser(t, creator.id)) && (await access.canSeeUser(creator, t.id));
  }
  const isRecipient = async (user, s) => !!(await db.get('SELECT 1 AS x FROM survey_recipients WHERE survey_id = ? AND user_id = ?', [s.id, user.id]))
    && (await eligibleRecipient(s, user));
  async function recipientIds(s) {
    const out = [];
    for (const r of await db.all('SELECT user_id FROM survey_recipients WHERE survey_id = ?', [s.id])) {
      if (await eligibleRecipient(s, r.user_id)) out.push(r.user_id);
    }
    return out;
  }
  const activeOnly = async (ids) => {
    const out = [];
    for (const uid of ids) if (access.isActive(await access.getUser(uid))) out.push(uid);
    return out;
  };
  // Channel surveys are members-only (public-channel previewers never read them).
  const channelMemberIds = async (channelId) => activeOnly((await db.all('SELECT user_id FROM channel_members WHERE channel_id = ?', [channelId]))
    .map((r) => r.user_id));

  async function canView(user, s) {
    if (!user || !s || !access.isActive(user)) return false;
    if (s.target === 'channel') return access.isMember(user, s.channel_id);
    return s.creator_id === user.id || (await isRecipient(user, s));
  }
  async function canRespond(user, s) {
    if (isClosed(s) || access.isBot(user)) return false;
    if (s.target === 'channel') {
      const ch = await access.getChannel(s.channel_id);
      return !!ch && !ch.archived && (await access.isMember(user, ch));
    }
    return isRecipient(user, s);
  }
  const hasResponded = async (user, s) => !!(await db.get('SELECT 1 AS x FROM survey_responses WHERE survey_id = ? AND user_id = ?', [s.id, user.id]));
  const isCreator = (user, s) => s.creator_id === user.id;
  const canSeeResults = async (user, s) => (await canView(user, s))
    && (isCreator(user, s) || (!!s.share_results && ((await hasResponded(user, s)) || isClosed(s))));

  async function load(user, id) {
    const s = await getSurvey(id);
    if (!s || !(await canView(user, s))) throw util.notFound('Esa encuesta no existe o no tienes acceso');
    return s;
  }

  // People expected to answer (active humans).
  async function audienceIds(s) {
    const rows = s.target === 'channel'
      ? await db.all(`SELECT u.id FROM channel_members cm JOIN users u ON u.id = cm.user_id
          WHERE cm.channel_id = ? AND u.is_bot = 0 AND u.deactivated = 0`, [s.channel_id])
      : await db.all('SELECT u.id FROM survey_recipients r JOIN users u ON u.id = r.user_id WHERE r.survey_id = ? AND u.deactivated = 0', [s.id]);
    const ids = rows.map((r) => r.id);
    if (s.target === 'channel') return activeOnly(ids);
    const out = [];
    for (const uid of ids) if (await eligibleRecipient(s, uid)) out.push(uid);
    return out;
  }
  const responseCount = async (s) => Number((await db.get('SELECT COUNT(*) AS n FROM survey_responses WHERE survey_id = ?', [s.id])).n);

  // Card data shared by everyone who can see the survey (no per-user fields). Surveys sent to people keep their
  // audience private: recipients (often guests) never learn how many others received it or answered.
  async function publicView(s, { full = true } = {}) {
    const qs = Number((await db.get('SELECT COUNT(*) AS n FROM survey_questions WHERE survey_id = ?', [s.id])).n);
    const counted = full || s.target === 'channel';
    return {
      id: s.id,
      kind: 'survey',
      title: s.title,
      description: s.description || '',
      creatorId: s.creator_id,
      anonymous: !!s.anonymous,
      target: s.target,
      channelId: s.target === 'channel' ? s.channel_id : null,
      messageId: s.target === 'channel' ? s.message_id : null,
      questionCount: qs,
      deadline: s.deadline || null,
      closed: isClosed(s),
      closedAt: s.closed_at || (s.deadline && s.deadline <= Date.now() ? s.deadline : null),
      shareResults: !!s.share_results,
      reminders: s.reminders,
      responseCount: counted ? await responseCount(s) : null,
      audienceCount: counted ? (await audienceIds(s)).length : null,
      createdAt: s.created_at,
    };
  }
  async function userView(s, user) {
    const v = await publicView(s, { full: isCreator(user, s) });
    const mine = await db.get('SELECT updated_at FROM survey_responses WHERE survey_id = ? AND user_id = ?', [s.id, user.id]);
    v.responded = !!mine;
    v.respondedAt = mine ? mine.updated_at : null;
    v.canRespond = await canRespond(user, s);
    v.isCreator = isCreator(user, s);
    v.canSeeResults = await canSeeResults(user, s);
    if (s.target === 'people' && !v.isCreator) {
      const r = await db.get('SELECT channel_id, message_id FROM survey_recipients WHERE survey_id = ? AND user_id = ?', [s.id, user.id]);
      if (r) { v.channelId = r.channel_id; v.messageId = r.message_id; }
    }
    return v;
  }

  // Fan-out of the card data: the channel (channel surveys) or creator + recipients (people surveys).
  async function broadcast(s) {
    const fresh = await getSurvey(s.id);
    if (!fresh) return;
    const v = await publicView(fresh);
    if (fresh.target === 'channel') rt.toUsers(await channelMemberIds(fresh.channel_id), 'survey:updated', v);
    else {
      rt.toUsers(await recipientIds(fresh), 'survey:updated', await publicView(fresh, { full: false }));
      rt.toUser(fresh.creator_id, 'survey:updated', v);
    }
  }

  function parseQuestions(list) {
    if (!Array.isArray(list) || !list.length) throw bad('Agrega al menos una pregunta', 'bad_questions');
    if (list.length > MAX_QUESTIONS) throw bad(`Máximo ${MAX_QUESTIONS} preguntas`, 'too_many_questions');
    return list.map((q, i) => {
      const type = TYPES.has(q && q.type) ? q.type : null;
      if (!type) throw bad(`La pregunta ${i + 1} tiene un tipo inválido`, 'bad_type');
      const label = str(q.label, 300);
      if (!label) throw bad(`Escribe el texto de la pregunta ${i + 1}`, 'bad_question');
      let options = null;
      if (type === 'single' || type === 'multi') {
        const seen = new Set();
        options = [];
        for (const raw of Array.isArray(q.options) ? q.options : []) {
          const l = str(typeof raw === 'string' ? raw : raw && raw.label, 200);
          if (!l) continue;
          const k = l.toLocaleLowerCase('es');
          if (seen.has(k)) throw bad(`La pregunta ${i + 1} tiene opciones repetidas`, 'duplicate_option');
          seen.add(k);
          options.push({ id: `o${options.length + 1}`, label: l });
        }
        if (options.length < MIN_OPTIONS) throw bad(`La pregunta ${i + 1} necesita al menos dos opciones`, 'bad_options');
        if (options.length > MAX_OPTIONS) throw bad(`La pregunta ${i + 1} tiene más de ${MAX_OPTIONS} opciones`, 'too_many_options');
      }
      return { type, label, help: str(q.help, 300), required: bool(q.required), options };
    });
  }

  async function resolveRecipients(user, userIds) {
    const ids = [...new Set((Array.isArray(userIds) ? userIds : []).map(String))].filter((id) => id && id !== user.id);
    if (!ids.length) throw bad('Elige al menos una persona', 'no_people');
    if (ids.length > MAX_PEOPLE) throw bad(`Máximo ${MAX_PEOPLE} personas por encuesta`, 'too_many_people');
    for (const id of ids) {
      const t = await access.getUser(id);
      // Recipients must be reachable by the creator and must be able to see the creator (guests: shared channel).
      if (!t || t.is_bot || !access.isActive(t) || !(await access.canDM(user, [id])) || !(await access.canSeeUser(t, user.id))) {
        throw bad('No puedes enviar la encuesta a alguna de esas personas', 'bad_people');
      }
    }
    return ids;
  }

  // survey:create {title, description, anonymous, shareResults, target:'channel'|'people', channelId, userIds,
  //                questions:[{type, label, help, required, options}], deadline, reminders}
  async function create(user, d) {
    const title = str(d.title, 150);
    if (!title) throw bad('Escribe el título de la encuesta', 'bad_title');
    const description = str(d.description, 1000);
    const questions = parseQuestions(d.questions);
    const target = d.target === 'people' ? 'people' : 'channel';
    const deadline = futureTime(d.deadline, 'La fecha límite');
    const reminders = REMINDERS.has(d.reminders) ? d.reminders : 'none';
    let ch = null;
    let recipients = [];
    if (target === 'channel') {
      ch = await access.getChannel(String(d.channelId || ''));
      if (!ch || !(await access.canSeeChannel(user, ch))) throw util.notFound('Esa conversación no existe');
      if (!(await access.canPost(user, ch))) {
        throw util.forbidden((await access.isMember(user, ch)) ? 'No puedes publicar en este canal' : 'Únete al canal para enviar la encuesta');
      }
    } else {
      recipients = await resolveRecipients(user, d.userIds);
    }
    const id = util.newId('srv');
    const now = Date.now();
    await db.tx(async () => {
      await db.run(`INSERT INTO surveys (id, creator_id, title, description, anonymous, target, channel_id, share_results, reminders, deadline, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, user.id, title, description, bool(d.anonymous) ? 1 : 0, target, ch ? ch.id : null, bool(d.shareResults) ? 1 : 0, reminders, deadline, now]);
      for (const [i, q] of questions.entries()) {
        await db.run(`INSERT INTO survey_questions (id, survey_id, position, type, label, help, required, options)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [util.newId('srq'), id, i, q.type, q.label, q.help, q.required ? 1 : 0, q.options ? JSON.stringify(q.options) : null]);
      }
      for (const uid of recipients) await db.run('INSERT INTO survey_recipients (survey_id, user_id) VALUES (?, ?)', [id, uid]);
    });
    const blocks = [{ type: 'survey', surveyId: id }];
    let message = null;
    if (ch) {
      try {
        message = await messages.createMessage({ user }, { channelId: ch.id, text: `📝 Encuesta: ${title}`, blocks });
      } catch (e) {
        await db.run('DELETE FROM surveys WHERE id = ?', [id]);
        throw e;
      }
      await db.run('UPDATE surveys SET message_id = ? WHERE id = ?', [message.id, id]);
    } else {
      const b = await h.bot();
      for (const uid of recipients) {
        try {
          const { channel } = await conversations.openDm(b, [uid]);
          const m = await bots.post(b.id, channel.id, { text: `📝 ${safeText(displayName(user))} te envió una encuesta: «${safeText(title)}»`, blocks });
          await db.run('UPDATE survey_recipients SET channel_id = ?, message_id = ? WHERE survey_id = ? AND user_id = ?', [channel.id, m.id, id, uid]);
        } catch (e) { console.error('[surveys] envío', e.message); }
      }
    }
    const s = await getSurvey(id);
    await scheduleJobs(s);
    await broadcast(s);
    await bus.emit('survey.created', { survey: await publicView(s), user });
    return { survey: await userView(s, user), message };
  }

  async function scheduleJobs(s) {
    if (s.deadline && !s.closed_at) await jobs.schedule('surveys.close', s.deadline, { surveyId: s.id }, { dedupeKey: `survey-close:${s.id}` });
    else await jobs.cancel(`survey-close:${s.id}`);
    const key = `survey-remind:${s.id}`;
    if (s.closed_at || s.reminders === 'none') { await jobs.cancel(key); return; }
    const now = Date.now();
    let at = null;
    if (s.reminders === 'before') {
      if (s.deadline) at = s.deadline - DAY > now + 10 * 60e3 ? s.deadline - DAY : (s.deadline - now > 2 * 3600e3 ? now + (s.deadline - now) / 2 : null);
    } else at = now + DAY;
    if (at && (!s.deadline || at < s.deadline)) await jobs.schedule('surveys.remind', at, { surveyId: s.id, auto: 1, n: 1 }, { dedupeKey: key });
    else await jobs.cancel(key);
  }

  // survey:form {id} -> {survey, questions, answers (mine)}
  async function form(user, { id }) {
    const s = await load(user, id);
    const mine = await db.get('SELECT answers FROM survey_responses WHERE survey_id = ? AND user_id = ?', [s.id, user.id]);
    return { survey: await userView(s, user), questions: await questionsOf(s), answers: mine ? JSON.parse(mine.answers) : null };
  }

  function checkAnswers(questions, input) {
    const src = util.isObj(input) ? input : {};
    const out = {};
    for (const q of questions) {
      let v = src[q.id];
      const empty = v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length);
      if (empty) {
        if (q.required) throw bad(`Responde la pregunta obligatoria «${q.label}»`, 'required');
        continue;
      }
      const invalid = () => bad(`La respuesta a «${q.label}» no es válida`, 'bad_answer');
      switch (q.type) {
        case 'short':
        case 'paragraph':
          v = str(v, TEXT_MAX[q.type]);
          if (!v) { if (q.required) throw bad(`Responde la pregunta obligatoria «${q.label}»`, 'required'); continue; }
          break;
        case 'single':
          if (!q.options.some((o) => o.id === v)) throw invalid();
          break;
        case 'multi': {
          if (!Array.isArray(v)) throw invalid();
          const ids = [...new Set(v.map(String))];
          if (!ids.every((x) => q.options.some((o) => o.id === x))) throw invalid();
          v = q.options.filter((o) => ids.includes(o.id)).map((o) => o.id);
          break;
        }
        case 'scale':
        case 'nps': {
          const n = Number(v);
          const max = q.type === 'scale' ? 5 : 10;
          const min = q.type === 'scale' ? 1 : 0;
          if (!Number.isInteger(n) || n < min || n > max) throw invalid();
          v = n;
          break;
        }
        case 'yesno':
          if (v !== 'yes' && v !== 'no') throw invalid();
          break;
        case 'date': {
          if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) throw invalid();
          break;
        }
        default: throw invalid();
      }
      out[q.id] = v;
    }
    return out;
  }

  // survey:respond {id, answers:{questionId: value}} — creates or replaces my response.
  async function respond(user, { id, answers }) {
    const s = await load(user, id);
    if (isClosed(s)) throw bad('La encuesta está cerrada', 'closed');
    if (!(await canRespond(user, s))) throw util.forbidden('No puedes responder esta encuesta');
    const clean = checkAnswers(await questionsOf(s), answers);
    if (!Object.keys(clean).length) throw bad('Responde al menos una pregunta', 'empty');
    const now = Date.now();
    // Read-modify-write under the write lock: re-check closure (a concurrent close wins) and keep one row per person.
    const had = await db.tx(async () => {
      const fresh = await getSurvey(s.id);
      if (!fresh) throw util.notFound('Esa encuesta no existe o no tienes acceso');
      if (isClosed(fresh)) throw bad('La encuesta está cerrada', 'closed');
      const prev = await db.get('SELECT id FROM survey_responses WHERE survey_id = ? AND user_id = ?', [s.id, user.id]);
      if (prev) await db.run('UPDATE survey_responses SET answers = ?, updated_at = ? WHERE id = ?', [JSON.stringify(clean), now, prev.id]);
      else {
        await db.run('INSERT INTO survey_responses (id, survey_id, user_id, answers, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          [util.newId('srr'), s.id, user.id, JSON.stringify(clean), now, now]);
      }
      return prev;
    });
    await broadcast(s);
    const v = await userView(await getSurvey(s.id), user);
    rt.toUser(user.id, 'survey:mine', { id: s.id, responded: true, respondedAt: now, canSeeResults: v.canSeeResults });
    await bus.emit('survey.responded', { surveyId: s.id, userId: s.anonymous ? null : user.id, updated: !!had });
    return { survey: v, answers: clean };
  }

  function stats(q, answers) {
    const vals = answers.map((a) => a[q.id]).filter((v) => v !== undefined && v !== null && v !== '');
    const base = { answered: vals.length };
    switch (q.type) {
      case 'single':
      case 'multi': {
        const counts = Object.fromEntries(q.options.map((o) => [o.id, 0]));
        for (const v of vals) for (const x of [].concat(v)) if (x in counts) counts[x]++;
        return { ...base, counts };
      }
      case 'yesno': {
        const counts = { yes: 0, no: 0 };
        for (const v of vals) if (v in counts) counts[v]++;
        return { ...base, counts };
      }
      case 'scale':
      case 'nps': {
        const min = q.type === 'scale' ? 1 : 0; const max = q.type === 'scale' ? 5 : 10;
        const counts = {};
        for (let i = min; i <= max; i++) counts[i] = 0;
        let sum = 0;
        for (const v of vals) { counts[v] = (counts[v] || 0) + 1; sum += v; }
        const out = { ...base, counts, average: vals.length ? Math.round((sum / vals.length) * 10) / 10 : null };
        if (q.type === 'nps') {
          const pro = vals.filter((v) => v >= 9).length; const det = vals.filter((v) => v <= 6).length;
          out.promoters = pro; out.passives = vals.length - pro - det; out.detractors = det;
          out.nps = vals.length ? Math.round(((pro - det) / vals.length) * 100) : null;
        }
        return out;
      }
      case 'date': {
        const counts = {};
        for (const v of vals) counts[v] = (counts[v] || 0) + 1;
        return { ...base, counts };
      }
      default:
        return { ...base, texts: vals.slice(0, 500) };
    }
  }

  // Recipients of a survey sent to people never learn how many answered: absolute numbers become percentages
  // (of the people who answered that question) and free-text answers stay with the creator.
  const pctOf = (n, total) => (total ? Math.round((n / total) * 100) : 0);
  function redactStats(st) {
    const total = st.answered || 0;
    const out = { redacted: true, answered: null, any: total > 0 };
    if (st.counts) out.pct = Object.fromEntries(Object.entries(st.counts).map(([k, n]) => [k, pctOf(n, total)]));
    if ('average' in st) out.average = st.average;
    if ('nps' in st) {
      out.nps = st.nps;
      out.promoters = pctOf(st.promoters, total); out.passives = pctOf(st.passives, total); out.detractors = pctOf(st.detractors, total);
    }
    if (st.texts) out.texts = null;
    return out;
  }

  // survey:results {id} -> dashboard data. Creator: everything (tracking only when not anonymous);
  // respondents of a survey with shared results: aggregated charts only (texts without names). Surveys sent to
  // people: recipients get the redacted representation (redacted: true, percentages only, no counts at all).
  async function results(user, { id }) {
    const s = await load(user, id);
    if (!(await canSeeResults(user, s))) throw util.forbidden('Los resultados de esta encuesta no están disponibles para ti');
    const creator = isCreator(user, s);
    const qs = await questionsOf(s);
    let rows = await db.all('SELECT id, user_id, answers, created_at, updated_at FROM survey_responses WHERE survey_id = ? ORDER BY created_at, id', [s.id]);
    if (s.anonymous) rows = rows.map((r) => ({ ...r, k: scrambleKey(r.id) })).sort((a, b) => (a.k < b.k ? -1 : 1));
    const answers = rows.map((r) => JSON.parse(r.answers));
    const audience = await audienceIds(s);
    const redacted = !creator && s.target === 'people';
    const out = {
      survey: await userView(s, user),
      redacted,
      questions: qs.map((q) => {
        let st = stats(q, answers);
        if (redacted) st = redactStats(st);
        else if (!creator && st.texts && !s.anonymous) st.texts = st.texts.slice(0, 200);
        return { ...q, stats: st };
      }),
      responseCount: redacted ? null : rows.length,
      audienceCount: creator || s.target === 'channel' ? audience.length : null,
      tracking: null,
      responses: null,
    };
    if (creator) {
      if (!s.anonymous) {
        const done = new Set(rows.map((r) => r.user_id));
        out.tracking = {
          responded: rows.map((r) => ({ userId: r.user_id, at: r.updated_at })),
          pending: audience.filter((uid) => !done.has(uid) && uid !== s.creator_id),
        };
      }
      out.responses = rows.map((r, i) => ({
        n: i + 1,
        userId: s.anonymous ? null : r.user_id,
        at: s.anonymous ? null : r.updated_at,
        answers: answers[i],
      }));
    }
    return out;
  }

  async function csv(user, id) {
    const s = await load(user, id);
    if (!isCreator(user, s)) throw util.forbidden('Solo quien creó la encuesta puede exportar las respuestas');
    const r = await results(user, { id });
    const qs = r.questions;
    const fmt = (q, v) => {
      if (v === undefined || v === null) return '';
      if (q.type === 'single') return (q.options.find((o) => o.id === v) || {}).label || '';
      if (q.type === 'multi') return [].concat(v).map((x) => (q.options.find((o) => o.id === x) || {}).label).filter(Boolean).join('; ');
      if (q.type === 'yesno') return v === 'yes' ? 'Sí' : 'No';
      return v;
    };
    const head = s.anonymous ? ['Respuesta'] : ['Persona', 'Correo', 'Fecha'];
    const rows = [[...head, ...qs.map((q) => q.label)]];
    for (const resp of r.responses) {
      const u = resp.userId ? await access.getUser(resp.userId) : null;
      const who = s.anonymous ? [`#${resp.n}`] : [displayName(u), u && !access.isGuest(user) ? u.email : '', fmtDate(resp.at)];
      rows.push([...who, ...qs.map((q) => fmt(q, resp.answers[q.id]))]);
    }
    return { name: `encuesta-${s.title}`, rows };
  }

  async function doClose(s, actor) {
    const r = await db.run('UPDATE surveys SET closed_at = ?, closed_by = ? WHERE id = ? AND closed_at IS NULL', [Date.now(), actor ? actor.id : null, s.id]);
    await jobs.cancel(`survey-close:${s.id}`);
    await jobs.cancel(`survey-remind:${s.id}`);
    if (!r.changes) return false;
    const fresh = await getSurvey(s.id);
    if (!fresh) return false;
    await broadcast(fresh);
    const n = await responseCount(fresh);
    const summary = `📝 La encuesta «${safeText(fresh.title)}» se cerró con ${n} ${n === 1 ? 'respuesta' : 'respuestas'}.`;
    try {
      const b = await h.bot();
      if (fresh.target === 'channel' && fresh.message_id) {
        const msg = await db.get('SELECT id, deleted FROM messages WHERE id = ?', [fresh.message_id]);
        if (msg && !msg.deleted) await bots.post(b.id, fresh.channel_id, { parentId: msg.id, text: summary });
      }
      if (!actor || actor.id !== fresh.creator_id) {
        const creator = await access.getUser(fresh.creator_id);
        if (creator && (await canView(creator, fresh))) {
          const { channel } = await conversations.openDm(b, [creator.id]);
          await bots.post(b.id, channel.id, { text: `${summary} Revisa los resultados.`, blocks: [{ type: 'survey', surveyId: fresh.id }] });
        }
      }
    } catch (e) { console.error('[surveys] aviso de cierre', e.message); }
    await bus.emit('survey.closed', { survey: await publicView(fresh), actorId: actor ? actor.id : null });
    return true;
  }

  async function close(user, { id }) {
    const s = await load(user, id);
    if (!isCreator(user, s)) throw util.forbidden('Solo quien creó la encuesta puede cerrarla');
    if (!s.closed_at) await doClose(s, user);
    return { survey: await userView(await getSurvey(s.id), user) };
  }

  async function reopen(user, { id, deadline }) {
    const s = await load(user, id);
    if (!isCreator(user, s)) throw util.forbidden('Solo quien creó la encuesta puede reabrirla');
    if (!isClosed(s)) return { survey: await userView(s, user) };
    const next = futureTime(deadline, 'La fecha límite');
    await db.run('UPDATE surveys SET closed_at = NULL, closed_by = NULL, deadline = ? WHERE id = ?', [next, s.id]);
    const fresh = await getSurvey(s.id);
    await scheduleJobs(fresh);
    await broadcast(fresh);
    return { survey: await userView(fresh, user) };
  }

  async function pendingIds(s) {
    const done = new Set((await db.all('SELECT user_id FROM survey_responses WHERE survey_id = ?', [s.id])).map((r) => r.user_id));
    return (await audienceIds(s)).filter((uid) => !done.has(uid) && uid !== s.creator_id);
  }

  async function remind(user, { id }) {
    const s = await load(user, id);
    if (!isCreator(user, s)) throw util.forbidden('Solo quien creó la encuesta puede enviar recordatorios');
    if (isClosed(s)) throw bad('La encuesta está cerrada', 'closed');
    if (s.last_remind_at && s.last_remind_at > Date.now() - REMIND_COOLDOWN) throw bad('Ya enviaste un recordatorio hace poco. Intenta de nuevo en unos minutos.', 'too_soon');
    const pending = await pendingIds(s);
    if (!pending.length) return { ok: true, count: 0 };
    // Claim the cooldown atomically: two simultaneous reminders send only one batch of DMs.
    const claimed = await db.run('UPDATE surveys SET last_remind_at = ? WHERE id = ? AND (last_remind_at IS NULL OR last_remind_at <= ?)',
      [Date.now(), s.id, Date.now() - REMIND_COOLDOWN]);
    if (!claimed.changes) throw bad('Ya enviaste un recordatorio hace poco. Intenta de nuevo en unos minutos.', 'too_soon');
    await jobs.schedule('surveys.remind', Date.now(), { surveyId: s.id });
    return { ok: true, count: pending.length };
  }

  async function runRemind({ surveyId, auto, n }) {
    const s = await getSurvey(surveyId);
    if (!s || isClosed(s)) return;
    const creator = await access.getUser(s.creator_id);
    const b = await h.bot();
    const due = s.deadline ? ` antes del ${fmtDate(s.deadline)}` : '';
    for (const uid of await pendingIds(s)) {
      try {
        const { channel } = await conversations.openDm(b, [uid]);
        await bots.post(b.id, channel.id, {
          text: `⏰ Recordatorio: ${safeText(displayName(creator))} te pidió responder la encuesta «${safeText(s.title)}»${due}.`,
          blocks: [{ type: 'survey', surveyId: s.id }],
        });
      } catch (e) { console.error('[surveys] recordatorio', e.message); }
    }
    if (auto) {
      await db.run('UPDATE surveys SET last_remind_at = ? WHERE id = ?', [Date.now(), s.id]);
      const count = Number(n) || 1;
      if (s.reminders === 'daily' && count < MAX_AUTO_REMINDERS) {
        const at = Date.now() + DAY;
        if (!s.deadline || at < s.deadline) await jobs.schedule('surveys.remind', at, { surveyId: s.id, auto: 1, n: count + 1 }, { dedupeKey: `survey-remind:${s.id}` });
      }
    }
  }

  // surveys:get {ids}
  async function getMany(user, { ids }) {
    const list = [...new Set((Array.isArray(ids) ? ids : [ids]).map(String))].slice(0, 100);
    const out = [];
    for (const id of list) {
      const s = await getSurvey(id);
      if (s && (await canView(user, s))) out.push(await userView(s, user));
    }
    return { surveys: out };
  }

  async function listFor(user) {
    const rows = await db.all(`SELECT s.* FROM surveys s WHERE
        (s.target = 'people' AND (s.creator_id = ? OR s.id IN (SELECT survey_id FROM survey_recipients WHERE user_id = ?)))
        OR (s.target = 'channel' AND s.channel_id IN (SELECT channel_id FROM channel_members WHERE user_id = ?))
      ORDER BY s.created_at DESC LIMIT 200`, [user.id, user.id, user.id]);
    const out = [];
    for (const s of rows) if (await canView(user, s)) out.push(await userView(s, user));
    return out;
  }

  // survey:delete {id} — creator only; removes the cards too.
  async function remove(user, { id }) {
    const s = await load(user, id);
    if (!isCreator(user, s)) throw util.forbidden('Solo quien creó la encuesta puede eliminarla');
    const recips = await db.all('SELECT user_id, message_id FROM survey_recipients WHERE survey_id = ?', [s.id]);
    const msgIds = [s.message_id, ...recips.map((r) => r.message_id)].filter(Boolean);
    const audience = s.target === 'people' ? [...recips.map((r) => r.user_id), s.creator_id] : await channelMemberIds(s.channel_id);
    await jobs.cancel(`survey-close:${s.id}`);
    await jobs.cancel(`survey-remind:${s.id}`);
    await db.run('DELETE FROM surveys WHERE id = ?', [s.id]);
    for (const mid of msgIds) { try { await messages.deleteMessage({ trusted: true }, { id: mid }); } catch { /* already gone */ } }
    rt.toUsers(audience, 'survey:deleted', { id: s.id });
    return { ok: true };
  }

  async function onMessageDeleted(messageId) {
    const s = await db.get("SELECT * FROM surveys WHERE target = 'channel' AND message_id = ?", [messageId]);
    if (!s) return;
    await jobs.cancel(`survey-close:${s.id}`);
    await jobs.cancel(`survey-remind:${s.id}`);
    await db.run('DELETE FROM surveys WHERE id = ?', [s.id]);
    rt.toUsers(await channelMemberIds(s.channel_id), 'survey:deleted', { id: s.id });
  }

  jobs.define('surveys.close', async ({ surveyId }) => {
    const s = await getSurvey(surveyId);
    if (s && !s.closed_at) await doClose(s, null);
  });
  jobs.define('surveys.remind', runRemind);

  return {
    TYPE_LABEL, getSurvey, publicView, userView, create, form, respond, results, csv, close, reopen, remind, getMany, listFor, remove,
    onMessageDeleted, isClosed,
  };
}

module.exports = { createSurveys };
