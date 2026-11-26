// ClickUp connector against a local fake API: admin-only settings, encrypted token (only last 4 shown), SSRF-safe
// base URL, workspace/list picking, mapping (status / priority / due / assignees by email), pagination, 429 retry,
// timeouts, bad token, deletions, status write-back and privacy (internal unless mapped to a shared channel).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');
const { startFakeClickUp, cuTask } = require('./fake-clickup');
const safeHttp = require('../../src/features/workflows/safe-http');

const TOKEN = 'pk_1_GOODTOKEN0123456789';
let srv; let fake; const sockets = [];
let owner; let member; let guest; let so; let sm; let sg;
const ids = {}; const ch = {};
const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const byExt = async (id) => srv.ctx.db.get("SELECT * FROM tasks WHERE source = 'clickup' AND external_id = ?", [id]);
const assignees = async (taskId) => (await srv.ctx.db.all('SELECT user_id FROM task_assignees WHERE task_id = ?', [taskId])).map((r) => r.user_id).sort();

test.before(async () => {
  fake = await startFakeClickUp({ token: TOKEN });
  safeHttp.testAllowHosts.add('127.0.0.1');
  srv = await startServer({ label: 'tasks-clickup' });
  srv.ctx.tasks.clickup.tune({ backoffMs: 20, maxBackoffMs: 60, timeoutMs: 600 });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  member = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [ch.acme] });
  guest = await invitePerson(owner, { role: 'guest', channelIds: [ch.acme], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  ids.owner = (await me(owner)).id; ids.member = (await me(member)).id; ids.guest = (await me(guest)).id;
  sm = await sock(member); sg = await sock(guest);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); await fake.close(); safeHttp.testAllowHosts.delete('127.0.0.1'); });

test('only owners / admins manage the connector', async () => {
  assert.ok((await sm.emitAck('tasks:clickup:get')).error);
  assert.ok((await sg.emitAck('tasks:clickup:save', { token: TOKEN })).error);
  assert.ok((await sm.emitAck('tasks:clickup:sync')).error);
  const v = await so.ok('tasks:clickup:get');
  assert.equal(v.configured, false);
  assert.equal(v.baseUrl, 'https://api.clickup.com/api/v2');
});

test('SSRF-safe base URL and token validation', async () => {
  assert.match((await so.emitAck('tasks:clickup:save', { token: TOKEN, baseUrl: 'http://169.254.169.254/api/v2' })).error, /segur|URL|https/i);
  assert.match((await so.emitAck('tasks:clickup:save', { token: TOKEN, baseUrl: 'http://localhost:9/api' })).error, /segur|URL|https/i);
  assert.match((await so.emitAck('tasks:clickup:save', { token: TOKEN, baseUrl: 'ftp://example.com' })).error, /URL|https/i);
  // bad token: rejected by ClickUp (401) -> not saved
  const r = await so.emitAck('tasks:clickup:save', { token: 'pk_1_BADTOKEN000000000', baseUrl: fake.baseUrl });
  assert.match(r.error, /token/i);
  assert.equal((await so.ok('tasks:clickup:get')).configured, false);
});

test('token is stored encrypted and never returned (only the last 4)', async () => {
  const v = await so.ok('tasks:clickup:save', { token: TOKEN, baseUrl: fake.baseUrl });
  assert.equal(v.configured, true);
  assert.equal(v.last4, TOKEN.slice(-4));
  assert.ok(!JSON.stringify(v).includes(TOKEN));
  assert.deepEqual(v.teams.map((t) => t.id), ['T1', 'TSLOW']);
  const rows = await srv.ctx.db.all('SELECT value FROM settings');
  assert.ok(!rows.some((r) => r.value.includes(TOKEN)), 'plaintext token is not in the database');
  assert.ok(!JSON.stringify(await so.ok('tasks:clickup:get')).includes(TOKEN));
  assert.equal(so.bootstrap.tasks.clickup && JSON.stringify(so.bootstrap.tasks.clickup).includes(TOKEN), false);
  assert.equal(fake.state.requests.at(-1).auth, TOKEN, 'sent as the Authorization header');
});

