// Pendientes bot: /pendientes output (sections, order by priority + due, filters, per person / channel), DM answers,
// channel mentions that never leak member-only tasks or hidden people, the optional AI layer (tools scoped to what
// the asker — and every reader — can see) and the 8:00 local daily digest.
delete process.env.ANTHROPIC_API_KEY;
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');
const { createMock } = require('../ai/mock-anthropic');
const llm = require('../../src/features/ai/llm');
const due = require('../../src/features/tasks/due');

const BOT = 'usr_pendientes';
const BOG = 'America/Bogota';
let srv; const sockets = [];
let owner; let member; let outsider; let guest;
let so; let sm; let sx; let sg;
const ids = {}; const ch = {}; const T = {};
const mock = createMock();

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const create = async (s, data) => (await s.ok('task:create', data)).task;
const pending = async (s, text, channelId = ch.general) => (await s.ok('tasks:pending', { channelId, text })).text;
const day = (n) => due.addDaysKey(due.todayKey(Date.now(), BOG), n);

async function botReply({ channelId, parentId = null, afterAt = 0, ms = 6000 }) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const row = parentId
      ? await srv.ctx.db.get('SELECT * FROM messages WHERE parent_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 1', [parentId, BOT])
      : await srv.ctx.db.get('SELECT * FROM messages WHERE channel_id = ? AND user_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1', [channelId, BOT, afterAt]);
    if (row) return row;
    await sleep(40);
  }
  throw new Error('no reply from Pendientes');
}

