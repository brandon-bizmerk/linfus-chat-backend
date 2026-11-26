// Regression tests for the Claude security review of canvases + lists (media review).
// Guests must not use a canvas / list to reach people they may no longer message, nor bypass the upload / posting rules.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

let srv; const sockets = [];
let owner; let member; let outsider; let guest;
let so; let sm; let sx; let sg;
let ids = {};
const ch = {};
const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const bid = () => `b${Math.random().toString(36).slice(2, 12)}`;
const bannerFor = (s, pred) => s.events.some((e) => e.ev === 'message:new' && e.payload.blocks && e.payload.blocks[0] && pred(e.payload.blocks[0]));

test.before(async () => {
  srv = await startServer({ label: 'canvases-review-claude' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  ch.beta = (await so.ok('channel:create', { name: 'cliente-beta', isPrivate: true })).id;
  ch.proyecto = (await so.ok('channel:create', { name: 'proyecto-abierto' })).id; // public
  member = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [ch.acme, ch.proyecto] });
  outsider = await invitePerson(owner, { name: 'Olga', email: 'olga@b.co' });
  guest = await invitePerson(owner, { role: 'guest', channelIds: [ch.acme, ch.beta, ch.proyecto], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  ids = { owner: (await me(owner)).id, member: (await me(member)).id, outsider: (await me(outsider)).id, guest: (await me(guest)).id };
  sm = await sock(member); sx = await sock(outsider); sg = await sock(guest);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('a guest who no longer shares a channel with someone cannot keep writing to them through their DM canvas / list', async () => {
  const dm = await sg.ok('dm:open', { userIds: [ids.member] });
  const cv = (await sm.ok('canvas:channel', { channelId: dm.id, create: true })).canvas;
  const lst = (await sm.ok('list:create', { channelId: dm.id, title: 'Pendientes' })).list;
  const o = await sg.ok('canvas:open', { id: cv.id });
  const lo = await sg.ok('list:open', { id: lst.id });
  const item = lo.items[0] || (await sm.ok('list:item:add', { id: lst.id, values: {} })).item;
  // While they share #cliente-acme the DM (and its canvas) is writable.
  await sg.ok('canvas:ops', { id: cv.id, ops: [{ op: 'update', id: o.blocks[0].id, content: [{ t: 'hola' }] }] });

  await so.ok('channel:remove', { channelId: ch.acme, userId: ids.guest });
  await so.ok('channel:remove', { channelId: ch.proyecto, userId: ids.guest }); // only #cliente-beta is left, without Mario
  const msg = await sg.emitAck('message:send', { channelId: dm.id, text: 'sigo aquí' });
  assert.ok(msg.error, 'baseline: the DM itself is closed for new messages');

  const ops = await sg.emitAck('canvas:ops', { id: cv.id, ops: [{ op: 'insert', id: bid(), after: o.blocks[0].id, type: 'p', content: [{ t: 'escríbeme por aquí' }] }] });
  assert.ok(ops.error, 'the DM canvas is read-only for the guest');
  const cm = await sg.emitAck('canvas:comment:add', { id: cv.id, blockId: o.blocks[0].id, text: `<@${ids.member}> te escribo por el canvas` });
  assert.ok(cm.error, 'no comments (they notify) either');
  const li = await sg.emitAck('list:item:add', { id: lst.id, values: {} });
  assert.ok(li.error, 'the DM list is read-only for the guest');
  const lc = await sg.emitAck('list:comment:add', { id: lst.id, itemId: item.id, text: `<@${ids.member}> hola` });
  assert.ok(lc.error, 'no list comments either');
  assert.ok((await sg.emitAck('list:create', { channelId: dm.id, title: 'Escríbeme aquí' })).error, 'no new lists there (title = content)');
  const mOps = await sm.emitAck('canvas:ops', { id: cv.id, ops: [{ op: 'insert', id: bid(), after: o.blocks[0].id, type: 'p', content: [{ t: 'respuesta' }] }] });
  assert.ok(mOps.error, 'the member cannot write to the guest there either (same rule as the DM)');
  const view = await sg.ok('canvas:open', { id: cv.id });
  assert.equal(view.canvas.canEdit, false, 'still readable, like the DM history');
});

test('in a shared channel where only the team may post, guests cannot edit its canvas / lists nor comment', async () => {
  const cv = (await so.ok('canvas:channel', { channelId: ch.beta, create: true })).canvas;
  const lst = (await so.ok('list:create', { channelId: ch.beta, title: 'Solicitudes' })).list;
  const item = (await so.ok('list:item:add', { id: lst.id, values: {} })).item;
  const o = await sg.ok('canvas:open', { id: cv.id });
  await so.ok('guests:channel:policy', { channelId: ch.beta, canPost: false });
  const ops = await sg.emitAck('canvas:ops', { id: cv.id, ops: [{ op: 'update', id: o.blocks[0].id, content: [{ t: 'publico igual' }] }] });
  assert.ok(ops.error, 'canvas is view-only for guests');
  assert.ok((await sg.emitAck('canvas:comment:add', { id: cv.id, blockId: o.blocks[0].id, text: 'x' })).error, 'no canvas comments');
  assert.ok((await sg.emitAck('list:item:add', { id: lst.id, values: {} })).error, 'list is view-only for guests');
  assert.ok((await sg.emitAck('list:comment:add', { id: lst.id, itemId: item.id, text: 'x' })).error, 'no list comments');
  assert.equal((await sg.ok('canvas:open', { id: cv.id })).canvas.canEdit, false);
  assert.ok((await sg.emitAck('list:create', { channelId: ch.beta, title: 'Publico igual' })).error, 'guests cannot create lists there');
  await so.ok('guests:channel:policy', { channelId: ch.beta, canPost: true });
  await sg.ok('canvas:ops', { id: cv.id, ops: [{ op: 'update', id: o.blocks[0].id, content: [{ t: 'ya puedo' }] }] });
});

test('comment mentions never notify people the author cannot see (guest → workspace member outside their channels)', async () => {
  // re-add the guest to the public channel; Olga is not a member but previews it
  await so.ok('channel:add', { channelId: ch.proyecto, userIds: [ids.guest] });
  const cv = (await sm.ok('canvas:channel', { channelId: ch.proyecto, create: true })).canvas;
  const lst = (await sm.ok('list:create', { channelId: ch.proyecto, title: 'Tareas' })).list;
  const item = (await sm.ok('list:item:add', { id: lst.id, values: {} })).item;
  const o = await sg.ok('canvas:open', { id: cv.id });
  await sx.ok('canvas:open', { id: cv.id }); // Olga can view (public channel) — the guest gets her id via presence
  await sg.waitFor('canvas:presence', (p) => p.userId === ids.outsider);
  assert.ok(!(await srv.ctx.access.canSeeUser(await srv.ctx.access.getUser(ids.guest), ids.outsider)), 'Olga is outside the guest\'s channels');
  const c = (await sg.ok('canvas:comment:add', { id: cv.id, blockId: o.blocks[0].id, text: `<@${ids.outsider}> <@${ids.member}> mira` })).comment;
  await sm.waitFor('message:new', (m) => m.blocks && m.blocks[0] && m.blocks[0].commentId === c.id); // control: Mario is notified
  await sg.ok('list:comment:add', { id: lst.id, itemId: item.id, text: `<@${ids.outsider}> hola` });
  await sleep(300);
  assert.ok(!bannerFor(sx, (b) => b.commentId === c.id), 'no canvas-comment notification to Olga');
  assert.ok(!bannerFor(sx, (b) => b.type === 'list' && b.itemId === item.id), 'no list-comment notification to Olga');
});

test('canvas image uploads follow the workspace rule "guests cannot upload files"', async () => {
  const cv = (await sm.ok('canvas:channel', { channelId: ch.proyecto })).canvas;
  const up = async (c) => {
    const fd = new FormData();
    fd.append('files', new Blob([PNG], { type: 'image/png' }), 'x.png');
    return fetch(`${srv.base}/api/canvases/${cv.id}/images`, { method: 'POST', headers: { cookie: c.cookie }, body: fd });
  };
  const s = await owner.req('PUT', '/api/files/settings', { guestsCanUpload: false });
  assert.equal(s.status, 200, s.text);
  try {
    assert.equal((await up(guest)).status, 403, 'guest upload into a canvas is refused');
    assert.equal((await up(member)).status, 200, 'members still can');
  } finally {
    await owner.req('PUT', '/api/files/settings', { guestsCanUpload: true });
  }
  assert.equal((await up(guest)).status, 200, 'allowed again with the policy on');
});