test('hierarchy: lists of a workspace (spaces, folders, folderless); timeouts are reported', async () => {
  const r = await so.ok('tasks:clickup:lists', { teamId: 'T1' });
  assert.deepEqual(r.lists.map((l) => `${l.id}:${l.space}/${l.folder}/${l.name}`).sort(), ['L1:Clientes//Interno', 'L2:Clientes/ACME/Campañas ACME']);
  const slow = await so.emitAck('tasks:clickup:lists', { teamId: 'TSLOW' });
  assert.match(slow.error, /tiempo|respond/i);
});

test('sync maps tasks, retries after 429, paginates and keeps ClickUp tasks internal', async () => {
  const now = Date.now();
  fake.state.tasks.L1 = [
    cuTask('a1', { name: 'Reporte mensual interno', status: { status: 'in progress', type: 'custom' }, priority: 'urgent', due: Date.UTC(2026, 9, 20, 15, 0), dueTime: true, assignees: [{ email: 'MARIO@b.co' }, { email: 'freelancer@x.com', name: 'Freelancer' }, { email: 'carla@acme.com' }] }),
    cuTask('a2', { name: 'Pauta Meta', status: { status: 'review', type: 'custom' }, priority: 'low' }),
    cuTask('a3', { name: 'Factura', status: { status: 'to do', type: 'open' } }),
    cuTask('a4', { name: 'Cerrada hace poco', status: { status: 'complete', type: 'closed' }, closed: now - 3600e3, updated: now - 3600e3 }),
  ];
  fake.state.tasks.L2 = [
    cuTask('b1', { name: 'Banner Black Friday', priority: 'high', due: Date.UTC(2026, 10, 27, 9, 0), assignees: [{ email: 'carla@acme.com' }, { email: 'mario@b.co' }] }),
  ];
  await so.ok('tasks:clickup:setLists', { teamId: 'T1', lists: [{ id: 'L1', name: 'Interno' }, { id: 'L2', name: 'Campañas ACME', channelId: ch.acme }] });
  fake.failNext(/^\/list\/L1\/task$/, 429, { 'Retry-After': '1', 'X-RateLimit-Remaining': '0' });
  const before = fake.state.requests.length;
  const r = await so.ok('tasks:clickup:sync');
  assert.equal(r.result.ok, true, JSON.stringify(r.result));
  assert.equal(r.result.created, 5);
  const l1Calls = fake.state.requests.slice(before).filter((q) => q.path === '/list/L1/task' && q.query.include_closed === 'false');
  assert.ok(l1Calls.length >= 3, 'retried after 429 and paginated (2 per page)');

  const a1 = (await byExt('a1'));
  assert.equal(a1.status, 'doing');
  assert.equal(a1.priority, 'urgent');
  assert.equal(a1.due_at, Date.UTC(2026, 9, 20, 15, 0));
  assert.equal(a1.external_url, 'https://app.clickup.com/t/a1');
  assert.equal(a1.channel_id, null);
  assert.deepEqual((await assignees(a1.id)), [ids.member], 'matched by email; the guest is never assigned an internal task');
  assert.deepEqual(JSON.parse(a1.external_people), ['Freelancer']);
  assert.equal((await byExt('a2')).status, 'review');
  assert.equal((await byExt('a2')).priority, 'low');
  assert.equal((await byExt('a3')).status, 'todo');
  assert.equal((await byExt('a3')).priority, 'normal');
  assert.equal((await byExt('a4')).status, 'done');
  const b1 = (await byExt('b1'));
  assert.equal(b1.channel_id, ch.acme, 'explicit mapping to a shared channel');
  assert.equal(b1.due_at, null, 'no time in ClickUp -> all-day');
  assert.ok(b1.due_date);
  assert.deepEqual((await assignees(b1.id)), [ids.member, ids.guest].sort());

  // privacy
  const gAll = (await sg.ok('tasks:list', { view: 'all' })).items.map((t) => t.title);
  assert.deepEqual(gAll, ['Banner Black Friday'], 'the guest only sees the list mapped to their channel');
  assert.deepEqual((await sg.ok('tasks:search', { q: 'reporte' })).items, []);
  assert.equal((await sg.emitAck('task:get', { id: a1.id })).code, 'not_found');
  const gView = (await sg.ok('task:get', { id: b1.id })).task;
  assert.deepEqual(gView.externalPeople, []);
  const mAll = (await sm.ok('tasks:list', { view: 'all' })).items.map((t) => t.title);
  assert.ok(mAll.includes('Reporte mensual interno'));
  const mine = (await sm.ok('tasks:list', { view: 'mine' })).items.map((t) => t.title);
  assert.ok(mine.includes('Reporte mensual interno') && mine.includes('Banner Black Friday'));
});

