// Claude review of the Workflow Builder (feature #12): regressions for the findings fixed in this review.
//  R1 "Quién puede usarlo: solo miembros" was ignored by the "alguien se une al canal" trigger (guests got member-only content)
//  R2 a member could make the workflow bot post where they cannot post (admin-only channels, public channels they are not in)
//  R3 a creator removed from a private channel kept receiving its messages through their own workflow
//  R4 form answers / webhook values could inject disguised links (<https://evil|Factura>) into the bot's messages
//  R5 an incoming webhook variable named like an Object property ("constructor") answered 500
//  R6 run history showed collaborators / admins the names of private channels they are not in
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, Client, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');

let srv; let owner; let member; let guest;
let so; let sm; let sg;
let memberId; let guestId;
let general; let acme;
const sockets = [];
const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const botRows = async (channelId) => {
  const { db } = srv.ctx;
  const bot = await db.get("SELECT id FROM users WHERE bot_key = 'workflows'");
  return bot ? await db.all('SELECT * FROM messages WHERE channel_id = ? AND user_id = ?', [channelId, bot.id]) : [];
};
const runsOf = async (wfId) => srv.ctx.db.all('SELECT * FROM workflow_runs WHERE workflow_id = ?', [wfId]);
const dmBetweenBotAnd = async (userId) => {
  const { db } = srv.ctx;
  const bot = await db.get("SELECT id FROM users WHERE bot_key = 'workflows'");
  if (!bot) return [];
  return await db.all(`SELECT m.* FROM messages m JOIN channels c ON c.id = m.channel_id AND c.type = 'dm'
    WHERE m.user_id = ? AND EXISTS (SELECT 1 FROM channel_members WHERE channel_id = c.id AND user_id = ?)`, [bot.id, userId]);
};