test.before(async () => {
  srv = await startServer({ label: 'tasks-bot' });
  owner = await setupWorkspace(srv.base, { name: 'Dueña Bizmerk' });
  so = await sock(owner);
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  ch.interno = (await so.ok('channel:create', { name: 'interno', isPrivate: true })).id;
  member = await invitePerson(owner, { name: 'Mario Rojas', email: 'mario@b.co', channelIds: [ch.acme] });
  outsider = await invitePerson(owner, { name: 'Olga Pérez', email: 'olga@b.co' });
  guest = await invitePerson(owner, { role: 'guest', channelIds: [ch.acme], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  for (const [k, c] of Object.entries({ owner, member, outsider, guest })) ids[k] = (await me(c)).id;
  await srv.ctx.db.run('UPDATE users SET tz = ? WHERE is_bot = 0', [BOG]);
  sm = await sock(member); sx = await sock(outsider); sg = await sock(guest);

  // owner's personal work
  T.lowLate = await create(so, { title: 'Archivar facturas viejas', priority: 'low', dueDate: day(-3), assigneeIds: [ids.owner] });
  T.urgLate = await create(so, { title: 'Responder queja del cliente', priority: 'urgent', dueDate: day(-1), assigneeIds: [ids.owner] });
  T.today = await create(so, { title: 'Aprobar copy de Instagram', priority: 'high', dueDate: day(0) });
  T.week = await create(so, { title: 'Preparar reporte semanal', priority: 'normal', dueDate: day(3) });
  T.nodate = await create(so, { title: 'Ideas para el blog', priority: 'normal' });
  T.stalled = await create(so, { title: 'Rediseño del logo', status: 'doing', dueDate: day(20) });
  await srv.ctx.db.run('UPDATE tasks SET updated_at = ? WHERE id = ?', [Date.now() - 9 * 86400e3, T.stalled.id]);
  T.secret = await create(so, { title: 'Despido confidencial', priority: 'urgent', dueDate: day(-2), channelId: ch.interno, assigneeIds: [ids.owner] });
  // shared channel work
  T.acmeLate = await create(so, { title: 'Banner Black Friday ACME', priority: 'high', dueDate: day(-1), channelId: ch.acme, assigneeIds: [ids.member, ids.guest] });
  T.acmeOpen = await create(sm, { title: 'Pauta ACME noviembre', priority: 'normal', dueDate: day(2), channelId: ch.acme });
  T.olga = await create(so, { title: 'Nómina de Olga', priority: 'high', dueDate: day(0), assigneeIds: [ids.outsider] });
});
test.after(async () => { llm.setClientFactory(null); sockets.forEach((s) => s.close()); await srv.stop(); });

test('parse: deterministic intents in Spanish', async () => {
  const bot = srv.ctx.tasks.bot;
  const ow = await srv.ctx.access.getUser(ids.owner);
  assert.deepEqual((({ scope, only, personId }) => ({ scope, only, personId }))((await bot.parse('¿qué tiene atrasado Mario?', ow))), { scope: 'person', only: 'overdue', personId: ids.member });
  assert.equal((await bot.parse('qué debo hacer hoy', ow)).kind, 'plan');
  assert.equal((await bot.parse('', ow)).scope, 'me');
  const s = (await bot.parse('busca tareas de la campaña navidad', ow));
  assert.equal(s.kind, 'search');
  assert.equal(s.q, 'campana navidad');
  assert.equal((await bot.parse('equipo sin asignar', ow)).scope, 'all');
  assert.equal((await bot.parse('cómo va todo con el cliente', ow)).confident, false);
});

test('/pendientes: sections in order, priority then due date, only the caller gets the ephemeral answer', async () => {
  const mark = sm.events.length;
  const eph = so.waitFor('message:ephemeral', (p) => p.userId === BOT && p.channelId === ch.general);
  const text = await pending(so, '');
  const e = await eph;
  assert.equal(e.text, text);
  const pos = (s) => { const i = text.indexOf(s); assert.ok(i >= 0, `missing "${s}" in:\n${text}`); return i; };
  assert.ok(pos('Tus pendientes') < pos('Atrasadas'));
  assert.ok(pos('Atrasadas') < pos('Para hoy') && pos('Para hoy') < pos('Esta semana') && pos('Esta semana') < pos('Estancadas'));
  // inside Atrasadas: urgent before low (priority first), and the interno task the owner can see
  assert.ok(pos('Despido confidencial') < pos('Archivar facturas viejas'));
  assert.ok(pos('Responder queja del cliente') < pos('Archivar facturas viejas'));
  assert.ok(pos('Responder queja del cliente') < pos('Para hoy'));
  assert.ok(pos('Aprobar copy de Instagram') > pos('Para hoy'));
  assert.ok(pos('Preparar reporte semanal') > pos('Esta semana'));
  assert.ok(pos('Rediseño del logo') > pos('Estancadas'));
  assert.match(text, /venció ayer/);
  assert.match(text, /🔴/);
  assert.ok(!text.includes('Nómina de Olga'), 'not mine');
  assert.ok(!text.includes('Ideas para el blog'), 'undated tasks are not pending for a date');
  await sleep(100);
  assert.ok(!sm.events.slice(mark).some((x) => x.ev === 'message:ephemeral'), 'nobody else gets it');
  assert.equal((await srv.ctx.db.get('SELECT COUNT(*) AS n FROM messages WHERE user_id = ?', [BOT])).n, 0, 'nothing stored');
});

test('/pendientes filters, per person, per channel, search and help', async () => {
  const late = await pending(so, 'atrasadas');
  assert.match(late, /Atrasadas/);
  assert.ok(!/Para hoy|Esta semana/.test(late));
  const mario = await pending(so, `<@${ids.member}>`);
  assert.match(mario, /Pendientes de Mario Rojas/);
  assert.match(mario, /Banner Black Friday ACME/);
  assert.ok(!mario.includes('Responder queja'));
  const chan = await pending(so, 'canal', ch.acme);
  assert.match(chan, /Banner Black Friday ACME/);
  assert.match(chan, /Pauta ACME noviembre/);
  assert.match(chan, /Sin asignar/);
  assert.ok(!chan.includes('Despido'));
  const found = await pending(so, 'buscar banner');
  assert.match(found, /Banner Black Friday ACME/);
  assert.match(await pending(so, 'ayuda'), /\/pendientes @persona/);
  const olga = await pending(so, 'qué tiene Olga para hoy');
  assert.match(olga, /Nómina de Olga/);
});

test('guests: /pendientes only covers their channels and never reveals hidden people', async () => {
  const all = await pending(sg, 'equipo', ch.acme);
  assert.match(all, /Banner Black Friday ACME/);
  for (const hidden of ['Despido', 'Responder queja', 'Nómina de Olga', 'Aprobar copy']) assert.ok(!all.includes(hidden), hidden);
  const olga = await pending(sg, `<@${ids.outsider}>`, ch.acme);
  assert.ok(!olga.includes('Olga') && !olga.includes('Nómina'), olga);
  const r = await sg.emitAck('tasks:pending', { channelId: ch.interno, text: '' });
  assert.ok(r.error);
});

test('mention in a shared channel: only tasks every reader can see', async () => {
  const q = (await so.ok('message:send', { channelId: ch.acme, text: `<@${BOT}> mis atrasadas` })).message;
  const reply = await botReply({ parentId: q.id });
  assert.ok(!reply.text.includes('Despido confidencial'), 'interno task never reaches a channel with guests');
  assert.ok(!reply.text.includes('Responder queja'), 'personal task never reaches the channel');
  assert.match(reply.text, /Banner Black Friday ACME|Nada atrasado/);
  const q2 = (await sm.ok('message:send', { channelId: ch.acme, text: `<@${BOT}>` })).message;
  const r2 = await botReply({ parentId: q2.id });
  assert.match(r2.text, /Pendientes en/);
  assert.match(r2.text, /Banner Black Friday ACME/);
  assert.match(r2.text, /Carla/);
});

test('DM with Pendientes answers with the requester visibility', async () => {
  const { channel } = await srv.ctx.conversations.openDm(await srv.ctx.access.getUser(ids.guest), [BOT]);
  const at = Date.now();
  await sg.ok('message:send', { channelId: channel.id, text: 'atrasadas' });
  const reply = await botReply({ channelId: channel.id, afterAt: at });
  assert.match(reply.text, /Banner Black Friday ACME/);
  assert.ok(!reply.text.includes('Despido'));
});

test('AI layer: free-form questions use tools that only return visible tasks', async () => {
  llm.setClientFactory(() => mock.client);
  mock.reset();
  mock.push({ tools: [{ name: 'list_tasks', input: { scope: 'all' } }] }, { text: 'Tienes *1* tarea atrasada con ACME.' });
  const { channel } = await srv.ctx.conversations.openDm(await srv.ctx.access.getUser(ids.guest), [BOT]);
  const at = Date.now();
  await sg.ok('message:send', { channelId: channel.id, text: '¿cómo vamos con el cliente?' });
  const reply = await botReply({ channelId: channel.id, afterAt: at });
  assert.equal(reply.text, 'Tienes *1* tarea atrasada con ACME.');
  const toolMsg = mock.calls[1].params.messages.at(-1);
  const out = toolMsg.content[0].content;
  assert.match(out, /Banner Black Friday ACME/);
  for (const hidden of ['Despido', 'Responder queja', 'Nómina', 'Aprobar copy']) assert.ok(!out.includes(hidden), hidden);

  // mention in a shared channel: even the owner's own tasks are filtered by the readers (guest Carla)
  mock.reset();
  mock.push({ tools: [{ name: 'list_tasks', input: { scope: 'mine' } }, { name: 'search_tasks', input: { query: 'despido' } }] }, { text: 'Listo.' });
  const q = (await so.ok('message:send', { channelId: ch.acme, text: `<@${BOT}> ¿cómo me va esta temporada?` })).message;
  await botReply({ parentId: q.id });
  const results = mock.calls[1].params.messages.at(-1).content.map((c) => c.content).join('\n');
  assert.ok(!results.includes('Despido') && !results.includes('Responder queja'), results);
  assert.match(mock.calls[0].params.messages[0].content, /leerán todas las personas/);
  llm.setClientFactory(null);
});

test('daily digest: opt-in, scheduled at 8:00 local time, delivered by DM', async () => {
  const r = await so.ok('tasks:prefs', { digest: true });
  assert.equal(r.digest, true);
  assert.equal(r.nextAt, due.nextLocalTime(Date.now(), BOG, 8, 0));
  const job = await srv.ctx.jobs.get(`tasks.digest:${ids.owner}`);
  assert.ok(job);
  await srv.ctx.db.run('UPDATE jobs SET run_at = ? WHERE id = ?', [Date.now() - 1, job.id]);
  const at = Date.now();
  await srv.ctx.jobs.tick();
  const dm = await srv.ctx.db.get("SELECT c.id FROM channels c WHERE c.type = 'dm' AND c.dm_key = ?", [[ids.owner, BOT].sort().join(',')]);
  assert.ok(dm, 'DM with Pendientes created');
  const msg = await botReply({ channelId: dm.id, afterAt: at });
  assert.match(msg.text, /Buenos días/);
  assert.match(msg.text, /Responder queja del cliente/);
  const next = await srv.ctx.jobs.get(`tasks.digest:${ids.owner}`);
  assert.ok(next && next.status === 'pending' && next.run_at > Date.now(), 'rescheduled for tomorrow');
  await so.ok('tasks:prefs', { digest: false });
  assert.equal(await srv.ctx.jobs.get(`tasks.digest:${ids.owner}`), undefined);
  assert.equal(so.bootstrap.tasks.botId, BOT);
});
