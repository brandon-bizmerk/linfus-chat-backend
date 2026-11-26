// Encuestas: builder validation, channel + people targets (guests), answers per type, required, one editable
// response, anonymity, tracking, results, CSV, reminders, deadline auto-close and authz.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');

let srv; const sockets = [];
let owner; let member; let outsider; let guest; let guest2;
let so; let sm; let sx; let sg; let sg2;
let ids = {};
const ch = {};

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const jobsNow = async () => {
  await srv.ctx.db.run("UPDATE jobs SET run_at = ? WHERE status = 'pending'", [Date.now() - 1]);
  await srv.ctx.jobs.tick();
};
async function createSurvey(s, data) {
  for (let i = 0; i < 4; i++) {
    const r = await s.emitAck('survey:create', data);
    if (r && r.code === 'rate_limited') { await sleep(10500); continue; } // sliding window: wait it out
    if (r && r.error) throw new Error(r.error);
    return r;
  }
  throw new Error('rate limited');
}

test.before(async () => {
  srv = await startServer({ label: 'surveys' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  ch.beta = (await so.ok('channel:create', { name: 'cliente-beta', isPrivate: true })).id;
  member = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [ch.acme] });
  outsider = await invitePerson(owner, { name: 'Olga', email: 'olga@b.co' });
  guest = await invitePerson(owner, { role: 'guest', channelIds: [ch.acme], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  guest2 = await invitePerson(owner, { role: 'guest', channelIds: [ch.beta], company: 'Beta', name: 'Bruno', email: 'bruno@beta.com' });
  ids = { owner: (await me(owner)).id, member: (await me(member)).id, outsider: (await me(outsider)).id, guest: (await me(guest)).id, guest2: (await me(guest2)).id };
  sm = await sock(member); sx = await sock(outsider); sg = await sock(guest); sg2 = await sock(guest2);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

const QUESTIONS = [
  { type: 'short', label: 'Tu cargo', required: true },
  { type: 'paragraph', label: 'Comentarios' },
  { type: 'single', label: 'Canal preferido', options: ['Correo', 'Chat', 'Llamada'], required: true },
  { type: 'multi', label: 'Servicios que usas', options: ['Bodega', 'Transporte', 'Facturación'] },
  { type: 'scale', label: '¿Qué tan satisfecho estás?' },
  { type: 'nps', label: '¿Nos recomendarías?' },
  { type: 'yesno', label: '¿Renovarías?' },
  { type: 'date', label: 'Fecha ideal de reunión' },
];
const base = (extra = {}) => ({ title: 'Satisfacción Q3', description: 'Tres minutos', target: 'channel', channelId: ch.acme, questions: QUESTIONS, ...extra });

async function answersFor(s, surveyId, pick = {}) {
  const f = await s.ok('survey:form', { id: surveyId });
  const q = Object.fromEntries(f.questions.map((x) => [x.label, x]));
  return {
    form: f,
    answers: {
      [q['Tu cargo'].id]: pick.cargo || 'Gerente',
      [q['Canal preferido'].id]: q['Canal preferido'].options[pick.canal ?? 1].id,
      [q['Servicios que usas'].id]: [q['Servicios que usas'].options[0].id, q['Servicios que usas'].options[2].id],
      [q['¿Qué tan satisfecho estás?'].id]: pick.scale ?? 4,
      [q['¿Nos recomendarías?'].id]: pick.nps ?? 9,
      [q['¿Renovarías?'].id]: 'yes',
      [q['Fecha ideal de reunión'].id]: '2026-10-05',
    },
    q,
  };
}

test('builder validation', async () => {
  assert.match((await so.emitAck('survey:create', base({ title: '' }))).error, /título/);
  assert.match((await so.emitAck('survey:create', base({ questions: [] }))).error, /al menos una pregunta/);
  assert.match((await so.emitAck('survey:create', base({ questions: [{ type: 'raro', label: 'x' }] }))).error, /tipo inválido/);
  assert.match((await so.emitAck('survey:create', base({ questions: [{ type: 'single', label: 'x', options: ['uno'] }] }))).error, /dos opciones/);
  assert.match((await so.emitAck('survey:create', base({ deadline: Date.now() - 5 }))).error, /futuro/);
  assert.ok((await sg.emitAck('survey:create', base({ channelId: ch.general }))).error, 'guest cannot post outside its channels');
  assert.ok((await sx.emitAck('survey:create', base())).error, 'non-member cannot post in a private channel');
});

test('channel survey: card, answers of every type, required, one editable response, tracking and results', async () => {
  const r = await createSurvey(sm, base({ shareResults: true }));
  assert.deepEqual(r.message.blocks, [{ type: 'survey', surveyId: r.survey.id }]);
  assert.equal(r.survey.questionCount, 8);
  assert.equal(r.survey.isCreator, true);
  await sg.waitFor('message:new', (m) => m.id === r.message.id);

  const { form, answers, q } = await answersFor(sg, r.survey.id);
  assert.equal(form.answers, null);
  assert.equal(form.survey.canRespond, true);
  assert.equal(form.survey.canSeeResults, false, 'shared results only after answering');
  // required
  const missing = { ...answers }; delete missing[q['Tu cargo'].id];
  assert.match((await sg.emitAck('survey:respond', { id: r.survey.id, answers: missing })).error, /obligatoria/);
  // invalid values
  assert.match((await sg.emitAck('survey:respond', { id: r.survey.id, answers: { ...answers, [q['¿Nos recomendarías?'].id]: 11 } })).error, /no es válida/);
  assert.match((await sg.emitAck('survey:respond', { id: r.survey.id, answers: { ...answers, [q['Fecha ideal de reunión'].id]: 'mañana' } })).error, /no es válida/);
  assert.match((await sg.emitAck('survey:respond', { id: r.survey.id, answers: { ...answers, [q['Canal preferido'].id]: 'o99' } })).error, /no es válida/);

  const ok = await sg.ok('survey:respond', { id: r.survey.id, answers });
  assert.equal(ok.survey.responded, true);
  assert.equal(ok.survey.responseCount, 1);
  await sm.waitFor('survey:updated', (v) => v.id === r.survey.id && v.responseCount === 1);
  // edit (still one response)
  const edited = await sg.ok('survey:respond', { id: r.survey.id, answers: { ...answers, [q['Tu cargo'].id]: 'Directora' } });
  assert.equal(edited.survey.responseCount, 1);
  const again = await sg.ok('survey:form', { id: r.survey.id });
  assert.equal(again.answers[q['Tu cargo'].id], 'Directora');

  const res = await sm.ok('survey:results', { id: r.survey.id });
  assert.equal(res.responseCount, 1);
  assert.deepEqual(res.tracking.responded.map((x) => x.userId), [ids.guest]);
  assert.ok(res.tracking.pending.includes(ids.owner) && !res.tracking.pending.includes(ids.member));
  const stat = Object.fromEntries(res.questions.map((x) => [x.label, x.stats]));
  assert.equal(stat['¿Nos recomendarías?'].nps, 100);
  assert.equal(stat['¿Qué tan satisfecho estás?'].average, 4);
  assert.equal(stat['¿Renovarías?'].counts.yes, 1);
  assert.deepEqual(stat['Tu cargo'].texts, ['Directora']);
  assert.equal(res.responses[0].userId, ids.guest);

  // shared results: respondent sees aggregated data only
  const shared = await sg.ok('survey:results', { id: r.survey.id });
  assert.equal(shared.tracking, null);
  assert.equal(shared.responses, null);

  // CSV (creator only)
  const csv = await member.get(`/api/surveys/${r.survey.id}/export.csv`);
  assert.equal(csv.status, 200);
  assert.match(csv.text, /Persona,Correo,Fecha,Tu cargo/);
  assert.match(csv.text, /Carla,carla@acme\.com,.*Directora,,Chat,"Bodega; Facturación",4,9,Sí,2026-10-05/);
  assert.equal((await guest.get(`/api/surveys/${r.survey.id}/export.csv`)).status, 403);
});

test('anonymous survey: no identities anywhere, not even for the creator', async () => {
  const r = await createSurvey(sm, base({ anonymous: true, title: 'Clima laboral' }));
  const { answers } = await answersFor(sg, r.survey.id, { cargo: 'Analista' });
  await sg.ok('survey:respond', { id: r.survey.id, answers });
  const a2 = await answersFor(so, r.survey.id, { cargo: 'Director', canal: 0 });
  await so.ok('survey:respond', { id: r.survey.id, answers: a2.answers });
  const res = await sm.ok('survey:results', { id: r.survey.id });
  assert.equal(res.tracking, null);
  assert.ok(res.responses.every((x) => x.userId === null && x.at === null));
  const blob = JSON.stringify(res);
  assert.ok(!blob.includes(ids.guest) && !blob.includes(ids.owner), 'no respondent ids');
  const csv = await member.get(`/api/surveys/${r.survey.id}/export.csv`);
  assert.match(csv.text, /^﻿?Respuesta,Tu cargo/);
  assert.ok(!csv.text.includes('Carla') && !csv.text.includes('carla@'));
  // one response per person still enforced (edit replaces)
  await sg.ok('survey:respond', { id: r.survey.id, answers });
  assert.equal((await sm.ok('survey:results', { id: r.survey.id })).responseCount, 2);
});

test('people survey: DMs from Bizmerk Bot; guests only when they share a channel with the sender', async () => {
  assert.match((await sm.emitAck('survey:create', base({ target: 'people', userIds: [ids.guest2] }))).error, /No puedes enviar/);
  assert.match((await sm.emitAck('survey:create', base({ target: 'people', userIds: [] }))).error, /al menos una persona/);
  // a guest can only send to people it can see
  assert.match((await sg.emitAck('survey:create', base({ target: 'people', userIds: [ids.outsider] }))).error, /No puedes enviar/);

  const r = await createSurvey(sm, base({ target: 'people', userIds: [ids.guest, ids.outsider], title: 'Onboarding' }));
  assert.equal(r.message, null);
  const card = await sg.waitFor('message:new', (m) => Array.isArray(m.blocks) && m.blocks.some((b) => b.surveyId === r.survey.id));
  const bot = await srv.ctx.db.get("SELECT id FROM users WHERE bot_key = 'bizmerk'");
  assert.equal(card.userId, bot.id);
  const view = (await sg.ok('surveys:get', { ids: [r.survey.id] })).surveys[0];
  assert.equal(view.canRespond, true);
  assert.equal(view.messageId, card.id, 'recipient view points to their DM card');
  assert.equal(view.audienceCount, null, 'recipients never learn how many people received it');
  assert.equal(view.responseCount, null);
  // not a recipient -> invisible
  assert.deepEqual((await sg2.ok('surveys:get', { ids: [r.survey.id] })).surveys, []);
  assert.deepEqual((await so.ok('surveys:get', { ids: [r.survey.id] })).surveys, [], 'even admins only see surveys sent to them');
  assert.ok((await so.emitAck('survey:respond', { id: r.survey.id, answers: {} })).error);
  assert.equal((await owner.get(`/api/surveys/${r.survey.id}/export.csv`)).status, 404);

  const { answers } = await answersFor(sx, r.survey.id);
  const upd = sg.waitFor('survey:updated', (v) => v.id === r.survey.id);
  const updCreator = sm.waitFor('survey:updated', (v) => v.id === r.survey.id && v.responseCount === 1);
  await sx.ok('survey:respond', { id: r.survey.id, answers });
  const [u1, u2] = await Promise.all([upd, updCreator]);
  assert.equal(u1.audienceCount, null, 'live updates to recipients are redacted too');
  assert.equal(u1.responseCount, null);
  assert.equal(u2.responseCount, 1);
  assert.equal(u2.audienceCount, 2);
  const res = await sm.ok('survey:results', { id: r.survey.id });
  assert.deepEqual(res.tracking.pending, [ids.guest]);
  assert.equal(res.audienceCount, 2);
  // results not shared -> recipients cannot see them
  assert.ok((await sx.emitAck('survey:results', { id: r.survey.id })).error);
});

test('manual reminder + cooldown; automatic daily reminders; deadline auto-close notifies', async () => {
  const r = await createSurvey(sm, base({ deadline: Date.now() + 3 * 24 * 3600e3, reminders: 'daily' }));
  assert.ok(await srv.ctx.db.get('SELECT 1 AS x FROM jobs WHERE dedupe_key = ?', [`survey-remind:${r.survey.id}`]));
  assert.ok(await srv.ctx.db.get('SELECT 1 AS x FROM jobs WHERE dedupe_key = ?', [`survey-close:${r.survey.id}`]));
  assert.ok((await sg.emitAck('survey:remind', { id: r.survey.id })).error, 'only the creator');
  const rr = await sm.ok('survey:remind', { id: r.survey.id });
  assert.equal(rr.count, 2); // owner + guest
  assert.match((await sm.emitAck('survey:remind', { id: r.survey.id })).error, /hace poco/);
  // run the manual job only (leave the scheduled ones alone)
  await srv.ctx.db.run("UPDATE jobs SET run_at = ? WHERE type = 'surveys.remind' AND dedupe_key IS NULL", [Date.now() - 1]);
  await srv.ctx.jobs.tick();
  const reminder = await sg.waitFor('message:new', (m) => /Recordatorio/.test(m.text) && m.blocks && m.blocks[0].surveyId === r.survey.id);
  assert.match(reminder.text, /Mario te pidió responder la encuesta «Satisfacción Q3»/);

  // automatic daily reminder re-schedules itself
  const before = await srv.ctx.db.get('SELECT run_at FROM jobs WHERE dedupe_key = ?', [`survey-remind:${r.survey.id}`]);
  await srv.ctx.db.run('UPDATE jobs SET run_at = ? WHERE dedupe_key = ?', [Date.now() - 1, `survey-remind:${r.survey.id}`]);
  await srv.ctx.jobs.tick();
  const after = await srv.ctx.db.get('SELECT run_at, payload FROM jobs WHERE dedupe_key = ?', [`survey-remind:${r.survey.id}`]);
  assert.ok(after && JSON.parse(after.payload).n === 2 && after.run_at > Date.now(), `rescheduled (was ${before && before.run_at})`);

  // deadline passes -> closed by job, bot notice in thread + DM to the creator
  await srv.ctx.db.run('UPDATE surveys SET deadline = ? WHERE id = ?', [Date.now() - 1, r.survey.id]);
  await jobsNow();
  const s = await srv.ctx.db.get('SELECT closed_at FROM surveys WHERE id = ?', [r.survey.id]);
  assert.ok(s.closed_at);
  await sg.waitFor('message:new', (m) => m.parentId === r.message.id && /se cerró/.test(m.text));
  await sm.waitFor('message:new', (m) => /se cerró/.test(m.text) && m.blocks && m.blocks[0].surveyId === r.survey.id);
  assert.equal(await srv.ctx.db.get('SELECT 1 AS x FROM jobs WHERE dedupe_key = ?', [`survey-remind:${r.survey.id}`]), undefined);
  const { answers } = await answersFor(sg, r.survey.id);
  assert.match((await sg.emitAck('survey:respond', { id: r.survey.id, answers })).error, /cerrada/);
  // reopen with a new deadline
  const re = await sm.ok('survey:reopen', { id: r.survey.id, deadline: Date.now() + 3600e3 });
  assert.equal(re.survey.closed, false);
  await sg.ok('survey:respond', { id: r.survey.id, answers });
});

test('authz: outsiders and other guests never see channel surveys, results or events', async () => {
  const r = await createSurvey(sm, base({ title: 'Privada' }));
  for (const s of [sx, sg2]) {
    assert.deepEqual((await s.ok('surveys:get', { ids: [r.survey.id] })).surveys, []);
    assert.ok((await s.emitAck('survey:form', { id: r.survey.id })).error);
    assert.ok((await s.emitAck('survey:results', { id: r.survey.id })).error);
    assert.ok((await s.emitAck('survey:respond', { id: r.survey.id, answers: {} })).error);
    assert.ok((await s.emitAck('survey:close', { id: r.survey.id })).error);
    const list = await s.ok('polls:list', {});
    assert.ok(!list.items.some((i) => i.id === r.survey.id));
  }
  await sleep(50);
  assert.ok(![...sx.events, ...sg2.events].some((e) => e.ev.startsWith('survey') && e.payload && e.payload.id === r.survey.id));
  assert.ok((await sg.emitAck('survey:results', { id: r.survey.id })).error, 'members only see results when shared');
  assert.ok((await sg.emitAck('survey:close', { id: r.survey.id })).error, 'only the creator closes');
});

test('delete survey removes its cards', async () => {
  const r = await createSurvey(sm, base({ title: 'Borrar' }));
  assert.ok((await sg.emitAck('survey:delete', { id: r.survey.id })).error);
  await sm.ok('survey:delete', { id: r.survey.id });
  const m = await srv.ctx.db.get('SELECT deleted FROM messages WHERE id = ?', [r.message.id]);
  assert.equal(m.deleted, 1);
  assert.deepEqual((await sm.ok('surveys:get', { ids: [r.survey.id] })).surveys, []);
});

test('polls:list includes surveys I created, received or can answer', async () => {
  const mine = await sm.ok('polls:list', {});
  assert.ok(mine.items.some((i) => i.kind === 'survey' && i.isCreator));
  const g = await sg.ok('polls:list', {});
  assert.ok(g.items.filter((i) => i.kind === 'survey').every((i) => i.channelId === ch.acme || i.target === 'people'));
});
