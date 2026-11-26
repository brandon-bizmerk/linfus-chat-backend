// Canvases: channel/standalone canvases, realtime block ops (LWW + versions), permissions & guest privacy,
// sharing, history, comments, images and Markdown export.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

let srv; const sockets = [];
let owner; let member; let outsider; let guest; let guest2;
let so; let sm; let sx; let sg; let sg2;
let ids = {};
const ch = {};
const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const bid = () => `b${Math.random().toString(36).slice(2, 12)}`;

test.before(async () => {
  srv = await startServer({ label: 'feat-canvases' });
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

let acmeCanvas;

test('channel canvas is created on first open by a member and shows up in the channel view', async () => {
  const none = await sm.ok('canvas:channel', { channelId: ch.acme });
  assert.equal(none.canvas, null);
  const r = await sm.ok('canvas:channel', { channelId: ch.acme, create: true });
  assert.ok(r.canvas.id);
  assert.equal(r.canvas.kind, 'channel');
  assert.equal(r.canvas.canEdit, true);
  acmeCanvas = r.canvas.id;
  const again = await so.ok('canvas:channel', { channelId: ch.acme, create: true });
  assert.equal(again.canvas.id, acmeCanvas, 'one canvas per conversation');
  const upd = await sg.waitFor('channel:updated', (c) => c.id === ch.acme && c.canvasId === acmeCanvas);
  assert.equal(upd.canvasId, acmeCanvas);
});

test('privacy: outsiders and guests of other channels cannot see or open the canvas', async () => {
  for (const s of [sx, sg2]) {
    assert.ok((await s.emitAck('canvas:open', { id: acmeCanvas })).error);
    assert.ok((await s.emitAck('canvas:channel', { channelId: ch.acme })).error);
    assert.ok((await s.emitAck('canvas:ops', { id: acmeCanvas, ops: [{ op: 'insert', id: bid(), type: 'p', content: [{ t: 'x' }] }] })).error);
    const l = await s.ok('canvas:list', {});
    assert.ok(!l.canvases.some((c) => c.id === acmeCanvas));
  }
  const res = await sx.ok('canvas:list', {});
  assert.deepEqual(res.canvases, []);
  // the guest in the channel can open it
  const g = await sg.ok('canvas:open', { id: acmeCanvas });
  assert.equal(g.canvas.canEdit, true);
  assert.equal(g.canvas.canManage, false);
});

test('block ops: insert / update / move / delete, broadcast to the room with versions (LWW)', async () => {
  const o = await so.ok('canvas:open', { id: acmeCanvas });
  await sm.ok('canvas:open', { id: acmeCanvas });
  const first = o.blocks[0].id;
  const a = bid(); const b = bid();
  const r = await so.ok('canvas:ops', {
    id: acmeCanvas,
    clientId: 'c1',
    ops: [
      { op: 'update', id: first, type: 'h1', content: [{ t: 'Plan' }] },
      { op: 'insert', id: a, after: first, type: 'check', content: [{ t: 'Tarea 1', b: 1 }], checked: false },
      { op: 'insert', id: b, after: a, type: 'p', content: [{ t: 'enlace', a: 'javascript:alert(1)' }, { t: '<img src=x onerror=alert(1)>' }, { m: ids.member }] },
    ],
  });
  assert.equal(r.rejected.length, 0);
  assert.equal(r.changes.length, 3);
  const got = await sm.waitFor('canvas:ops', (p) => p.id === acmeCanvas && p.clientId === 'c1');
  assert.equal(got.by, ids.owner);
  const bb = r.changes.find((c) => c.block && c.block.id === b).block;
  assert.ok(!bb.content.some((run) => run.a), 'javascript: links are dropped');
  assert.equal(bb.content[0].t, 'enlace<img src=x onerror=alert(1)>', 'text is stored as text (escaped on render)');
  assert.deepEqual(bb.content[1], { m: ids.member });

  // last writer wins on the same block; checked and content are independent fields
  const v1 = (await sm.ok('canvas:ops', { id: acmeCanvas, ops: [{ op: 'update', id: a, checked: true }] })).changes[0].block;
  const v2 = (await so.ok('canvas:ops', { id: acmeCanvas, ops: [{ op: 'update', id: a, content: [{ t: 'Tarea 1 (editada)' }] }] })).changes[0].block;
  assert.equal(v2.version, v1.version + 1);
  assert.equal(v2.checked, true, 'toggle survives a concurrent text edit');
  assert.equal(v2.content[0].t, 'Tarea 1 (editada)');

  // move b to the top
  const mv = await so.ok('canvas:ops', { id: acmeCanvas, ops: [{ op: 'move', id: b, after: null }] });
  const open = await sm.ok('canvas:open', { id: acmeCanvas });
  assert.equal(open.blocks[0].id, b);
  assert.ok(mv.version > r.version);

  // delete, then a concurrent update of the deleted block is rejected (no resurrection)
  await so.ok('canvas:ops', { id: acmeCanvas, ops: [{ op: 'delete', id: b }] });
  const late = await sm.ok('canvas:ops', { id: acmeCanvas, ops: [{ op: 'update', id: b, content: [{ t: 'tarde' }] }] });
  assert.equal(late.rejected[0].reason, 'deleted');
  const bad = await sm.ok('canvas:ops', { id: acmeCanvas, ops: [{ op: 'insert', id: bid(), type: 'script' }, { op: 'insert', id: 'x"><', type: 'p' }] });
  assert.equal(bad.rejected.length, 2);
});

test('many inserts at the same spot keep a consistent order (renormalization)', async () => {
  const o = await so.ok('canvas:open', { id: acmeCanvas });
  const anchor = o.blocks[0].id;
  let last = null;
  const inserted = [];
  for (let i = 0; i < 60; i++) {
    const id = bid();
    inserted.push(id);
    // always insert right after the anchor -> newest first
    // eslint-disable-next-line no-await-in-loop
    last = await so.ok('canvas:ops', { id: acmeCanvas, ops: [{ op: 'insert', id, after: anchor, type: 'p', content: [{ t: `n${i}` }] }] });
  }
  const again = await so.ok('canvas:open', { id: acmeCanvas });
  const order = again.blocks.map((b) => b.id);
  assert.deepEqual(order.slice(1, 61), inserted.reverse());
  assert.ok(last);
  // clean up for the next tests
  await so.ok('canvas:ops', { id: acmeCanvas, ops: inserted.map((id) => ({ op: 'delete', id })) });
});

test('presence: viewers are listed and cursors relayed; close removes the viewer', async () => {
  const o = await sg.ok('canvas:open', { id: acmeCanvas });
  assert.ok(o.viewers.some((v) => v.userId === ids.guest));
  await sg.ok('canvas:presence', { id: acmeCanvas, blockId: o.blocks[0].id });
  const p = await so.waitFor('canvas:presence', (x) => x.userId === ids.guest && x.blockId === o.blocks[0].id);
  assert.equal(p.id, acmeCanvas);
  await sg.ok('canvas:close', { id: acmeCanvas });
  await so.waitFor('canvas:presence', (x) => x.userId === ids.guest && x.left);
});

test('permissions: view-only for the channel and guests; only owner/admin manage access', async () => {
  await sg.ok('canvas:open', { id: acmeCanvas });
  assert.ok((await sg.emitAck('canvas:update', { id: acmeCanvas, guestAccess: 'edit' })).error, 'guests never manage access');
  assert.ok((await sg.emitAck('canvas:update', { id: acmeCanvas, permission: 'view' })).error);
  // Mario created the channel canvas (he manages it); the workspace owner is an admin
  await so.ok('canvas:update', { id: acmeCanvas, guestAccess: 'view' });
  const acc = await sg.waitFor('canvas:access', (x) => x.id === acmeCanvas);
  assert.equal(acc.canEdit, false);
  const denied = await sg.emitAck('canvas:ops', { id: acmeCanvas, ops: [{ op: 'insert', id: bid(), type: 'p' }] });
  assert.equal(denied.code, 'forbidden');
  await sm.ok('canvas:update', { id: acmeCanvas, title: 'Canvas del cliente' });
  await sg.waitFor('canvas:meta', (x) => x.id === acmeCanvas && x.title === 'Canvas del cliente');

  await sm.ok('canvas:update', { id: acmeCanvas, permission: 'view' }); // Mario created it: he manages it
  const o = await so.ok('canvas:open', { id: acmeCanvas });
  assert.equal(o.canvas.canEdit, true, 'admins keep editing');
  await so.ok('canvas:update', { id: acmeCanvas, permission: 'edit', guestAccess: 'edit' });
  const back = await sg.waitFor('canvas:access', (x) => x.id === acmeCanvas && x.canEdit);
  assert.ok(back.canEdit);
});

test('guests cannot create standalone canvases nor share', async () => {
  assert.equal((await sg.emitAck('canvas:create', { title: 'x' })).code, 'forbidden');
  const r = await sg.emitAck('canvas:share', { id: acmeCanvas, channelIds: [ch.acme] });
  assert.ok(r.error);
});

let doc;
test('standalone canvas from a template is private until shared; sharing posts a card and grants access', async () => {
  const t = await so.ok('canvas:templates', {});
  assert.deepEqual(t.templates.map((x) => x.key), ['meeting', 'brief', 'weekly', 'onboarding']);
  const c = await so.ok('canvas:create', { template: 'meeting' });
  doc = c.canvas.id;
  assert.equal(c.canvas.title, 'Notas de reunión');
  const o = await so.ok('canvas:open', { id: doc });
  assert.ok(o.blocks.length > 5);
  assert.ok(o.blocks.some((b) => b.type === 'check'));
  assert.ok((await sx.emitAck('canvas:open', { id: doc })).error, 'private until shared');

  // share with a person (view) -> DM card
  await so.ok('canvas:share', { id: doc, userIds: [ids.outsider], level: 'view' });
  const card = await sx.waitFor('message:new', (m) => m.blocks && m.blocks[0] && m.blocks[0].canvasId === doc);
  assert.equal(card.blocks[0].type, 'canvas');
  const ox = await sx.ok('canvas:open', { id: doc });
  assert.equal(ox.canvas.canEdit, false);
  assert.ok((await sx.emitAck('canvas:ops', { id: doc, ops: [{ op: 'insert', id: bid(), type: 'p' }] })).error);

  // share into the guest's channel -> the guest can open it; the other client's guest still cannot
  await so.ok('canvas:share', { id: doc, channelIds: [ch.acme], level: 'edit', text: 'Notas de la reunión' });
  const msg = await sg.waitFor('message:new', (m) => m.channelId === ch.acme && m.blocks && m.blocks[0].canvasId === doc);
  assert.equal(msg.text, 'Notas de la reunión');
  const og = await sg.ok('canvas:open', { id: doc });
  assert.equal(og.canvas.canEdit, true);
  assert.ok((await sg2.emitAck('canvas:open', { id: doc })).error);
  const shares = await sg.ok('canvas:shares', { id: doc });
  assert.ok(!shares.shares.some((s) => s.targetId === ids.outsider), 'guests do not learn about people they cannot see');
  const sharesOwner = await so.ok('canvas:shares', { id: doc });
  assert.equal(sharesOwner.shares.length, 2);

  // sharing to a conversation you are not in is refused
  assert.ok((await sm.emitAck('canvas:share', { id: doc, channelIds: [ch.beta] })).error);

  // unshare -> revoked live
  await sx.ok('canvas:open', { id: doc });
  await so.ok('canvas:unshare', { id: doc, targetType: 'user', targetId: ids.outsider });
  await sx.waitFor('canvas:revoked', (x) => x.id === doc);
  assert.ok((await sx.emitAck('canvas:open', { id: doc })).error);
  const listOwner = await so.ok('canvas:list', {});
  assert.ok(listOwner.canvases.some((x) => x.id === doc));
});

test('leaving the channel revokes access live', async () => {
  const extra = (await so.ok('channel:create', { name: 'proyecto-x', isPrivate: true, userIds: [ids.member] })).id;
  const c = await so.ok('canvas:channel', { channelId: extra, create: true });
  await sm.ok('canvas:open', { id: c.canvas.id });
  await sm.ok('channel:leave', { channelId: extra });
  await sm.waitFor('canvas:revoked', (x) => x.id === c.canvas.id);
  assert.ok((await sm.emitAck('canvas:open', { id: c.canvas.id })).error);
});

test('version history: list, view and restore', async () => {
  const o = await so.ok('canvas:open', { id: doc });
  const before = o.blocks.map((b) => b.id);
  await so.ok('canvas:ops', { id: doc, ops: before.slice(1).map((id) => ({ op: 'delete', id })) });
  const v = await so.ok('canvas:versions', { id: doc });
  assert.ok(v.versions.length >= 2);
  const created = v.versions.find((x) => x.reason === 'created');
  const detail = await so.ok('canvas:version', { id: doc, versionId: created.id });
  assert.equal(detail.version.blocks.length, before.length);
  assert.ok((await sx.emitAck('canvas:version', { id: doc, versionId: created.id })).error);
  await sg.ok('canvas:open', { id: doc });
  await so.ok('canvas:restore', { id: doc, versionId: created.id });
  await sg.waitFor('canvas:reload', (x) => x.id === doc);
  const after = await so.ok('canvas:open', { id: doc });
  assert.deepEqual(after.blocks.map((b) => b.id), before);
});

test('block comments: threads, resolve, mention notifies through the bot (only people with access)', async () => {
  const o = await so.ok('canvas:open', { id: acmeCanvas });
  const blockIdV = o.blocks[0].id;
  const root = (await sg.ok('canvas:comment:add', { id: acmeCanvas, blockId: blockIdV, text: `Revisar esto <@${ids.member}> <@${ids.outsider}>` })).comment;
  assert.equal(root.blockId, blockIdV);
  const dm = await sm.waitFor('message:new', (m) => m.blocks && m.blocks[0] && m.blocks[0].commentId === root.id);
  assert.match(dm.text, /te mencionó/);
  const reply = (await sm.ok('canvas:comment:add', { id: acmeCanvas, parentId: root.id, text: 'Listo' })).comment;
  assert.equal(reply.parentId, root.id);
  const res = (await so.ok('canvas:comment:resolve', { commentId: root.id, resolved: true })).comment;
  assert.ok(res.resolvedAt);
  assert.ok((await sm.emitAck('canvas:comment:edit', { commentId: root.id, text: 'hack' })).error, 'only the author edits');
  assert.ok((await sx.emitAck('canvas:comment:add', { id: acmeCanvas, blockId: blockIdV, text: 'x' })).error);
  await sleep(200);
  assert.ok(!sx.events.some((e) => e.ev === 'message:new' && e.payload.blocks && e.payload.blocks[0] && e.payload.blocks[0].commentId === root.id),
    'no notification to people without access');
  const again = await sm.ok('canvas:open', { id: acmeCanvas });
  assert.equal(again.comments.filter((c) => c.blockId === blockIdV).length, 2);
});

test('images: upload to canvas, access follows the canvas; insert from a channel file copies it', async () => {
  const fd = new FormData();
  fd.append('files', new Blob([PNG], { type: 'image/png' }), 'foto.png');
  const up = await owner.req('POST', `/api/canvases/${acmeCanvas}/images`, fd);
  assert.equal(up.status, 200, up.text);
  const fileId = up.body.files[0].id;
  const o = await so.ok('canvas:open', { id: acmeCanvas });
  const img = bid();
  const r = await so.ok('canvas:ops', { id: acmeCanvas, ops: [{ op: 'insert', id: img, after: o.blocks[0].id, type: 'image', attrs: { fileId } }] });
  assert.equal(r.changes[0].block.attrs.fileId, fileId);
  assert.equal((await guest.get(`/files/${fileId}`)).status, 200);
  assert.equal((await outsider.get(`/files/${fileId}`)).status, 404);
  // a file from another canvas / not linked cannot be referenced
  const bad = await so.ok('canvas:ops', { id: doc, ops: [{ op: 'insert', id: bid(), type: 'image', attrs: { fileId } }] });
  assert.equal(bad.rejected[0].reason, 'bad_file');
  // non-image upload refused; outsider cannot upload
  const fd2 = new FormData();
  fd2.append('files', new Blob(['hola'], { type: 'image/png' }), 'fake.png');
  assert.equal((await owner.req('POST', `/api/canvases/${acmeCanvas}/images`, fd2)).status, 400);
  const fd3 = new FormData();
  fd3.append('files', new Blob([PNG], { type: 'image/png' }), 'x.png');
  assert.equal((await outsider.req('POST', `/api/canvases/${acmeCanvas}/images`, fd3)).status, 403);

  // attach a channel file: guest2 cannot attach a file from #acme; owner can
  const fd4 = new FormData();
  fd4.append('channelId', ch.acme);
  fd4.append('files', new Blob([PNG], { type: 'image/png' }), 'canal.png');
  const chFile = (await owner.req('POST', `/api/upload?channelId=${ch.acme}`, fd4)).body.files[0];
  await so.ok('message:send', { channelId: ch.acme, text: 'foto', files: [chFile.id] });
  const pick = await so.ok('canvas:images', { id: doc });
  assert.ok(pick.files.some((f) => f.id === chFile.id));
  const att = await so.ok('canvas:attach', { id: doc, fileId: chFile.id });
  assert.notEqual(att.file.id, chFile.id, 'copied into the canvas');
  assert.ok((await sg2.emitAck('canvas:attach', { id: doc, fileId: chFile.id })).error);
});

test('markdown export', async () => {
  const r = await member.get(`/api/canvases/${acmeCanvas}/export.md`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/markdown/);
  assert.match(r.text, /^# Canvas del cliente/m);
  assert.match(r.text, /- \[x\] Tarea 1 \(editada\)/);
  assert.match(r.text, /!\[foto\.png\]\(http.*\/files\//);
  assert.equal((await outsider.get(`/api/canvases/${acmeCanvas}/export.md`)).status, 404);
});

test('DM / group canvases follow the conversation', async () => {
  const dm = await so.ok('dm:open', { userIds: [ids.member] });
  const dmId = dm.channel ? dm.channel.id : dm.id;
  const c = await sm.ok('canvas:channel', { channelId: dmId, create: true });
  assert.ok(c.canvas.id);
  assert.ok((await sx.emitAck('canvas:open', { id: c.canvas.id })).error);
  assert.ok((await sg.emitAck('canvas:open', { id: c.canvas.id })).error);
});

test('delete: only managers; removes the tab and revokes viewers', async () => {
  const c = await so.ok('canvas:create', { title: 'Borrador' });
  await so.ok('canvas:share', { id: c.canvas.id, userIds: [ids.member], level: 'edit' });
  await sm.ok('canvas:open', { id: c.canvas.id });
  assert.ok((await sm.emitAck('canvas:delete', { id: c.canvas.id })).error);
  await so.ok('canvas:delete', { id: c.canvas.id });
  const rv = await sm.waitFor('canvas:revoked', (x) => x.id === c.canvas.id);
  assert.equal(rv.deleted, true);
  assert.ok((await so.emitAck('canvas:open', { id: c.canvas.id })).error);
});
