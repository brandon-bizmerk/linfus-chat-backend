// Workspace settings & policies (+ enforcement), branding, default channels, analytics, audit log (redaction),
// data export (ZIP, public vs everything) and retention.
const test = require('node:test');
const assert = require('node:assert/strict');
const { unzipSync, strFromU8 } = require('fflate');
const { startServer, Client, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');

let srv; const sockets = [];
let owner; let admin; let member; let guest;
let ids = {}; let ch = {};
let so; let sa; let sm; let sg;
const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const patch = (c, body) => c.req('PATCH', '/api/admin/settings', body);
function png(w = 64, h = 64) {
  const b = Buffer.alloc(64);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(b, 0);
  b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
  return b;
}

test.before(async () => {
  srv = await startServer({ label: 'admin-workspace' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.random = so.bootstrap.channels.find((c) => c.name === 'random').id;
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  ch.ventas = (await so.ok('channel:create', { name: 'ventas', isPrivate: false })).id;
  ch.junta = (await so.ok('channel:create', { name: 'junta-directiva', isPrivate: true })).id;
  admin = await invitePerson(owner, { role: 'admin', name: 'Ada Admin', email: 'ada@b.co', channelIds: [ch.acme] });
  member = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [ch.acme, ch.ventas] });
  guest = await invitePerson(owner, { role: 'guest', channelIds: [ch.acme], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  ids = { owner: (await me(owner)).id, admin: (await me(admin)).id, member: (await me(member)).id, guest: (await me(guest)).id };
  sa = await sock(admin); sm = await sock(member); sg = await sock(guest);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('bootstrap carries policies + per-user permissions', () => {
  assert.equal(sm.bootstrap.policies.messages.editWindow, 'any');
  assert.equal(sm.bootstrap.permissions.createPublicChannel, true);
  assert.equal(sg.bootstrap.permissions.createPublicChannel, false);
  assert.equal(sg.bootstrap.permissions.mentionBroadcast, false, 'default: guests cannot use @channel');
  assert.equal(sa.bootstrap.permissions.admin, true);
});

test('settings validation and live updates', async () => {
  assert.equal((await patch(admin, { policies: { messages: { editWindow: 7 } } })).status, 400);
  assert.equal((await patch(admin, { policies: { files: { maxMb: 0 } } })).status, 400);
  assert.equal((await patch(admin, { policies: { files: { mode: 'allow', extensions: [] } } })).status, 400);
  assert.equal((await patch(admin, { policies: { retention: { mode: 'delete', days: 30 } } })).status, 403, 'retention: owner only');
  assert.equal((await patch(admin, { workspace: { name: '' } })).status, 400);
  const r = await patch(admin, { workspace: { name: 'Bizmerk Colombia', tz: 'America/Bogota' } });
  assert.equal(r.status, 200);
  const ws = await sg.waitFor('workspace:updated', (w) => w.name === 'Bizmerk Colombia');
  assert.equal(ws.tz, 'America/Bogota');
  assert.equal((await new Client(srv.base).get('/api/state')).body.workspace.name, 'Bizmerk Colombia');
});

test('@channel / @here: members yes, guests no; "admins" threshold blocks members', async () => {
  assert.match((await sg.emitAck('message:send', { channelId: ch.acme, text: 'Atención <!channel>' })).error, /invitados/);
  assert.ok((await sm.ok('message:send', { channelId: ch.acme, text: 'Atención <!here>' })).ok);
  await patch(admin, { policies: { mentions: { broadcast: 'admins' } } });
  await sm.waitFor('workspace:permissions', (p) => p.mentionBroadcast === false);
  assert.match((await sm.emitAck('message:send', { channelId: ch.acme, text: '<!everyone> hola' })).error, /administradores/);
  assert.ok((await sa.ok('message:send', { channelId: ch.acme, text: '<!channel> reunión' })).ok);
  await patch(admin, { policies: { mentions: { broadcast: 'members' } } });
});

test('edit & delete windows: never / minutes; admins can always delete', async () => {
  const m = (await sm.ok('message:send', { channelId: ch.ventas, text: 'primer borrador' })).message;
  await patch(admin, { policies: { messages: { editWindow: 'never', deleteWindow: 'never' } } });
  assert.match((await sm.emitAck('message:edit', { id: m.id, text: 'cambio' })).error, /no se pueden editar/);
  assert.match((await sm.emitAck('message:delete', { id: m.id })).error, /administradores/);
  await patch(admin, { policies: { messages: { editWindow: 1, deleteWindow: 1 } } });
  await srv.ctx.db.run('UPDATE messages SET created_at = ? WHERE id = ?', [Date.now() - 5 * 60e3, m.id]);
  assert.match((await sm.emitAck('message:edit', { id: m.id, text: 'cambio' })).error, /1 minuto/);
  assert.match((await sm.emitAck('message:delete', { id: m.id })).error, /1 minuto/);
  const fresh = (await sm.ok('message:send', { channelId: ch.ventas, text: 'nuevo' })).message;
  assert.ok((await sm.ok('message:edit', { id: fresh.id, text: 'nuevo (editado)' })).ok, 'inside the window');
  await patch(admin, { policies: { messages: { editWindow: 'never', deleteWindow: 'never' } } });
  assert.ok((await so.ok('message:delete', { id: m.id })).ok, 'owner deletes anything any time');
  await patch(admin, { policies: { messages: { editWindow: 'any', deleteWindow: 'any' } } });
  assert.ok((await sm.ok('message:delete', { id: fresh.id })).ok);
  const audit = (await owner.get('/api/admin/audit?category=messages')).body.events;
  assert.ok(audit.some((e) => e.action === 'message.deleted_by_admin' && e.meta.authorId === ids.member));
});

test('who can create channels', async () => {
  await patch(admin, { policies: { channels: { createPrivate: 'admins' } } });
  assert.match((await sm.emitAck('channel:create', { name: 'privado-mario', isPrivate: true })).error, /administradores/);
  assert.ok((await sm.ok('channel:create', { name: 'publico-mario', isPrivate: false })).id);
  assert.ok((await sa.ok('channel:create', { name: 'privado-ada', isPrivate: true })).id);
  await patch(admin, { policies: { channels: { createPublic: 'admins', createPrivate: 'members' } } });
  assert.match((await sm.emitAck('channel:create', { name: 'otro-publico', isPrivate: false })).error, /públicos/);
  await patch(admin, { policies: { channels: { createPublic: 'members' } } });
});

test('file rules: blocked extensions and size limit apply to uploads', async () => {
  await patch(admin, { policies: { files: { mode: 'block', extensions: ['exe', '.BAT'] } } });
  assert.deepEqual((await admin.get('/api/admin/settings')).body.policies.files.extensions, ['exe', 'bat']);
  const up = (name, bytes) => { const fd = new FormData(); fd.append('channelId', ch.ventas); fd.append('files', new Blob([Buffer.alloc(bytes, 1)]), name); return member.req('POST', `/api/upload?channelId=${ch.ventas}`, fd); };
  const bad = await up('instalar.exe', 10);
  assert.ok([400, 413, 415].includes(bad.status), `rejected (${bad.status})`);
  assert.match(bad.body.error, /\.exe/);
  assert.equal((await up('informe.pdf', 10)).status, 200);
  await patch(admin, { policies: { files: { mode: 'all', maxMb: 1 } } });
  assert.match((await up('grande.zip', 1024 * 1024 + 10)).body.error, /1 MB/);
  await patch(admin, { policies: { files: { maxMb: 50 } } });
});

test('logo: public endpoint falls back to the Bizmerk logo; admins upload / reset', async () => {
  const anon = new Client(srv.base);
  const def = await anon.get('/api/workspace/logo');
  assert.equal(def.status, 302);
  assert.equal(def.headers.get('location'), '/brand/bizmerk-logo.png');
  const fd = new FormData();
  fd.append('logo', new Blob([png(128, 128)], { type: 'image/png' }), 'logo.png');
  assert.equal((await member.req('POST', '/api/admin/workspace/logo', fd)).status, 403);
  const fd2 = new FormData();
  fd2.append('logo', new Blob([png(128, 128)], { type: 'image/png' }), 'logo.png');
  const r = await admin.req('POST', '/api/admin/workspace/logo', fd2);
  assert.equal(r.status, 200, r.text);
  assert.match(r.body.workspace.logoUrl, /^\/api\/workspace\/logo\?v=fil_/);
  const got = await anon.get('/api/workspace/logo');
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'image/png');
  await sg.waitFor('workspace:updated', (w) => !!w.logoUrl);
  assert.equal((await admin.req('DELETE', '/api/admin/workspace/logo')).body.workspace.logoUrl, null);
});

test('default channels: public only, #general always stays, new members join them', async () => {
  const r = await admin.req('PUT', '/api/admin/default-channels', { channelIds: [ch.ventas, ch.acme] });
  assert.deepEqual(r.body.defaultChannelIds.sort(), [ch.ventas, ch.general].sort(), 'private ignored, random removed, general kept');
  const nuevo = await invitePerson(owner, { name: 'Nuevo', email: 'nuevo@b.co' });
  const s = await sock(nuevo);
  assert.deepEqual(s.bootstrap.channels.filter((c) => c.isMember && c.type === 'public').map((c) => c.name).sort(), ['general', 'ventas']);
});

test('analytics: members, active people, messages per day, top channels never list private ones', async () => {
  for (let i = 0; i < 3; i++) await sm.ok('message:send', { channelId: ch.acme, text: `privado ${i}` });
  await so.ok('message:send', { channelId: ch.junta, text: 'confidencial' });
  await sm.ok('message:send', { channelId: ch.ventas, text: 'cotización enviada' });
  const a = (await admin.get('/api/admin/analytics?days=7')).body;
  assert.equal(a.series.length, 7);
  assert.ok(a.members.total >= 4);
  assert.equal(a.members.guests, 1);
  assert.ok(a.active.last7 >= 3);
  assert.ok(a.messages.private >= 4);
  assert.ok(a.series[6].total >= 1, 'today has messages');
  assert.ok(a.topChannels.every((c) => ![ch.acme, ch.junta].includes(c.id)), 'no private channels listed');
  assert.equal(a.topChannels[0].id, ch.ventas);
  assert.ok(a.storage.files >= 1);
  const csv = await admin.get('/api/admin/analytics.csv?days=7');
  assert.equal(csv.status, 200);
  assert.ok(csv.text.split('\r\n').length >= 8);
});

test('audit log: private conversations are redacted for admins who are not in them; owners see all', async () => {
  const byAdmin = (await admin.get('/api/admin/audit?category=channels&limit=200')).body.events;
  const junta = byAdmin.find((e) => e.action === 'channel.create' && e.target && e.target.label === 'Canal privado' && !e.meta.name);
  assert.ok(junta, 'admin (not a member of #junta-directiva) sees it redacted');
  assert.ok(!JSON.stringify(byAdmin).includes('junta-directiva'));
  const acme = byAdmin.find((e) => e.action === 'channel.create' && e.target && e.target.id === ch.acme);
  assert.equal(acme.target.label, '#cliente-acme', 'admin is a member of #cliente-acme');
  const byOwner = (await owner.get('/api/admin/audit?category=channels&limit=200')).body.events;
  assert.ok(JSON.stringify(byOwner).includes('junta-directiva'));
  const page1 = (await owner.get('/api/admin/audit?limit=5')).body;
  assert.equal(page1.events.length, 5);
  assert.ok(page1.hasMore);
  const page2 = (await owner.get(`/api/admin/audit?limit=5&before=${encodeURIComponent(page1.next)}`)).body;
  assert.ok(page2.events.every((e) => !page1.events.some((x) => x.id === e.id)));
  const actorOnly = (await owner.get(`/api/admin/audit?actor=${ids.member}`)).body.events;
  assert.ok(actorOnly.length && actorOnly.every((e) => e.actor && e.actor.id === ids.member));
  const csv = await admin.get('/api/admin/audit.csv?category=channels');
  assert.equal(csv.status, 200);
  assert.ok(!csv.text.includes('junta-directiva'), 'CSV is redacted too');
});

async function waitExport(c, id) {
  for (let i = 0; i < 40; i++) {
    await srv.ctx.jobs.tick();
    const e = (await c.get('/api/admin/exports')).body.exports.find((x) => x.id === id);
    if (e && (e.status === 'ready' || e.status === 'failed')) return e;
    await sleep(100);
  }
  throw new Error('export did not finish');
}

test('export: admins get public channels only (Slack format); owner can export everything', async () => {
  assert.equal((await admin.post('/api/admin/exports', { scope: 'all' })).status, 403);
  const r = await admin.post('/api/admin/exports', { scope: 'public', range: 'all' });
  assert.equal(r.status, 200, r.text);
  assert.equal((await admin.post('/api/admin/exports', { scope: 'public' })).status, 400, 'one at a time');
  const done = await waitExport(admin, r.body.export.id);
  assert.equal(done.status, 'ready');
  const dl = await fetch(`${srv.base}/api/admin/exports/${done.id}/download`, { headers: { cookie: admin.cookie } });
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-disposition'), /attachment/);
  const files = unzipSync(new Uint8Array(await dl.arrayBuffer()));
  const names = Object.keys(files);
  for (const n of ['users.json', 'channels.json', 'usergroups.json', 'workspace.json', 'integration_logs.json']) assert.ok(names.includes(n), n);
  assert.ok(!names.includes('groups.json') && !names.includes('dms.json'));
  assert.ok(!names.some((n) => n.startsWith('cliente-acme/') || n.startsWith('junta-directiva/')), 'no private channels');
  assert.ok(names.some((n) => /^ventas\/\d{4}-\d{2}-\d{2}\.json$/.test(n)));
  const chans = JSON.parse(strFromU8(files['channels.json']));
  assert.ok(chans.every((c) => c.name !== 'cliente-acme'));
  const day = JSON.parse(strFromU8(files[names.find((n) => n.startsWith('ventas/'))]));
  assert.ok(day[0].ts && day[0].type === 'message');
  assert.equal((await member.get(`/api/admin/exports/${done.id}/download`)).status, 403);

  const all = await owner.post('/api/admin/exports', { scope: 'all', range: '30d' });
  const fin = await waitExport(owner, all.body.export.id);
  assert.equal(fin.status, 'ready');
  assert.ok(!(await admin.get('/api/admin/exports')).body.exports.some((e) => e.id === fin.id), 'admins do not see full exports');
  assert.equal((await fetch(`${srv.base}/api/admin/exports/${fin.id}/download`, { headers: { cookie: admin.cookie } })).status, 404);
  const zip = unzipSync(new Uint8Array(await (await fetch(`${srv.base}/api/admin/exports/${fin.id}/download`, { headers: { cookie: owner.cookie } })).arrayBuffer()));
  assert.ok(Object.keys(zip).includes('groups.json'));
  assert.ok(Object.keys(zip).some((n) => n.startsWith('junta-directiva/')));
  const ev = (await owner.get('/api/admin/audit?category=exports')).body.events.map((e) => e.action);
  assert.ok(ev.includes('export.requested') && ev.includes('export.downloaded'));
});

test('retention: owner sets "delete after N days"; shortening waits 24 h; purge removes old messages everywhere', async () => {
  const { db } = srv.ctx;
  const old = (await sm.ok('message:send', { channelId: ch.ventas, text: 'mensaje-antiguo-xyz' })).message;
  const reply = (await so.ok('message:send', { channelId: ch.ventas, text: 'respuesta reciente', parentId: old.id })).message;
  const recent = (await sm.ok('message:send', { channelId: ch.ventas, text: 'mensaje-reciente-xyz' })).message;
  await db.run('UPDATE messages SET created_at = ? WHERE id = ?', [Date.now() - 40 * 864e5, old.id]);
  const prev = (await owner.get('/api/admin/retention/preview?days=30')).body;
  assert.equal(prev.messages, 2, 'parent + its reply');
  const r = await patch(owner, { policies: { retention: { mode: 'delete', days: 30 } } });
  assert.equal(r.status, 200);
  assert.ok(r.body.policies.retention.effectiveAt > Date.now() + 23 * 36e5, 'takes effect in 24 h');
  assert.equal((await srv.ctx.admin.runRetention()).pending, true);
  assert.ok(await db.get('SELECT 1 AS x FROM messages WHERE id = ?', [old.id]));
  // simulate the 24 h passing
  const p = srv.ctx.policies.get();
  await srv.ctx.policies.save({ ...p, retention: { ...p.retention, effectiveAt: Date.now() - 1000 } });
  const out = await srv.ctx.admin.runRetention();
  assert.equal(out.messages, 2);
  assert.equal(await db.get('SELECT 1 AS x FROM messages WHERE id = ?', [old.id]), undefined);
  assert.equal(await db.get('SELECT 1 AS x FROM messages WHERE id = ?', [reply.id]), undefined);
  assert.ok(await db.get('SELECT 1 AS x FROM messages WHERE id = ?', [recent.id]));
  const hits = await sm.ok('search', { q: 'mensaje' });
  const texts = JSON.stringify(hits);
  assert.ok(!texts.includes('antiguo-xyz') && texts.includes('reciente-xyz'), 'search index updated');
  await sm.waitFor('message:deleted', (e) => e.id === old.id);
  assert.ok((await owner.get('/api/admin/audit?category=messages')).body.events.some((e) => e.action === 'retention.purge'));
  const keep = await patch(owner, { policies: { retention: { mode: 'keep' } } });
  assert.equal(keep.body.policies.retention.effectiveAt, null);
});