test('re-sync updates, removes deleted tasks, and re-maps the channel', async () => {
  fake.state.tasks.L1 = fake.state.tasks.L1.filter((t) => t.id !== 'a3');
  fake.state.tasks.L1[0].name = 'Reporte mensual interno v2';
  fake.state.tasks.L1[0].date_updated = String(Date.now());
  const r = await so.ok('tasks:clickup:sync');
  assert.equal(r.result.removed, 1);
  assert.equal((await byExt('a3')), undefined);
  assert.equal((await byExt('a1')).title, 'Reporte mensual interno v2');
  // un-mapping L2 makes it internal again: the guest loses it
  const b1 = (await byExt('b1'));
  await so.ok('tasks:clickup:setLists', { teamId: 'T1', lists: [{ id: 'L1', name: 'Interno' }, { id: 'L2', name: 'Campañas ACME', channelId: null }] });
  await sg.waitFor('task:removed', (p) => p.id === b1.id);
  assert.equal((await byExt('b1')).channel_id, null);
  assert.deepEqual((await assignees(b1.id)), [ids.member], 'guest assignment dropped with the mapping');
  assert.equal((await sg.emitAck('task:get', { id: b1.id })).code, 'not_found');
});

test('status changes are written back to ClickUp; other fields stay read-only', async () => {
  const a2 = (await byExt('a2'));
  const r = await sm.ok('task:update', { id: a2.id, status: 'done', title: 'Hackeado' });
  assert.equal(r.task.status, 'done');
  assert.equal(r.task.title, 'Pauta Meta');
  assert.deepEqual(fake.state.puts.at(-1), { id: 'a2', body: { status: 'complete' } });
  await sm.ok('task:update', { id: a2.id, status: 'doing' });
  assert.deepEqual(fake.state.puts.at(-1), { id: 'a2', body: { status: 'in progress' } });
  assert.ok((await sm.emitAck('task:delete', { id: a2.id })).error, 'cannot delete ClickUp tasks here');
  // failure in ClickUp -> no local change
  fake.failNext(/^\/task\/a2$/, 400, {}, 1);
  const bad = await sm.emitAck('task:update', { id: a2.id, status: 'review' });
  assert.match(bad.error, /ClickUp/);
  assert.equal((await byExt('a2')).status, 'doing');
});

test('revoked token: sync reports it and keeps the tasks', async () => {
  const count = (await srv.ctx.db.get("SELECT COUNT(*) AS n FROM tasks WHERE source = 'clickup'")).n;
  fake.state.token = 'pk_other';
  const r = await so.ok('tasks:clickup:sync');
  assert.equal(r.result.ok, false);
  assert.match(r.result.error, /token/i);
  assert.match((await so.ok('tasks:clickup:get')).lastError, /token/i);
  assert.equal((await srv.ctx.db.get("SELECT COUNT(*) AS n FROM tasks WHERE source = 'clickup'")).n, count);
  fake.state.token = TOKEN;
});

test('periodic sync is scheduled; clearing the token stops it and removes ClickUp tasks', async () => {
  const job = await srv.ctx.jobs.get('tasks.clickup.sync');
  assert.ok(job && job.status === 'pending');
  assert.ok(job.run_at > Date.now() + 60e3);
  await so.ok('tasks:clickup:save', { clearToken: true });
  assert.equal(await srv.ctx.jobs.get('tasks.clickup.sync'), undefined);
  assert.equal((await srv.ctx.db.get("SELECT COUNT(*) AS n FROM tasks WHERE source = 'clickup'")).n, 0);
  await sleep(50);
});
