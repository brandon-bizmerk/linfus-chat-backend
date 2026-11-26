// Regression tests for the polls review findings #6–#9 (server privacy rules) and #10–#12 (client store / dashboard).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');

let srv; const sockets = [];
let owner; let member; let outsider; let carla; let gina;
let so; let sm; let sx; let sc; let sgi;
let ids = {};
const ch = {};

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const retry = async (s, ev, data) => {
  for (let i = 0; i < 4; i++) {
    const r = await s.emitAck(ev, data);
    if (r && r.code === 'rate_limited') { await sleep(10500); continue; }
    if (r && r.error) throw new Error(`${ev}: ${r.error}`);
    return r;
  }
  throw new Error('rate limited');
};
const evFor = (s, prefix, id) => s.events.filter((e) => e.ev.startsWith(prefix) && e.payload && e.payload.id === id);
const opts = [{ label: 'Lunes' }, { label: 'Martes' }];

test.before(async () => {
  srv = await startServer({ label: 'polls-fixes' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.c6 = (await so.ok('channel:create', { name: 'cliente-seis', isPrivate: true })).id;
  ch.c7 = (await so.ok('channel:create', { name: 'cliente-siete', isPrivate: true })).id;
  ch.c9 = (await so.ok('channel:create', { name: 'cliente-nueve', isPrivate: true })).id;
  ch.pub = (await so.ok('channel:create', { name: 'anuncios', isPrivate: false })).id;
  member = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [ch.c6, ch.c7, ch.c9, ch.pub] });
  outsider = await invitePerson(owner, { name: 'Olga', email: 'olga@b.co' });
  carla = await invitePerson(owner, { role: 'guest', channelIds: [ch.c6, ch.c7], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  gina = await invitePerson(owner, { role: 'guest', channelIds: [ch.c9], company: 'Gamma', name: 'Gina', email: 'gina@gamma.com' });
  ids = { owner: (await me(owner)).id, member: (await me(member)).id, outsider: (await me(outsider)).id, carla: (await me(carla)).id, gina: (await me(gina)).id };
  sm = await sock(member); sx = await sock(outsider); sc = await sock(carla); sgi = await sock(gina);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

// ---------------------------------------------------------------- #6
test('#6 a creator removed from a private channel stops receiving creator-only live results', async () => {
  const r = await retry(sc, 'poll:create', { channelId: ch.c6, question: '¿Cuándo?', options: opts, resultsMode: 'creator' });
  // still a member: the creator gets the private live view
  await sm.ok('poll:vote', { id: r.poll.id, optionId: r.poll.options[0].id });
  const live = await sc.waitFor('poll:updated', (p) => p.id === r.poll.id && p.totalVotes === 1);
  assert.equal(live.resultsVisible, true);

  await so.ok('channel:remove', { channelId: ch.c6, userId: ids.carla });
  await sleep(100);
  sc.events.length = 0;
  await so.ok('poll:vote', { id: r.poll.id, optionId: r.poll.options[1].id });
  await sm.waitFor('poll:updated', (p) => p.id === r.poll.id && p.voterCount === 2);
  await sleep(150);
  assert.deepEqual(evFor(sc, 'poll', r.poll.id), [], 'removed creator receives nothing');
  assert.deepEqual((await sc.ok('polls:get', { ids: [r.poll.id] })).polls, []);
  assert.ok((await sc.emitAck('poll:close', { id: r.poll.id })).error, 'removed creator cannot manage');
});

// ---------------------------------------------------------------- #7
test('#7 shared results of a people survey never expose counts to recipients', async () => {
  const r = await retry(sm, 'survey:create', {
    title: 'Clientes', target: 'people', userIds: [ids.carla, ids.outsider], shareResults: true,
    questions: [
      { type: 'single', label: 'Canal', options: ['Correo', 'Chat'], required: true },
      { type: 'nps', label: 'NPS' },
      { type: 'short', label: 'Comentario' },
    ],
  });
  const f = await sx.ok('survey:form', { id: r.survey.id });
  const [qc, qn, qt] = f.questions;
  await sx.ok('survey:respond', { id: r.survey.id, answers: { [qc.id]: qc.options[0].id, [qn.id]: 10, [qt.id]: 'Muy bien' } });
  await sc.ok('survey:respond', { id: r.survey.id, answers: { [qc.id]: qc.options[1].id, [qn.id]: 3 } });

  const res = await sc.ok('survey:results', { id: r.survey.id });
  assert.equal(res.redacted, true);
  assert.equal(res.responseCount, null, 'no total response count');
  assert.equal(res.audienceCount, null);
  assert.equal(res.survey.responseCount, null);
  for (const q of res.questions) {
    assert.equal(q.stats.answered, null, `no answered count (${q.label})`);
    assert.equal(q.stats.counts, undefined, `no bucket counts (${q.label})`);
  }
  assert.deepEqual(res.questions[0].stats.pct, { o1: 50, o2: 50 });
  assert.equal(res.questions[1].stats.nps, 0);
  assert.equal(res.questions[1].stats.promoters, 50);
  assert.equal(res.questions[2].stats.texts, null, 'free texts stay with the creator');

  const full = await sm.ok('survey:results', { id: r.survey.id });
  assert.equal(full.redacted, false);
  assert.equal(full.responseCount, 2);
  assert.equal(full.questions[0].stats.answered, 2);
  assert.deepEqual(full.questions[0].stats.counts, { o1: 1, o2: 1 });
});

// ---------------------------------------------------------------- #8
test('#8 public-channel non-members (incl. admins) cannot read, manage or receive polls and surveys', async () => {
  const admin2 = await invitePerson(owner, { name: 'Ana', email: 'ana@b.co' });
  const adminId = (await me(admin2)).id;
  await srv.ctx.db.run("UPDATE users SET role = 'admin' WHERE id = ?", [adminId]);
  const sa = await sock(admin2);

  const p = await retry(sm, 'poll:create', { channelId: ch.pub, question: '¿Público?', options: opts });
  const s = await retry(sm, 'survey:create', { title: 'Pública', target: 'channel', channelId: ch.pub, shareResults: true, questions: [{ type: 'yesno', label: '¿Sí?' }] });
  // the outsider opens the channel as a preview (joins the preview room)
  await sx.ok('history', { channelId: ch.pub });
  sx.events.length = 0;

  assert.deepEqual((await sx.ok('polls:get', { ids: [p.poll.id] })).polls, []);
  assert.equal((await outsider.get(`/api/polls/${p.poll.id}/export.csv`)).status, 404);
  assert.deepEqual((await sx.ok('surveys:get', { ids: [s.survey.id] })).surveys, []);
  assert.ok((await sx.emitAck('survey:form', { id: s.survey.id })).error);
  assert.ok((await sx.emitAck('survey:results', { id: s.survey.id })).error);
  assert.ok(!(await sx.ok('polls:list', {})).items.some((i) => i.id === p.poll.id || i.id === s.survey.id));
  for (const ev of ['poll:close', 'poll:remind', 'poll:reopen']) assert.ok((await sa.emitAck(ev, { id: p.poll.id })).error, `non-member admin: ${ev}`);

  await sm.ok('poll:vote', { id: p.poll.id, optionId: p.poll.options[0].id });
  const f = await sm.ok('survey:form', { id: s.survey.id });
  await sm.ok('survey:respond', { id: s.survey.id, answers: { [f.questions[0].id]: 'yes' } });
  await so.waitFor('poll:updated', (v) => v.id === p.poll.id && v.totalVotes === 1);
  await so.waitFor('survey:updated', (v) => v.id === s.survey.id && v.responseCount === 1);
  await sleep(150);
  assert.deepEqual([...evFor(sx, 'poll', p.poll.id), ...evFor(sx, 'survey', s.survey.id)], [], 'previewers receive no feature payloads');
  // members still can
  assert.equal((await so.ok('polls:get', { ids: [p.poll.id] })).polls.length, 1);
});

// ---------------------------------------------------------------- #9
test('#9 a guest who loses the shared channel with the sender loses the people survey', async () => {
  const r = await retry(sm, 'survey:create', { title: 'Gamma', target: 'people', userIds: [ids.gina, ids.outsider], reminders: 'none', questions: [{ type: 'yesno', label: '¿Sí?' }] });
  assert.equal((await sgi.ok('surveys:get', { ids: [r.survey.id] })).surveys.length, 1, 'eligible at creation');

  await so.ok('channel:remove', { channelId: ch.c9, userId: ids.gina });
  await sleep(100);
  sgi.events.length = 0;
  assert.deepEqual((await sgi.ok('surveys:get', { ids: [r.survey.id] })).surveys, []);
  assert.ok((await sgi.emitAck('survey:form', { id: r.survey.id })).error);
  const q = (await sx.ok('survey:form', { id: r.survey.id })).questions[0];
  assert.ok((await sgi.emitAck('survey:respond', { id: r.survey.id, answers: { [q.id]: 'yes' } })).error, 'cannot answer');
  assert.ok(!(await sgi.ok('polls:list', {})).items.some((i) => i.id === r.survey.id));

  await sx.ok('survey:respond', { id: r.survey.id, answers: { [q.id]: 'no' } });
  await sm.waitFor('survey:updated', (v) => v.id === r.survey.id && v.responseCount === 1);
  await sleep(150);
  assert.deepEqual(evFor(sgi, 'survey', r.survey.id), [], 'no live updates');

  const rr = await sm.ok('survey:remind', { id: r.survey.id });
  assert.equal(rr.count, 0, 'not counted as pending');
  await srv.ctx.db.run("UPDATE jobs SET run_at = ? WHERE status = 'pending'", [Date.now() - 1]);
  await srv.ctx.jobs.tick();
  const bot = await srv.ctx.db.get("SELECT id FROM users WHERE bot_key = 'bizmerk'");
  const dms = await srv.ctx.db.all(`SELECT m.text FROM messages m JOIN channel_members cm ON cm.channel_id = m.channel_id AND cm.user_id = ?
    WHERE m.user_id = ? AND m.blocks LIKE ?`, [ids.gina, bot.id, `%${r.survey.id}%`]);
  assert.ok(!dms.some((m) => /Recordatorio/.test(m.text)), 'no reminder DM');
  const res = await sm.ok('survey:results', { id: r.survey.id });
  assert.ok(!res.tracking.pending.includes(ids.gina));
});

// ---------------------------------------------------------------- client store (#10, #11) and dashboard (#12)
// The client modules have no imports: load them as ES modules from source (no "type": "module" warning).
const modUrl = (rel) => `data:text/javascript,${encodeURIComponent(fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'js', 'features', 'polls', rel), 'utf8'))}`;

function fakeApp(views) {
  const handlers = new Map();
  const calls = [];
  const socket = {
    on(ev, fn) { handlers.set(ev, fn); },
    async emitAck(ev, data) {
      calls.push({ ev, data });
      if (ev === 'polls:get') return { polls: data.ids.map((id) => views.poll[id]).filter(Boolean) };
      if (ev === 'surveys:get') return { surveys: data.ids.map((id) => views.survey[id]).filter(Boolean) };
      if (ev === 'survey:results') return { survey: views.survey[data.id], questions: [] };
      return {};
    },
  };
  const state = { me: { id: 'u1' }, connected: true, subscribe() {}, isMember: () => true };
  return { app: { socket, state }, emit: (ev, p) => handlers.get(ev)(p), calls };
}
const settle = () => sleep(60);

const pollFull = (extra = {}) => ({ id: 'pol1', kind: 'poll', channelId: 'c1', creatorId: 'u2', closed: false, resultsVisible: true, mine: [], canVote: true, canManage: false, canAddOption: false, ...extra });
const pollBroadcast = (extra = {}) => { const v = pollFull(extra); for (const k of ['mine', 'canVote', 'canManage', 'canAddOption']) delete v[k]; return v; };
const surveyFull = (extra = {}) => ({ id: 'srv1', kind: 'survey', closed: false, responded: false, canRespond: true, isCreator: false, canSeeResults: false, ...extra });
const surveyBroadcast = (extra = {}) => { const v = surveyFull(extra); for (const k of ['responded', 'canRespond', 'isCreator', 'canSeeResults']) delete v[k]; return v; };

test('#10 entries introduced by a broadcast are fetched (with per-user fields) when accessed', async () => {
  const { createStore } = await import(modUrl('store.js'));
  const views = { poll: { pol1: pollFull() }, survey: { srv1: surveyFull() } };
  const f = fakeApp(views);
  const store = createStore(f.app);
  f.emit('poll:updated', pollBroadcast());
  f.emit('survey:updated', surveyBroadcast());
  store.poll('pol1'); store.survey('srv1');
  await settle();
  assert.ok(f.calls.some((c) => c.ev === 'polls:get' && c.data.ids.includes('pol1')), 'poll fetched');
  assert.ok(f.calls.some((c) => c.ev === 'surveys:get' && c.data.ids.includes('srv1')), 'survey fetched');
  assert.equal(store.poll('pol1').canVote, true);
  assert.equal(store.survey('srv1').canRespond, true);
  // complete entries are not refetched on access
  const n = f.calls.length;
  store.poll('pol1'); store.survey('srv1');
  await settle();
  assert.equal(f.calls.length, n);
});

test('#11 close -> reopen broadcasts refresh per-user permissions', async () => {
  const { createStore } = await import(modUrl('store.js'));
  const views = { poll: { pol1: pollFull() }, survey: { srv1: surveyFull() } };
  const f = fakeApp(views);
  const store = createStore(f.app);
  store.setPoll(pollFull()); store.setSurvey(surveyFull());
  views.poll.pol1 = pollFull({ closed: true, canVote: false });
  views.survey.srv1 = surveyFull({ closed: true, canRespond: false });
  f.emit('poll:updated', pollBroadcast({ closed: true }));
  f.emit('survey:updated', surveyBroadcast({ closed: true }));
  assert.equal(store.poll('pol1').canVote, false);
  assert.equal(store.survey('srv1').canRespond, false);
  await settle();
  views.poll.pol1 = pollFull();
  views.survey.srv1 = surveyFull();
  f.emit('poll:updated', pollBroadcast({ closed: false }));
  f.emit('survey:updated', surveyBroadcast({ closed: false }));
  await settle();
  assert.equal(store.poll('pol1').canVote, true, 'poll can be voted again');
  assert.equal(store.survey('srv1').canRespond, true, 'survey can be answered again');
});

test('#12 the dashboard does not reload itself; it reloads once per external update and stops when disposed', async () => {
  const { createStore } = await import(modUrl('store.js'));
  const { liveReload } = await import(modUrl('live-reload.js'));
  const views = { poll: {}, survey: { srv1: surveyFull({ isCreator: true }) } };
  const f = fakeApp(views);
  const store = createStore(f.app);
  let loads = 0;
  const load = async () => { loads++; const data = await f.app.socket.emitAck('survey:results', { id: 'srv1' }); store.setSurvey(data.survey); };
  await load();
  const stop = liveReload(store, 'survey', 'srv1', load, 100);
  await sleep(700);
  assert.equal(loads, 1, 'no self-sustaining reload loop');
  f.emit('survey:updated', surveyBroadcast({ responseCount: 1 }));
  f.emit('survey:updated', surveyBroadcast({ responseCount: 2 }));
  await sleep(400);
  assert.equal(loads, 2, 'one debounced reload per burst of external updates');
  await sleep(500);
  assert.equal(loads, 2, 'and it does not loop afterwards');
  f.emit('survey:updated', surveyBroadcast({ responseCount: 3 }));
  stop();
  await sleep(300);
  assert.equal(loads, 2, 'pending reload cancelled on dispose');
});
