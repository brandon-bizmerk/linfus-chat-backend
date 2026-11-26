// Tareas — privacy: channel-linked tasks follow channel visibility, personal tasks belong to creator + assignees,
// ClickUp tasks are internal, guests never see / enumerate / search / receive anything outside their channels.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');

let srv; const sockets = [];
let owner; let member; let outsider; let guest; let guest2;
let so; let sm; let sx; let sg; let sg2;
const ids = {}; const ch = {};

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const create = async (s, data) => (await s.ok('task:create', data)).task;
const listIds = async (s, data) => (await s.ok('tasks:list', data)).items.map((t) => t.id);
const visible = async (s, id) => { const r = await s.emitAck('task:get', { id }); return !r.error; };

test.before(async () => {
  srv = await startServer({ label: 'tasks-privacy' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  ch.beta = (await so.ok('channel:create', { name: 'cliente-beta', isPrivate: true })).id;
  ch.interno = (await so.ok('channel:create', { name: 'interno', isPrivate: true })).id;
  ch.ventas = (await so.ok('channel:create', { name: 'ventas', isPrivate: false })).id;
  member = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [ch.acme] });
  outsider = await invitePerson(owner, { name: 'Olga', email: 'olga@b.co' });
  guest = await invitePerson(owner, { role: 'guest', channelIds: [ch.acme], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  guest2 = await invitePerson(owner, { role: 'guest', channelIds: [ch.beta], company: 'Beta', name: 'Bruno', email: 'bruno@beta.com' });
  for (const [k, c] of Object.entries({ owner, member, outsider, guest, guest2 })) ids[k] = (await me(c)).id;
  sm = await sock(member); sx = await sock(outsider); sg = await sock(guest); sg2 = await sock(guest2);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('validation: title required, priority / status / due checked', async () => {
  assert.match((await so.emitAck('task:create', { title: '  ' })).error, /título/i);
  assert.match((await so.emitAck('task:create', { title: 'x', priority: 'mega' })).error, /prioridad/i);
  assert.match((await so.emitAck('task:create', { title: 'x', status: 'nope' })).error, /estado/i);
  assert.match((await so.emitAck('task:create', { title: 'x', dueDate: '2026-13-01' })).error, /fecha/i);
  const t = await create(so, { title: 'Validada', priority: 'alta', status: 'en curso', dueDate: '2026-11-02', dueTime: '10:30' });
  assert.equal(t.priority, 'high'); // Spanish aliases accepted
  assert.equal(t.status, 'doing');
  assert.equal(t.dueDate, '2026-11-02');
  assert.ok(t.dueAt > 0);
});

test('channel-linked task follows channel membership (private shared channel)', async () => {
  const t = await create(so, { title: 'Enviar propuesta ACME', channelId: ch.acme, assigneeIds: [ids.member, ids.guest], priority: 'urgent' });
  assert.deepEqual(t.assigneeIds.sort(), [ids.member, ids.guest].sort());
  assert.equal(await visible(sm, t.id), true);
  assert.equal(await visible(sg, t.id), true, 'guest member of the shared channel sees it');
  assert.equal(await visible(sx, t.id), false, 'member outside the private channel does not');
  assert.equal(await visible(sg2, t.id), false, 'other client does not');
  assert.ok((await listIds(sg, { view: 'channel', channelId: ch.acme })).includes(t.id));
  assert.ok((await listIds(sg, { view: 'mine' })).includes(t.id));
  const r = await sx.emitAck('tasks:list', { view: 'channel', channelId: ch.acme });
  assert.ok(r.error, 'cannot list a channel you cannot see');
  // same answer for "hidden" and "does not exist": no enumeration
  const hidden = await sx.emitAck('task:get', { id: t.id });
  const missing = await sx.emitAck('task:get', { id: 'tsk_doesnotexist' });
  assert.equal(hidden.code, missing.code);
  assert.equal(hidden.error, missing.error);
  assert.ok((await sx.emitAck('task:update', { id: t.id, status: 'done' })).error);
  assert.ok((await sx.emitAck('task:delete', { id: t.id })).error);
  // leaving the channel removes access
  await so.ok('channel:remove', { channelId: ch.acme, userId: ids.member });
  assert.equal(await visible(sm, t.id), false, 'removed member loses access');
  assert.ok(!(await listIds(sm, { view: 'mine' })).includes(t.id), 'and it leaves "Mis tareas"');
  await so.ok('channel:add', { channelId: ch.acme, userIds: [ids.member] });
  assert.equal(await visible(sm, t.id), true);
});

test('public channel tasks: every non-guest, never guests who are not members', async () => {
  const t = await create(sm, { title: 'Calendario de ventas', channelId: ch.ventas });
  assert.equal(await visible(sx, t.id), true);
  assert.equal(await visible(sg, t.id), false);
  assert.ok((await sg.emitAck('tasks:list', { view: 'channel', channelId: ch.ventas })).error);
});

test('personal tasks: creator + assignees only; never guests', async () => {
  const t = await create(so, { title: 'Revisar nómina octubre', assigneeIds: [ids.outsider] });
  assert.equal(t.channelId, null);
  assert.equal(await visible(sx, t.id), true);
  assert.equal(await visible(sm, t.id), false);
  assert.equal(await visible(sg, t.id), false);
  assert.match((await so.emitAck('task:create', { title: 'Para el cliente', assigneeIds: [ids.guest] })).error, /asignar/i);
  // re-assigning: previous assignee loses it
  await so.ok('task:update', { id: t.id, assigneeIds: [ids.member] });
  assert.equal(await visible(sx, t.id), false);
  assert.equal(await visible(sm, t.id), true);
});

test('guests: only tasks in their channels, no personal tasks, never assign others', async () => {
  assert.match((await sg.emitAck('task:create', { title: 'Mi tarea personal' })).error, /canal/i);
  assert.ok((await sg.emitAck('task:create', { title: 'Interna', channelId: ch.interno })).error);
  assert.match((await sg.emitAck('task:create', { title: 'Para Mario', channelId: ch.acme, assigneeIds: [ids.member] })).error, /asignar/i);
  const own = await create(sg, { title: 'Enviar logo en alta', channelId: ch.acme, assigneeIds: [ids.guest] });
  assert.equal(await visible(so, own.id), true);
  // members may assign guests only in conversations the guest belongs to
  assert.match((await so.emitAck('task:create', { title: 'x', channelId: ch.ventas, assigneeIds: [ids.guest] })).error, /asignar/i);
  assert.match((await so.emitAck('task:create', { title: 'x', channelId: ch.interno, assigneeIds: [ids.guest] })).error, /asignar/i);
  assert.match((await so.emitAck('task:create', { title: 'x', channelId: ch.interno, assigneeIds: [ids.member] })).error, /asignar/i);
});

test('ClickUp tasks are internal: members see them, guests cannot see, list, search or count them', async () => {
  const now = Date.now();
  await srv.ctx.db.run(`INSERT INTO tasks (id, title, description, status, priority, due_date, source, external_id, external_url, created_at, updated_at)
    VALUES ('tsk_cu1', 'Campaña Halloween interna', 'presupuesto confidencial', 'todo', 'high', '2020-01-01', 'clickup', 'cu1', 'https://app.clickup.com/t/cu1', ?, ?)`, [now, now]);
  assert.equal(await visible(sx, 'tsk_cu1'), true);
  assert.equal(await visible(sm, 'tsk_cu1'), true);
  assert.equal(await visible(sg, 'tsk_cu1'), false);
  assert.ok((await listIds(sm, { view: 'all' })).includes('tsk_cu1'));
  assert.ok(!(await listIds(sg, { view: 'all' })).includes('tsk_cu1'));
  assert.ok(!(await listIds(sg, { view: 'mine' })).includes('tsk_cu1'));
  const found = (await sm.ok('tasks:search', { q: 'halloween' })).items.map((t) => t.id);
  assert.deepEqual(found, ['tsk_cu1']);
  assert.deepEqual((await sg.ok('tasks:search', { q: 'halloween' })).items, []);
  assert.deepEqual((await sg.ok('tasks:search', { q: 'confidencial' })).items, []);
  assert.ok((await sg.emitAck('task:update', { id: 'tsk_cu1', status: 'done' })).error);
});

test('search only returns what the requester can see', async () => {
  await create(so, { title: 'Contrato secreto interno', channelId: ch.interno });
  await create(so, { title: 'Contrato ACME firmado', channelId: ch.acme });
  const g = (await sg.ok('tasks:search', { q: 'contrato' })).items.map((t) => t.title);
  assert.deepEqual(g, ['Contrato ACME firmado']);
  const o = (await so.ok('tasks:search', { q: 'contrato' })).items.map((t) => t.title).sort();
  assert.deepEqual(o, ['Contrato ACME firmado', 'Contrato secreto interno']);
  assert.deepEqual((await sg2.ok('tasks:search', { q: 'contrato' })).items, []);
});

test('realtime: task events reach only people who can see the task', async () => {
  const mark = sockets.map((s) => s.events.length);
  const t = await create(so, { title: 'Brief interno Q4', channelId: ch.interno });
  const t2 = await create(so, { title: 'Brief ACME Q4', channelId: ch.acme, assigneeIds: [ids.guest] });
  await sg.waitFor('task:updated', (p) => p.id === t2.id);
  await sleep(150);
  const got = (s, id) => s.events.slice(mark[sockets.indexOf(s)]).some((e) => e.ev.startsWith('task') && JSON.stringify(e.payload).includes(id));
  assert.equal(got(sg, t.id), false, 'guest got no event about an internal task');
  assert.equal(got(sx, t.id), false, 'non-member got no event about a private channel task');
  assert.equal(got(sg2, t2.id), false, 'other client got nothing about ACME');
  assert.equal(got(sx, t2.id), false);
  // moving a task out of the shared channel removes it from the guest's view
  await so.ok('task:update', { id: t2.id, channelId: ch.interno, assigneeIds: [] });
  await sg.waitFor('task:removed', (p) => p.id === t2.id);
  assert.equal(await visible(sg, t2.id), false);
  const after = sg.events.filter((e) => e.ev === 'task:updated' && e.payload.id === t2.id).pop();
  assert.notEqual(after && after.payload.channelId, ch.interno, 'guest never received the moved version');
});

test('task from a message is always linked to the message conversation', async () => {
  const m = (await so.ok('message:send', { channelId: ch.interno, text: 'Hay que renegociar el precio con Beta' })).message;
  const t = await create(so, { title: 'Renegociar precio', messageId: m.id, channelId: ch.acme });
  assert.equal(t.channelId, ch.interno, 'cannot move message content to another conversation');
  assert.equal(t.messageId, m.id);
  assert.equal(await visible(sm, t.id), false);
  const r = await sm.emitAck('task:create', { title: 'Robar', messageId: m.id });
  assert.ok(r.error, 'cannot create a task from a message you cannot see');
  const pm = (await so.ok('message:send', { channelId: ch.acme, text: 'Cliente pide cambios en el banner' })).message;
  const t3 = await create(sg, { title: 'Cambios banner', messageId: pm.id });
  assert.equal(t3.channelId, ch.acme);
});

test('assignee views are filtered for guests (no hidden people)', async () => {
  // public channel task where a non-member member is assigned; a guest member of the channel sees no foreign ids
  await so.ok('channel:add', { channelId: ch.ventas, userIds: [ids.guest] });
  const t = await create(so, { title: 'Publicar oferta', channelId: ch.ventas, assigneeIds: [ids.outsider] });
  const seen = (await sg.ok('task:get', { id: t.id })).task;
  assert.deepEqual(seen.assigneeIds, [], 'guest cannot see Olga (shares no channel with her)');
  const full = (await so.ok('task:get', { id: t.id })).task;
  assert.deepEqual(full.assigneeIds, [ids.outsider]);
});