test.before(async () => {
  srv = await startServer({ label: 'wf-review-claude' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  general = so.bootstrap.channels.find((c) => c.name === 'general');
  acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).channel;
  member = await invitePerson(owner, { name: 'Mario', email: 'mario@bizmerk.co' });
  guest = await invitePerson(owner, { role: 'guest', channelIds: [acme.id], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  memberId = (await me(member)).id; guestId = (await me(guest)).id;
  sm = await sock(member); sg = await sock(guest);
  await so.ok('channel:add', { channelId: acme.id, userIds: [memberId] });
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('R1 a member-joined workflow limited to members never runs for a guest who joins', async () => {
  const proyecto = (await so.ok('channel:create', { name: 'proyecto-acme', isPrivate: true })).channel;
  const { workflow: wf } = await so.ok('workflow:create', {
    name: 'Bienvenida interna', runAccess: 'members', trigger: { type: 'member_joined', channelId: proyecto.id },
    steps: [{ type: 'message', target: 'actor', text: 'Datos internos: margen 40%, enlace al drive del equipo' }],
  });
  await so.ok('workflow:publish', { id: wf.id });
  await so.ok('channel:add', { channelId: proyecto.id, userIds: [guestId] });
  await sleep(400);
  assert.deepEqual((await dmBetweenBotAnd(guestId)).filter((m) => /Datos internos/.test(m.text)).map((m) => m.text), [], 'the guest received member-only content');
  assert.equal((await runsOf(wf.id)).length, 0, 'no run for a guest');
  // members still get it
  await so.ok('channel:add', { channelId: proyecto.id, userIds: [memberId] });
  await sm.waitFor('message:new', (m) => /Datos internos/.test(m.text));
});

test('R2 a member cannot make the workflow bot post where they cannot post', async () => {
  const anuncios = (await so.ok('channel:create', { name: 'anuncios-oficiales' })).channel;
  await so.ok('channel:add', { channelId: anuncios.id, userIds: [memberId] });
  await so.ok('channel:update', { channelId: anuncios.id, postingPolicy: 'admins' });
  const rrhh = (await so.ok('channel:create', { name: 'rrhh-publico' })).channel; // public, Mario is not in it
  assert.equal((await sm.emitAck('message:send', { channelId: anuncios.id, text: 'hola' })).code !== undefined, true, 'Mario cannot post there himself');

  const { workflow: wf } = await sm.ok('workflow:create', { name: 'Altavoz', trigger: { type: 'shortcut', channelId: general.id } });
  const toAnuncios = await sm.emitAck('workflow:save', { id: wf.id, steps: [{ type: 'message', target: 'channel', channel: anuncios.id, text: 'Aviso oficial: hoy no se trabaja' }] });
  assert.equal(toAnuncios.code, 'bad_channel', 'admin-only channel accepted as a target');
  const toRrhh = await sm.emitAck('workflow:save', { id: wf.id, steps: [{ type: 'message', target: 'channel', channel: rrhh.id, text: 'x' }] });
  assert.equal(toRrhh.code, 'bad_channel', 'public channel the member is not in accepted as a target');

  // a channel chosen at run time (webhook variable) must also be one the creator can post in
  const { workflow: hook } = await sm.ok('workflow:create', {
    name: 'Webhook a canal', trigger: { type: 'webhook', variables: [{ key: 'canal', type: 'channel' }] },
    steps: [{ type: 'message', target: 'channel', channel: '{{webhook.canal}}', text: 'Aviso oficial por webhook' }],
  });
  const pub = await sm.ok('workflow:publish', { id: hook.id });
  const anon = new Client(srv.base);
  const r = await anon.post(pub.workflow.webhookPath, { canal: anuncios.id });
  assert.equal(r.status, 200);
  const end = Date.now() + 4000;
  while (Date.now() < end && !(await runsOf(hook.id)).some((x) => x.status === 'failed' || x.status === 'completed')) await sleep(50);
  assert.deepEqual((await botRows(anuncios.id)).map((m) => m.text), [], 'the bot posted in an admin-only channel for a member');
  assert.equal((await runsOf(hook.id))[0].status, 'failed');
});

test('R3 a creator removed from a private channel no longer receives its messages through their workflow', async () => {
  const ventas = (await so.ok('channel:create', { name: 'ventas-confidencial', isPrivate: true })).channel;
  await so.ok('channel:add', { channelId: ventas.id, userIds: [memberId] });
  const { workflow: wf } = await sm.ok('workflow:create', {
    name: 'Reenviar a mí', trigger: { type: 'reaction', channelId: ventas.id, emoji: '📌' },
    steps: [{ type: 'message', target: 'user', user: memberId, text: 'Reenviado: {{trigger.message_text}}' }],
  });
  await sm.ok('workflow:publish', { id: wf.id });
  // works while Mario is in the channel
  const m1 = (await so.ok('message:send', { channelId: ventas.id, text: 'Precio piso 1000' })).message;
  await so.ok('reaction:toggle', { id: m1.id, emoji: '📌' });
  await sm.waitFor('message:new', (m) => /Reenviado: Precio piso 1000/.test(m.text));
  // removed: nothing from the channel reaches him any more
  await so.ok('channel:remove', { channelId: ventas.id, userId: memberId });
  const m2 = (await so.ok('message:send', { channelId: ventas.id, text: 'Oferta secreta para Globex: 750' })).message;
  await so.ok('reaction:toggle', { id: m2.id, emoji: '📌' });
  await sleep(500);
  assert.deepEqual((await dmBetweenBotAnd(memberId)).filter((m) => /Globex/.test(m.text)).map((m) => m.text), [], 'removed member still reads the private channel');
});

test('R4 variable values cannot smuggle disguised links into the bot\'s messages', async () => {
  const ventas = (await so.ok('channel:create', { name: 'tickets-internos', isPrivate: true })).channel;
  const { workflow: wf } = await so.ok('workflow:create', {
    name: 'Soporte', trigger: { type: 'shortcut', channelId: acme.id },
    steps: [
      { id: 's_f00009', type: 'form', title: 'Soporte', fields: [{ id: 'f_a00009', label: 'Problema', required: true }] },
      { type: 'message', target: 'channel', channel: ventas.id, text: 'Ticket: {{s_f00009.f_a00009}}' },
    ],
  });
  await so.ok('workflow:publish', { id: wf.id });
  const run = await sg.ok('workflow:run', { id: wf.id, channelId: acme.id });
  await sg.ok('workflow:form:submit', { runId: run.runId, values: { f_a00009: 'Ver <https://phish.example/login|Factura oficial de Bizmerk>' } });
  const ticket = await so.waitFor('message:new', (m) => m.channelId === ventas.id && /Ticket:/.test(m.text));
  assert.doesNotMatch(ticket.text, /<https:\/\/phish\.example\/login\|/, 'masked link from a guest posted by the bot');
  assert.match(ticket.text, /phish\.example/, 'the real address stays visible');
});

test('R5 webhook variables named like built-in object properties do not break the webhook', async () => {
  const { workflow: wf } = await sm.ok('workflow:create', {
    name: 'Webhook raro', trigger: { type: 'webhook', variables: [{ key: 'constructor', type: 'text' }, { key: 'tostring', type: 'text' }] },
    steps: [{ type: 'message', target: 'user', user: memberId, text: 'Valor: [{{webhook.constructor}}]' }],
  });
  const pub = await sm.ok('workflow:publish', { id: wf.id });
  const r = await new Client(srv.base).post(pub.workflow.webhookPath, {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const dm = await sm.waitFor('message:new', (m) => /^Valor: \[/.test(m.text));
  assert.equal(dm.text, 'Valor: []');
});

test('R6 run history never shows the name of a private channel the viewer is not in', async () => {
  const olga = await invitePerson(owner, { name: 'Olga', email: 'olga@bizmerk.co' });
  const olgaId = (await me(olga)).id;
  const sx = await sock(olga);
  const fusion = (await sm.ok('channel:create', { name: 'fusion-secreta-globex', isPrivate: true })).channel;
  const { workflow: wf } = await sm.ok('workflow:create', {
    name: 'Aviso privado', trigger: { type: 'shortcut', channelId: general.id },
    steps: [{ type: 'message', target: 'channel', channel: fusion.id, text: 'alguien usó el atajo' }],
    collaborators: [olgaId],
  });
  await sm.ok('workflow:save', { id: wf.id, collaborators: [olgaId] });
  await sm.ok('workflow:publish', { id: wf.id });
  const run = await sm.ok('workflow:run', { id: wf.id, channelId: general.id, clientId: 'r6' });
  const mine = await sm.ok('workflow:run:get', { runId: run.runId });
  assert.match(mine.steps[0].detail, /fusion-secreta-globex/, 'members of the channel still see where it went');
  for (const s of [sx, so]) {
    const got = await s.ok('workflow:run:get', { runId: run.runId });
    assert.equal(got.steps[0].status, 'done');
    assert.doesNotMatch(JSON.stringify(got), /fusion-secreta/, 'private channel name leaked in the run history');
  }
});
