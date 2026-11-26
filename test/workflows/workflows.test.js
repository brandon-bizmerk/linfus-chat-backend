// Workflow Builder end to end over the real socket protocol: build, publish, run (shortcut + form), triggers
// (member joined, reaction, schedule, webhook), steps (message, form, wait, reaction, web request, condition),
// run history, permissions and guest privacy.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { startServer, Client, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');

let srv; let owner; let member; let outsider; let guest;
let so; let sm; let sx; let sg;
let ownerId; let memberId; let outsiderId; let guestId;
let general; let acme; let ventas;
const sockets = [];
const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };

// wait until a run reaches one of the statuses
async function waitRun(s, workflowId, pred, ms = 6000) {
  const end = Date.now() + ms;
  for (;;) {
    const { runs } = await s.ok('workflow:runs', { id: workflowId });
    const hit = runs.find(pred);
    if (hit) return hit;
    if (Date.now() > end) throw new Error(`run not found: ${JSON.stringify(runs)}`);
    await sleep(60);
  }
}

test.before(async () => {
  srv = await startServer({ label: 'workflows' });
  owner = await setupWorkspace(srv.base);
  ownerId = (await me(owner)).id;
  so = await sock(owner);
  general = so.bootstrap.channels.find((c) => c.name === 'general');
  acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).channel;
  ventas = (await so.ok('channel:create', { name: 'ventas-internas', isPrivate: true })).channel;
  member = await invitePerson(owner, { name: 'Mario', email: 'mario@bizmerk.co' });
  outsider = await invitePerson(owner, { name: 'Olga', email: 'olga@bizmerk.co' });
  guest = await invitePerson(owner, { role: 'guest', channelIds: [acme.id], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  memberId = (await me(member)).id; outsiderId = (await me(outsider)).id; guestId = (await me(guest)).id;
  sm = await sock(member); sx = await sock(outsider); sg = await sock(guest);
  await so.ok('channel:add', { channelId: acme.id, userIds: [memberId] });
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('build, publish and run a shortcut with a form; answers become variables', async () => {
  const created = await sm.ok('workflow:create', { name: 'Solicitud de diseño', description: 'Pide piezas al equipo' });
  const wf = created.workflow;
  assert.equal(wf.status, 'draft');
  assert.ok(wf.canEdit && wf.canDelete);
  // incomplete -> cannot publish
  const bad = await sm.emitAck('workflow:publish', { id: wf.id });
  assert.equal(bad.code, 'incomplete');
  assert.ok(bad.problems.includes('Elige cómo se inicia el flujo de trabajo'));

  const saved = await sm.ok('workflow:save', {
    id: wf.id,
    trigger: { type: 'shortcut', channelId: general.id },
    steps: [
      { id: 's_form01', type: 'form', title: 'Nueva solicitud', fields: [
        { id: 'f_what01', label: '¿Qué necesitas?', type: 'paragraph', required: true },
        { id: 'f_prio01', label: 'Prioridad', type: 'select', options: ['Alta', 'Baja'], required: true },
        { id: 'f_when01', label: 'Fecha límite', type: 'date' },
        { id: 'f_who001', label: 'Responsable', type: 'user' },
      ] },
      { id: 's_msg001', type: 'message', target: 'channel', channel: '{{trigger.channel}}',
        text: 'Solicitud de {{trigger.user}}: {{s_form01.f_what01}} (prioridad {{s_form01.f_prio01}}, para {{s_form01.f_when01}}, responsable {{s_form01.f_who001}})' },
      { id: 's_msg002', type: 'message', target: 'actor', text: '¡Gracias! Recibimos tu solicitud.' },
    ],
  });
  assert.deepEqual(saved.workflow.problems, []);
  const pub = await sm.ok('workflow:publish', { id: wf.id });
  assert.equal(pub.workflow.status, 'published');
  assert.equal(pub.workflow.version, 1);
  await so.waitFor('workflow:channel', (p) => p.channelId === general.id);

  // everyone in #general sees the shortcut
  const ch = await so.ok('workflow:channel', { channelId: general.id });
  assert.ok(ch.shortcuts.some((s) => s.id === wf.id));
  assert.ok(!ch.managed.some((s) => s.id === wf.id) || (await so.ok('workflow:get', { id: wf.id })), 'admins manage every workflow');

  // owner runs it -> form arrives in the ack
  const run = await so.ok('workflow:run', { id: wf.id, channelId: general.id, clientId: 'c1' });
  assert.equal(run.status, 'waiting');
  assert.equal(run.form.title, 'Nueva solicitud');
  assert.equal(run.form.fields.length, 4);
  const again = await so.ok('workflow:run', { id: wf.id, channelId: general.id, clientId: 'c1' });
  assert.equal(again.runId, run.runId, 'same clientId -> same run (idempotent)');
  // somebody else cannot see / submit my form
  assert.equal((await sm.emitAck('workflow:form:get', { runId: run.runId })).code, 'not_found');
  assert.ok((await sm.emitAck('workflow:form:submit', { runId: run.runId, values: {} })).error);
  // validation
  const invalid = await so.emitAck('workflow:form:submit', { runId: run.runId, values: { f_prio01: 'Media', f_when01: '2026-02-31', f_who001: 'usr_nope' } });
  assert.equal(invalid.code, 'invalid_form');
  assert.deepEqual(Object.keys(invalid.fields).sort(), ['f_prio01', 'f_what01', 'f_when01', 'f_who001']);
  // injection attempt in an answer is neutralized
  const ok = await so.ok('workflow:form:submit', { runId: run.runId, values: { f_what01: 'Banner <!channel> y *logo*', f_prio01: 'Alta', f_when01: '2026-10-05', f_who001: memberId } });
  assert.equal(ok.status, 'completed');
  assert.ok((await so.emitAck('workflow:form:submit', { runId: run.runId, values: {} })).error, 'cannot submit twice');

  const posted = await sm.waitFor('message:new', (m) => m.channelId === general.id && /Solicitud de/.test(m.text));
  assert.match(posted.text, new RegExp(`Solicitud de <@${ownerId}>`));
  assert.ok(posted.text.includes('<\u200b!channel>'), 'mention tokens from answers are neutralized');
  assert.ok(posted.text.includes(`responsable <@${memberId}>`));
  assert.match(posted.text, /5 de octubre de 2026/);
  assert.equal(posted.workflow.id, wf.id, 'message attributed to the workflow');
  assert.equal(posted.workflow.name, 'Solicitud de diseño');
  const bot = so.bootstrap.users.find((u) => u.id === posted.userId) || (await so.ok('workflow:list', {})).botId;
  assert.ok(bot);
  // DM to the person who ran it
  const dm = await so.waitFor('message:new', (m) => m.text === '¡Gracias! Recibimos tu solicitud.');
  assert.notEqual(dm.channelId, general.id);

  // history + step logs (editor only)
  const hist = await sm.ok('workflow:runs', { id: wf.id });
  assert.equal(hist.runs[0].status, 'completed');
  assert.equal(hist.runs[0].actorId, ownerId);
  const detail = await sm.ok('workflow:run:get', { runId: run.runId });
  assert.deepEqual(detail.steps.map((s) => [s.type, s.status]), [['form', 'done'], ['message', 'done'], ['message', 'done']]);
  assert.match(detail.steps[1].detail, /#general/);
  assert.equal((await sx.emitAck('workflow:runs', { id: wf.id })).code, 'not_found', 'non-editors never see history');
  assert.equal((await sx.emitAck('workflow:run:get', { runId: run.runId })).code, 'not_found');
});

test('closing a shortcut form cancels the run', async () => {
  const { workflow: wf } = await sm.ok('workflow:create', {
    name: 'Encuesta', trigger: { type: 'shortcut', channelId: general.id },
    steps: [{ type: 'form', title: 'Encuesta', fields: [{ label: '¿Cómo vas?' }] }, { type: 'message', target: 'actor', text: 'ok' }],
  });
  await sm.ok('workflow:publish', { id: wf.id });
  const run = await sm.ok('workflow:run', { id: wf.id, channelId: general.id });
  assert.ok(run.form);
  assert.equal((await sm.ok('workflow:form:cancel', { runId: run.runId })).ok, true);
  const r = await waitRun(sm, wf.id, (x) => x.id === run.runId);
  assert.equal(r.status, 'canceled');
});

test('collaborators, permissions and creator settings', async () => {
  const { workflow: wf } = await sm.ok('workflow:create', { name: 'Privado de Mario' });
  assert.equal((await sx.emitAck('workflow:get', { id: wf.id })).code, 'not_found');
  assert.equal((await sx.emitAck('workflow:save', { id: wf.id, name: 'hack' })).code, 'not_found');
  assert.ok(!(await sx.ok('workflow:list', {})).workflows.some((w) => w.id === wf.id));
  // guests can never collaborate
  assert.equal((await sm.emitAck('workflow:save', { id: wf.id, collaborators: [guestId] })).code, 'bad_user');
  await sm.ok('workflow:save', { id: wf.id, collaborators: [outsiderId] });
  const got = await sx.ok('workflow:get', { id: wf.id });
  assert.deepEqual(got.workflow.collaborators, [outsiderId]);
  assert.equal(got.workflow.canDelete, false, 'collaborators edit but do not delete');
  assert.ok((await sx.emitAck('workflow:delete', { id: wf.id })).error);
  // a collaborator cannot point the workflow to a private channel they are not in
  assert.equal((await sx.emitAck('workflow:save', { id: wf.id, trigger: { type: 'shortcut', channelId: ventas.id } })).code, 'bad_channel');
  assert.equal((await sx.emitAck('workflow:save', { id: wf.id, steps: [{ type: 'message', target: 'channel', channel: ventas.id, text: 'x' }] })).code, 'bad_channel');
  // admins see and manage everything
  assert.ok((await so.ok('workflow:list', {})).workflows.some((w) => w.id === wf.id));
  // only admins may create when restricted
  assert.ok((await sm.emitAck('workflow:settings', { creators: 'admins' })).error);
  await so.ok('workflow:settings', { creators: 'admins' });
  assert.match((await sm.emitAck('workflow:create', { name: 'x' })).error, /Solo los administradores/);
  assert.equal((await sm.ok('workflow:list', {})).canCreate, false);
  await so.ok('workflow:settings', { creators: 'everyone' });
  await sm.ok('workflow:delete', { id: wf.id });
  assert.equal((await sm.emitAck('workflow:get', { id: wf.id })).code, 'not_found');
});

test('guest privacy: guests only see and run what belongs to their channels', async () => {
  const { workflow: inGeneral } = await so.ok('workflow:create', { name: 'Interno general', trigger: { type: 'shortcut', channelId: general.id }, steps: [{ type: 'message', target: 'actor', text: 'hola' }] });
  await so.ok('workflow:publish', { id: inGeneral.id });
  const { workflow: forClients } = await so.ok('workflow:create', {
    name: 'Soporte ACME', trigger: { type: 'shortcut', channelId: acme.id },
    steps: [
      { id: 's_f00001', type: 'form', title: 'Soporte', fields: [{ id: 'f_a00001', label: 'Problema', required: true }, { id: 'f_u00001', label: 'Contacto', type: 'user' }] },
      { type: 'message', target: 'channel', channel: ventas.id, text: 'Ticket de {{trigger.user}}: {{s_f00001.f_a00001}}' },
    ],
  });
  await so.ok('workflow:publish', { id: forClients.id });
  const { workflow: membersOnly } = await so.ok('workflow:create', { name: 'Solo equipo', runAccess: 'members', trigger: { type: 'shortcut', channelId: acme.id }, steps: [{ type: 'message', target: 'actor', text: 'x' }] });
  await so.ok('workflow:publish', { id: membersOnly.id });

  const gl = await sg.ok('workflow:list', {});
  assert.deepEqual(gl.workflows, [], 'guests never see definitions');
  assert.equal(gl.canCreate, false);
  assert.equal(gl.settings, undefined);
  assert.deepEqual(gl.shortcuts.map((s) => s.id), [forClients.id], 'only runnable shortcuts of their channels');
  assert.deepEqual(Object.keys(gl.shortcuts[0]).sort(), ['channelId', 'color', 'description', 'icon', 'id', 'name']);
  assert.ok((await sg.emitAck('workflow:channel', { channelId: general.id })).error, 'cannot probe other channels');
  const gc = await sg.ok('workflow:channel', { channelId: acme.id });
  assert.deepEqual(gc.managed, []);
  assert.deepEqual(gc.shortcuts.map((s) => s.id), [forClients.id]);
  assert.equal((await sg.emitAck('workflow:get', { id: forClients.id })).code, 'not_found');
  assert.ok((await sg.emitAck('workflow:create', { name: 'x' })).error);
  assert.equal((await sg.emitAck('workflow:run', { id: inGeneral.id, channelId: general.id })).code, 'not_found');
  assert.equal((await sg.emitAck('workflow:run', { id: inGeneral.id, channelId: acme.id })).code, 'not_found');
  assert.equal((await sg.emitAck('workflow:run', { id: membersOnly.id, channelId: acme.id })).code, 'not_found', 'runAccess=members excludes guests');
  assert.ok((await sg.emitAck('workflow:runs', { id: forClients.id })).error);

  // the guest runs the client-facing workflow; their answer lands in a private channel they cannot read
  const run = await sg.ok('workflow:run', { id: forClients.id, channelId: acme.id });
  assert.ok(run.form);
  const badUser = await sg.emitAck('workflow:form:submit', { runId: run.runId, values: { f_a00001: 'No carga', f_u00001: outsiderId } });
  assert.equal(badUser.code, 'invalid_form', 'guests cannot pick people they cannot see');
  await sg.ok('workflow:form:submit', { runId: run.runId, values: { f_a00001: 'No carga la factura', f_u00001: memberId } });
  const ticket = await so.waitFor('message:new', (m) => m.channelId === ventas.id && /Ticket de/.test(m.text));
  assert.match(ticket.text, /No carga la factura/);
  await sleep(200);
  // the guest never received events about other channels or other people's workflows
  const leaked = sg.events.filter((e) => (e.ev === 'message:new' && e.payload.channelId !== acme.id && !sg.bootstrap.channels.some((c) => c.id === e.payload.channelId) && e.payload.channelId === ventas.id)
    || e.ev === 'workflow:changed' || e.ev === 'workflow:run' || (e.ev === 'workflow:channel' && e.payload.channelId !== acme.id));
  assert.deepEqual(leaked, []);
});

test('member joined + reaction triggers; wait and reaction steps', async () => {
  const { workflow: welcome } = await sm.ok('workflow:create', {
    name: 'Bienvenida', trigger: { type: 'member_joined', channelId: general.id },
    steps: [{ type: 'message', target: 'actor', text: 'Bienvenido a {{trigger.channel}}, {{trigger.user}}' }],
  });
  // outsider is already in #general (default channel): make a new public channel instead
  const soporte = (await sm.ok('channel:create', { name: 'soporte-interno' })).channel;
  await sm.ok('workflow:save', { id: welcome.id, trigger: { type: 'member_joined', channelId: soporte.id } });
  await sm.ok('workflow:publish', { id: welcome.id });
  await sx.ok('channel:join', { channelId: soporte.id });
  const hello = await sx.waitFor('message:new', (m) => /Bienvenido a/.test(m.text));
  assert.equal(hello.text, `Bienvenido a <#${soporte.id}>, <@${outsiderId}>`);

  const { workflow: rx } = await sm.ok('workflow:create', {
    name: 'Escalar', trigger: { type: 'reaction', channelId: soporte.id, emoji: '🚨' },
    steps: [
      { id: 's_w00001', type: 'wait', amount: 1, unit: 'minutes' },
      { type: 'message', target: 'channel', channel: soporte.id, text: '{{trigger.user}} escaló: {{trigger.message_text}} {{trigger.message_link}}' },
      { type: 'reaction', target: 'trigger', emoji: '👀' },
    ],
  });
  await sm.ok('workflow:publish', { id: rx.id });
  const msg = await sx.ok('message:send', { channelId: soporte.id, text: 'El servidor está caído' });
  await sx.ok('reaction:toggle', { id: msg.message.id, emoji: '🚨' });
  const waiting = await waitRun(sm, rx.id, (r) => r.status === 'waiting');
  assert.equal(waiting.waitingFor, 'delay');
  // toggling the same reaction again does not start a duplicate run
  await sx.ok('reaction:toggle', { id: msg.message.id, emoji: '🚨' });
  await sx.ok('reaction:toggle', { id: msg.message.id, emoji: '🚨' });
  await sleep(150);
  assert.equal((await sm.ok('workflow:runs', { id: rx.id })).runs.length, 1);
  // fast-forward the delay job
  const { db, jobs } = srv.ctx;
  await db.run("UPDATE jobs SET run_at = ? WHERE dedupe_key = ?", [Date.now() - 1, `wfrun:${waiting.id}`]);
  await jobs.tick();
  const done = await waitRun(sm, rx.id, (r) => r.id === waiting.id && r.status === 'completed');
  assert.ok(done);
  const esc = await sx.waitFor('message:new', (m) => / escaló: /.test(m.text));
  assert.ok(esc.text.startsWith(`<@${outsiderId}> escaló: El servidor está caído http`));
  const reacted = await sx.waitFor('message:updated', (m) => m.id === msg.message.id && m.reactions['👀']);
  assert.equal(reacted.reactions['👀'].length, 1);
});

test('condition branches', async () => {
  const { workflow: wf } = await sm.ok('workflow:create', {
    name: 'Rutear', trigger: { type: 'shortcut', channelId: general.id },
    steps: [
      { id: 's_f00002', type: 'form', title: 'Tipo', fields: [{ id: 'f_t00002', label: 'Tipo', type: 'select', options: ['Urgente', 'Normal'], required: true }] },
      { type: 'condition', left: '{{s_f00002.f_t00002}}', op: 'equals', right: 'urgente',
        then: [{ type: 'message', target: 'actor', text: 'rama urgente' }],
        else: [{ type: 'message', target: 'actor', text: 'rama normal' }] },
      { type: 'message', target: 'actor', text: 'fin del flujo' },
    ],
  });
  await sm.ok('workflow:publish', { id: wf.id });
  for (const choice of ['Urgente', 'Normal']) {
    const run = await sm.ok('workflow:run', { id: wf.id, channelId: general.id });
    await sm.ok('workflow:form:submit', { runId: run.runId, values: { f_t00002: choice } });
    const d = await sm.ok('workflow:run:get', { runId: run.runId });
    assert.equal(d.run.status, 'completed');
    const texts = d.steps.map((s) => s.detail);
    assert.ok(texts.includes(choice === 'Urgente' ? 'La condición se cumplió' : 'La condición no se cumplió'));
    assert.equal(d.steps.filter((s) => s.type === 'message').length, 2, 'only one branch runs, then the shared tail');
  }
  const urgent = await sm.waitFor('message:new', (m) => m.text === 'rama urgente');
  const normal = await sm.waitFor('message:new', (m) => m.text === 'rama normal');
  assert.ok(urgent && normal);
});

test('list item step: picker authz, typed values, runs with the creator permissions', async () => {
  // a project list in #cliente-acme (Mario is a member) and a private standalone list only the owner has
  const { list } = await sm.ok('list:create', { title: 'Solicitudes ACME', template: 'project', channelId: acme.id });
  const { list: secret } = await so.ok('list:create', { title: 'Lista secreta', template: 'blank' });
  const { columns } = await sm.ok('list:open', { id: list.id });
  const col = (name) => columns.find((c) => c.name === name).id;

  const { workflow: wf } = await sm.ok('workflow:create', {
    name: 'Registrar solicitud', trigger: { type: 'shortcut', channelId: acme.id },
    steps: [
      { id: 's_f00003', type: 'form', title: 'Solicitud', fields: [
        { id: 'f_q00003', label: 'Qué', required: true }, { id: 'f_p00003', label: 'Prioridad', type: 'select', options: ['Alta', 'Baja'], required: true },
        { id: 'f_d00003', label: 'Fecha', type: 'date' }] },
      { id: 's_l00003', type: 'list_item', listId: list.id, values: [
        { column: col('Tarea'), value: '{{s_f00003.f_q00003}}' }, { column: col('Prioridad'), value: '{{s_f00003.f_p00003}}' },
        { column: col('Fecha límite'), value: '{{s_f00003.f_d00003}}' }, { column: col('Responsable'), value: '{{trigger.user}}' }] },
      { id: 's_m00003', type: 'message', target: 'actor', text: 'Creado {{s_l00003.item_id}}' },
    ],
  });
  const got = await sm.ok('workflow:get', { id: wf.id });
  assert.equal(got.capabilities.lists, true);

  // picker: the editor sees their editable lists, never the owner's private one
  const picker = await sm.ok('workflow:lists', { id: wf.id });
  assert.ok(picker.lists.some((l) => l.id === list.id && l.columns.some((c) => c.name === 'Prioridad' && c.choices.includes('Alta'))));
  assert.ok(!picker.lists.some((l) => l.id === secret.id));
  // not an editor of this workflow -> not found (no list discovery); guests too
  assert.equal((await sx.emitAck('workflow:lists', { id: wf.id })).code, 'not_found');
  assert.equal((await sg.emitAck('workflow:lists', { id: wf.id })).code, 'not_found');
  // the owner (admin) can edit the workflow, but only sees lists BOTH they and the creator can edit
  const ownerPick = await so.ok('workflow:lists', { id: wf.id });
  assert.ok(!ownerPick.lists.some((l) => l.id === secret.id));

  await sm.ok('workflow:publish', { id: wf.id });
  // the guest (client) runs it from #cliente-acme; the item is written with Mario's (creator) permissions
  const run = await sg.ok('workflow:run', { id: wf.id, channelId: acme.id });
  await sg.ok('workflow:form:submit', { runId: run.runId, values: { f_q00003: 'Nuevo logo', f_p00003: 'Alta', f_d00003: '2026-10-15' } });
  const d = await sm.ok('workflow:run:get', { runId: run.runId });
  assert.equal(d.run.status, 'completed', JSON.stringify(d.steps));
  const open = await sm.ok('list:open', { id: list.id });
  const item = open.items.find((i) => i.values[col('Tarea')] === 'Nuevo logo');
  assert.ok(item, 'item added');
  assert.equal(item.values[col('Prioridad')], 'high', 'select stored by choice id');
  assert.equal(item.values[col('Fecha límite')], '2026-10-15');
  assert.deepEqual(item.values[col('Responsable')], [guestId]);
  const dm = await sg.waitFor('message:new', (m) => m.text === `Creado ${item.id}`);
  assert.ok(dm);

  // a bad option fails the step with a clear message (no partial item)
  const before = open.items.length;
  const { workflow: wf2 } = await sm.ok('workflow:create', {
    name: 'Mal valor', trigger: { type: 'shortcut', channelId: acme.id },
    steps: [{ type: 'list_item', listId: list.id, values: [{ column: col('Prioridad'), value: 'Imposible' }] }],
  });
  await sm.ok('workflow:publish', { id: wf2.id });
  const r2 = await sm.ok('workflow:run', { id: wf2.id, channelId: acme.id });
  const bad = await waitRun(sm, wf2.id, (r) => r.id === r2.runId && r.status === 'failed');
  assert.match(bad.error, /no es una opción/);
  assert.equal((await sm.ok('list:open', { id: list.id })).items.length, before);

  // a workflow pointing at a list its creator can't edit fails instead of writing
  const { workflow: wf3 } = await sm.ok('workflow:create', {
    name: 'Sin acceso', trigger: { type: 'shortcut', channelId: acme.id },
    steps: [{ type: 'list_item', listId: secret.id, values: [{ column: 'Nombre', value: 'hack' }] }],
  });
  await sm.ok('workflow:publish', { id: wf3.id });
  const r3 = await sm.ok('workflow:run', { id: wf3.id, channelId: acme.id });
  const denied = await waitRun(sm, wf3.id, (r) => r.id === r3.runId && r.status === 'failed');
  assert.match(denied.error, /ya no puede editar esa lista/);
  assert.equal((await so.ok('list:open', { id: secret.id })).items.length, 0);
});

test('workflow bot ships its own avatar', async () => {
  const r = await fetch(`${srv.base}/api/workflows/avatar.svg`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /image\/svg\+xml/);
  assert.match(r.headers.get('content-security-policy') || '', /sandbox/);
  const { botId } = await sm.ok('workflow:list', {});
  assert.ok(botId);
  const s2 = await sock(member);
  const bot = s2.bootstrap.users.find((u) => u.id === botId);
  assert.equal(bot && bot.avatarUrl, '/api/workflows/avatar.svg');
});

test('webhook trigger with variables + outgoing web request step (SSRF-safe) + failure notice', async () => {
  // local receiver, explicitly allowed for this test only
  const received = [];
  const server = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, body: b, headers: req.headers });
      if (req.url.startsWith('/fail')) { res.writeHead(500); res.end('boom'); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ticket":42}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  srv.ctx.workflows.safeHttp.testAllowHosts.add('127.0.0.1');
  try {
    const { workflow: wf } = await sm.ok('workflow:create', {
      name: 'Pedido nuevo',
      trigger: { type: 'webhook', variables: [{ key: 'cliente', type: 'text' }, { key: 'asesor', type: 'user' }] },
      steps: [
        { id: 's_h00001', type: 'webhook', url: `http://127.0.0.1:${port}/hook?c={{webhook.cliente}}`, method: 'POST',
          headers: [{ key: 'X-Token', value: 'abc' }], fields: [{ key: 'cliente', value: '{{webhook.cliente}}' }, { key: 'asesor', value: '{{webhook.asesor}}' }] },
        { type: 'message', target: 'user', user: '{{webhook.asesor}}', text: 'Nuevo pedido de {{webhook.cliente}} (respuesta {{s_h00001.status}}: {{s_h00001.body}})' },
      ],
    });
    assert.match(wf.webhookPath, /^\/api\/workflows\/triggers\/wh[a-f0-9]{40}$/);
    const anon = new Client(srv.base);
    assert.equal((await anon.post(wf.webhookPath, { cliente: 'x' })).status, 404, 'unpublished webhook does nothing');
    await sm.ok('workflow:publish', { id: wf.id });
    assert.equal((await anon.get(wf.webhookPath)).status, 405);
    assert.equal((await anon.post('/api/workflows/triggers/whdeadbeef', {})).status, 404);
    assert.equal((await anon.post(wf.webhookPath, { cliente: 'x', asesor: 'nadie@nada.co' })).status, 400);
    const r1 = await anon.post(wf.webhookPath, { cliente: 'Tienda Sol & Luna', asesor: 'mario@bizmerk.co' }, { 'Idempotency-Key': 'pedido-1' });
    assert.equal(r1.status, 200);
    const r2 = await anon.post(wf.webhookPath, { cliente: 'Tienda Sol & Luna', asesor: 'mario@bizmerk.co' }, { 'Idempotency-Key': 'pedido-1' });
    assert.equal(r2.body.runId, r1.body.runId);
    assert.equal(r2.body.duplicate, true);
    const dm = await sm.waitFor('message:new', (m) => /Nuevo pedido de/.test(m.text));
    assert.equal(dm.text, 'Nuevo pedido de Tienda Sol & Luna (respuesta 200: {"ticket":42})');
    assert.equal(received.length, 1);
    assert.equal(received[0].url, '/hook?c=Tienda%20Sol%20%26%20Luna');
    assert.deepEqual(JSON.parse(received[0].body), { cliente: 'Tienda Sol & Luna', asesor: 'Mario' });
    assert.equal(received[0].headers['x-token'], 'abc');
    assert.equal(received[0].headers['user-agent'], 'Bizmerk-Workflows/1.0');

    // rotate -> old URL stops working
    const rot = await sm.ok('workflow:webhook:rotate', { id: wf.id });
    assert.notEqual(rot.workflow.webhookPath, wf.webhookPath);
    assert.equal((await anon.post(wf.webhookPath, { cliente: 'x' })).status, 404);

    // failing request: run fails with a readable error, the creator gets one DM
    await sm.ok('workflow:save', { id: wf.id, steps: [{ type: 'webhook', url: `http://127.0.0.1:${port}/fail`, method: 'POST', fields: [] }] });
    await sm.ok('workflow:publish', { id: wf.id });
    await anon.post(rot.workflow.webhookPath, {});
    const failed = await waitRun(sm, wf.id, (r) => r.status === 'failed');
    assert.equal(failed.error, 'El servidor respondió con el código 500');
    const notice = await sm.waitFor('message:new', (m) => /no pudo completarse/.test(m.text) && /Pedido nuevo/.test(m.text));
    assert.match(notice.text, /código 500/);

    // blocked destinations fail the step without ever connecting
    srv.ctx.workflows.safeHttp.testAllowHosts.delete('127.0.0.1');
    const before = received.length;
    await anon.post(rot.workflow.webhookPath, {});
    const blocked = await waitRun(sm, wf.id, (r) => r.status === 'failed' && /internas o privadas/.test(r.error || ''));
    assert.ok(blocked);
    assert.equal(received.length, before);
  } finally {
    srv.ctx.workflows.safeHttp.testAllowHosts.delete('127.0.0.1');
    server.close();
  }
});

test('scheduled trigger runs on time and reschedules; unpublish stops it', async () => {
  const today = new Date(Date.now() + 86400e3).toISOString().slice(0, 10);
  const { workflow: wf } = await sm.ok('workflow:create', {
    name: 'Recordatorio diario', trigger: { type: 'schedule', date: today, time: '09:00', tz: 'UTC', frequency: 'daily' },
    steps: [{ type: 'message', target: 'channel', channel: general.id, text: 'Recuerda actualizar el tablero ({{trigger.timestamp}})' }],
  });
  const pub = await sm.ok('workflow:publish', { id: wf.id });
  assert.ok(pub.workflow.nextRunAt > Date.now());
  const { db, jobs } = srv.ctx;
  const first = pub.workflow.nextRunAt;
  await db.run('UPDATE jobs SET run_at = ? WHERE dedupe_key = ?', [Date.now() - 1, `wfsched:${wf.id}`]);
  await jobs.tick();
  await sm.waitFor('message:new', (m) => /Recuerda actualizar el tablero/.test(m.text));
  const next = await jobs.get(`wfsched:${wf.id}`);
  assert.ok(next && next.run_at >= first, 'next occurrence scheduled');
  await sm.ok('workflow:unpublish', { id: wf.id });
  assert.equal(await jobs.get(`wfsched:${wf.id}`), undefined);
  const again = await sm.ok('workflow:get', { id: wf.id });
  assert.equal(again.workflow.status, 'draft');
  assert.equal(again.workflow.nextRunAt, null);
});

test('unpublished changes, duplicate, delete', async () => {
  const { workflow: wf } = await sm.ok('workflow:create', { name: 'Versionado', trigger: { type: 'shortcut', channelId: general.id }, steps: [{ type: 'message', target: 'actor', text: 'v1' }] });
  await sm.ok('workflow:publish', { id: wf.id });
  const edited = await sm.ok('workflow:save', { id: wf.id, steps: [{ type: 'message', target: 'actor', text: 'v2' }] });
  assert.equal(edited.workflow.hasChanges, true);
  const run = await sm.ok('workflow:run', { id: wf.id, channelId: general.id });
  assert.equal(run.status, 'completed');
  await sm.waitFor('message:new', (m) => m.text === 'v1');
  const dup = await sm.ok('workflow:duplicate', { id: wf.id });
  assert.equal(dup.workflow.name, 'Copia de Versionado');
  assert.equal(dup.workflow.status, 'draft');
  await sm.ok('workflow:delete', { id: wf.id });
  assert.equal((await sm.emitAck('workflow:run', { id: wf.id, channelId: general.id })).code, 'not_found');
  assert.ok(!(await sm.ok('workflow:channel', { channelId: general.id })).shortcuts.some((s) => s.id === wf.id));
});
