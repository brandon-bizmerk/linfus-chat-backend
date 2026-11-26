// Lists: templates, typed values, realtime items, board moves, columns, comments, prefs, reminders and privacy.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');

let srv; const sockets = [];
let owner; let member; let outsider; let guest; let guest2;
let so; let sm; let sx; let sg; let sg2;
let ids = {};
const ch = {};
const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };

test.before(async () => {
  srv = await startServer({ label: 'feat-canvases-lists' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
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

let L; let cols; const col = (name) => cols.find((c) => c.name === name);

test('templates and creating a list in a channel (Lists tab count)', async () => {
  const t = await so.ok('list:templates', {});
  assert.deepEqual(t.templates.map((x) => x.key), ['blank', 'project', 'sales', 'requests']);
  const r = await sm.ok('list:create', { template: 'project', channelId: ch.acme });
  L = r.list.id;
  assert.equal(r.list.title, 'Seguimiento de proyecto');
  assert.equal(r.list.canEdit, true);
  const upd = await sg.waitFor('channel:updated', (c) => c.id === ch.acme && c.listCount === 1);
  assert.equal(upd.listCount, 1);
  const o = await sm.ok('list:open', { id: L });
  cols = o.columns;
  assert.deepEqual(cols.map((c) => c.type), ['text', 'person', 'select', 'select', 'date', 'text']);
  assert.equal(cols[0].primary, true);
  assert.equal(o.items.length, 3);
  assert.ok(col('Estado').options.choices.find((c) => c.id === 'done').done);
});

test('privacy: outsiders and other clients cannot open, list or edit', async () => {
  for (const s of [sx, sg2]) {
    assert.ok((await s.emitAck('list:open', { id: L })).error);
    assert.ok((await s.emitAck('list:item:add', { id: L, values: {} })).error);
    assert.ok(!(await s.ok('list:list', {})).lists.some((l) => l.id === L));
    assert.ok((await s.emitAck('list:list', { channelId: ch.acme })).error);
  }
  assert.equal((await sg.emitAck('list:create', { title: 'x' })).code, 'forbidden', 'guests only create lists in their channels');
  const inCh = await sg.ok('list:create', { title: 'Pendientes del cliente', channelId: ch.acme });
  assert.ok(inCh.list.id);
  assert.ok((await sg.emitAck('list:create', { title: 'x', channelId: ch.beta })).error);
});

let item;
test('typed values are validated; items broadcast in realtime', async () => {
  await sg.ok('list:open', { id: L });
  const r = await sm.ok('list:item:add', {
    id: L,
    clientId: 'k1',
    values: { [col('Tarea').id]: 'Diseñar portada', [col('Responsable').id]: [ids.member, ids.guest], [col('Estado').id]: 'doing', [col('Fecha límite').id]: '2031-05-20' },
  });
  item = r.item;
  const ev = await sg.waitFor('list:item', (p) => p.item.id === item.id);
  assert.equal(ev.item.values[col('Tarea').id], 'Diseñar portada');
  const bad = [
    { [col('Estado').id]: 'nope' },
    { [col('Fecha límite').id]: '2031-02-30' },
    { [col('Responsable').id]: ['usr_noexiste123'] },
    { colx: 'x' },
  ];
  for (const values of bad) assert.ok((await sm.emitAck('list:item:update', { id: L, itemId: item.id, values })).error, JSON.stringify(values));
  // a guest cannot assign someone it cannot see
  assert.ok((await sg.emitAck('list:item:update', { id: L, itemId: item.id, values: { [col('Responsable').id]: [ids.outsider] } })).error);
  // field-level LWW: two people update different fields, both survive
  await sg.ok('list:item:update', { id: L, itemId: item.id, values: { [col('Notas').id]: 'ver <b>esto</b>' } });
  const u = await sm.ok('list:item:update', { id: L, itemId: item.id, values: { [col('Prioridad').id]: 'high' } });
  assert.equal(u.item.values[col('Notas').id], 'ver <b>esto</b>');
  assert.equal(u.item.values[col('Prioridad').id], 'high');
  assert.ok(u.item.version >= 3);
  // clear a value
  const c = await sm.ok('list:item:update', { id: L, itemId: item.id, values: { [col('Notas').id]: null } });
  assert.equal(c.item.values[col('Notas').id], undefined);
});

test('board move: reorder and change status in one step', async () => {
  const o = await sm.ok('list:open', { id: L });
  const first = o.items[0];
  const r = await sm.ok('list:item:move', { id: L, itemId: item.id, after: null, values: { [col('Estado').id]: 'review' } });
  assert.equal(r.item.values[col('Estado').id], 'review');
  const again = await sm.ok('list:open', { id: L });
  assert.equal(again.items[0].id, item.id);
  assert.equal(again.items[1].id, first.id);
});

test('columns: add, rename, edit options (clears removed choices), move, delete (not the primary)', async () => {
  const a = await sm.ok('list:column:add', { id: L, name: 'Aprobado', type: 'checkbox' });
  await sg.waitFor('list:columns', (p) => p.columns.some((c) => c.id === a.column.id));
  const link = await sm.ok('list:column:add', { id: L, name: 'Documento', type: 'link' });
  await sm.ok('list:item:update', { id: L, itemId: item.id, values: { [link.column.id]: { url: 'https://example.com/doc', label: 'Doc' }, [a.column.id]: true } });
  assert.ok((await sm.emitAck('list:item:update', { id: L, itemId: item.id, values: { [link.column.id]: 'javascript:alert(1)' } })).error);
  assert.ok((await sm.emitAck('list:column:add', { id: L, name: 'X', type: 'html' })).error);
  await sm.ok('list:column:update', { id: L, columnId: a.column.id, name: 'Aprobado por cliente' });
  // remove the "review" choice -> items with it get cleared
  const estado = col('Estado');
  const choices = estado.options.choices.filter((c) => c.id !== 'review');
  await sm.ok('list:column:update', { id: L, columnId: estado.id, options: { choices } });
  const o = await sm.ok('list:open', { id: L });
  assert.equal(o.items.find((i) => i.id === item.id).values[estado.id], undefined);
  await sm.ok('list:column:move', { id: L, columnId: link.column.id, after: null });
  const o2 = await sm.ok('list:open', { id: L });
  assert.equal(o2.columns[1].id, link.column.id, 'right after the primary column');
  assert.ok((await sm.emitAck('list:column:delete', { id: L, columnId: col('Tarea').id })).error);
  await sm.ok('list:column:delete', { id: L, columnId: a.column.id });
  const o3 = await sm.ok('list:open', { id: L });
  assert.ok(!o3.columns.some((c) => c.id === a.column.id));
  assert.equal(o3.items.find((i) => i.id === item.id).values[a.column.id], undefined);
  cols = o3.columns;
});

test('item comments with counts and mention notifications', async () => {
  const r = await sg.ok('list:comment:add', { id: L, itemId: item.id, text: `¿Listo? <@${ids.member}>` });
  const ev = await sm.waitFor('list:comment', (p) => p.comment.id === r.comment.id);
  assert.equal(ev.count, 1);
  await sm.waitFor('message:new', (m) => m.blocks && m.blocks[0] && m.blocks[0].type === 'list' && m.blocks[0].itemId === item.id);
  const list = await sm.ok('list:comments', { id: L, itemId: item.id });
  assert.equal(list.comments.length, 1);
  const mine = await sm.ok('list:comment:add', { id: L, itemId: item.id, text: 'Sí' });
  assert.ok((await sg.emitAck('list:comment:delete', { commentId: mine.comment.id })).error, 'not the author nor a manager');
  assert.ok((await sm.emitAck('list:comment:edit', { commentId: r.comment.id, text: 'x' })).error, 'only the author edits');
  await sg.ok('list:comment:delete', { commentId: r.comment.id });
  await sm.ok('list:comment:delete', { commentId: mine.comment.id });
  assert.ok((await sx.emitAck('list:comments', { id: L, itemId: item.id })).error);
});

test('per-person view settings are saved', async () => {
  await sm.ok('list:prefs', { id: L, prefs: { view: 'board', groupBy: col('Estado').id, filters: [{ col: col('Prioridad').id, op: 'is', value: 'high' }] } });
  const o = await sm.ok('list:open', { id: L });
  assert.equal(o.prefs.view, 'board');
  const og = await sg.ok('list:open', { id: L });
  assert.deepEqual(og.prefs, {});
});

test('permissions: guests view-only, channel view-only, access revoked on leave', async () => {
  await sm.ok('list:update', { id: L, guestAccess: 'view' });
  const acc = await sg.waitFor('list:access', (x) => x.id === L && !x.canEdit);
  assert.equal(acc.canEdit, false);
  assert.equal((await sg.emitAck('list:item:add', { id: L, values: {} })).code, 'forbidden');
  await sm.ok('list:update', { id: L, guestAccess: 'edit' });
  assert.ok((await sg.emitAck('list:update', { id: L, permission: 'view' })).error);
  // leaving the conversation revokes the list live
  const extra = (await so.ok('channel:create', { name: 'temporal', isPrivate: true, userIds: [ids.member] })).id;
  const tl = await sm.ok('list:create', { title: 'Temporal', channelId: extra });
  await sm.ok('list:open', { id: tl.list.id });
  await sm.ok('channel:leave', { channelId: extra });
  await sm.waitFor('list:revoked', (x) => x.id === tl.list.id);
});

test('sharing a standalone list to a person and to a channel', async () => {
  const r = await sx.ok('list:create', { template: 'sales' });
  const id = r.list.id;
  assert.ok((await sm.emitAck('list:open', { id })).error);
  await sx.ok('list:share', { id, userIds: [ids.member], level: 'view' });
  const o = await sm.ok('list:open', { id });
  assert.equal(o.list.canEdit, false);
  assert.ok((await sm.emitAck('list:item:add', { id, values: {} })).error);
  assert.ok((await sg.emitAck('list:share', { id: L, channelIds: [ch.acme] })).error, 'guests cannot share');
});

test('due-date reminders are delivered by the bot to the assignees (and skipped when done)', async () => {
  const { db } = srv.ctx;
  const jobs = require('../../src/core/jobs');
  const due = col('Fecha límite');
  const tomorrow = new Date(Date.now() + 2 * 86400e3).toISOString().slice(0, 10);
  const a = await sm.ok('list:item:add', { id: L, values: { [col('Tarea').id]: 'Enviar propuesta', [col('Responsable').id]: [ids.member], [due.id]: tomorrow } });
  const b = await sm.ok('list:item:add', { id: L, values: { [col('Tarea').id]: 'Ya hecha', [col('Responsable').id]: [ids.member], [due.id]: tomorrow, [col('Estado').id]: 'done' } });
  const jobA = await jobs.get(`list-due:${a.item.id}:${due.id}`);
  assert.ok(jobA, 'reminder scheduled');
  assert.ok(jobA.run_at > Date.now());
  await db.run("UPDATE jobs SET run_at = ? WHERE dedupe_key LIKE 'list-due:%'", [Date.now() - 1000]);
  await jobs.tick();
  const dm = await sm.waitFor('message:new', (m) => m.blocks && m.blocks[0] && m.blocks[0].itemId === a.item.id);
  assert.match(dm.text, /vence hoy/);
  await sleep(300);
  assert.ok(!sm.events.some((e) => e.ev === 'message:new' && e.payload.blocks && e.payload.blocks[0] && e.payload.blocks[0].itemId === b.item.id), 'done items are not reminded');
  // clearing the date cancels the reminder
  const c = await sm.ok('list:item:add', { id: L, values: { [due.id]: tomorrow } });
  assert.ok(await jobs.get(`list-due:${c.item.id}:${due.id}`));
  await sm.ok('list:item:update', { id: L, itemId: c.item.id, values: { [due.id]: null } });
  assert.ok(!(await jobs.get(`list-due:${c.item.id}:${due.id}`)));
  await sm.ok('list:item:delete', { id: L, itemId: a.item.id });
});

test('time zone helper', () => {
  const { zonedEpoch } = require('../../src/features/canvases/lists');
  assert.equal(new Date(zonedEpoch(2031, 5, 20, 9, 'America/Bogota')).toISOString(), '2031-05-20T14:00:00.000Z');
  assert.equal(new Date(zonedEpoch(2031, 1, 10, 9, 'Europe/Madrid')).toISOString(), '2031-01-10T08:00:00.000Z');
});

test('delete list: only managers; viewers are revoked and the tab count drops', async () => {
  assert.ok((await sg.emitAck('list:delete', { id: L })).error);
  await sg.ok('list:open', { id: L });
  await sm.ok('list:delete', { id: L });
  const rv = await sg.waitFor('list:revoked', (x) => x.id === L);
  assert.equal(rv.deleted, true);
  assert.ok((await sg.emitAck('list:open', { id: L })).error);
  await sg.waitFor('channel:updated', (c) => c.id === ch.acme && c.listCount === 1);
});
