// Review fixes for Bizmerk IA (findings #16–#20), with the injected mock Anthropic client (no key, no network):
//  #16 deleting the @Claude question before the answer streams must not crash the server
//  #17 Buscador / @Claude / summaries never reveal private channel names or hidden people to guests
//  #18 the answer is stored once, complete (no "La entrega d ▍" fragments in message:new / notifications)
//  #19 "Resumir canal › No leídos" uses the unread boundary captured when the channel was opened
//  #20 AI error notices are ephemeral (only the requester sees them) outside the DM with Claude
delete process.env.ANTHROPIC_API_KEY;
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');
const { createMock } = require('./mock-anthropic');
const llm = require('../../src/features/ai/llm');
const db = require('../../src/db');
const path = require('path');
const { spawn } = require('child_process');

// node:test turns an uncaught exception into a test failure instead of killing the process: track them explicitly.
const uncaught = [];
process.on('uncaughtException', (e) => uncaught.push(e));

const CLAUDE = 'usr_claude';
const KEY = 'sk-ant-api03-test-0123456789abcdefghijWXYZ';

let srv; const sockets = [];
let owner; let member; let guest; let pedro;
let so; let sm; let sg;
const ids = {}; const ch = {};
const mock = createMock();

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const post = async (s, channelId, text, extra = {}) => (await s.ok('message:send', { channelId, text, ...extra })).message;
const claudeRows = async (parentId) => db.all('SELECT * FROM messages WHERE parent_id = ? AND user_id = ?', [parentId, CLAUDE]);
async function botReply(parentId, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const row = await db.get('SELECT * FROM messages WHERE parent_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 1', [parentId, CLAUDE]);
    if (row) return { ...row, blocks: row.blocks ? JSON.parse(row.blocks) : null };
    await sleep(40);
  }
  throw new Error('no bot reply');
}
const statusDone = (s, parentId, ms = 8000) => s.waitFor('ai:status', (p) => p.parentId === parentId && p.state === 'done', ms);

test.before(async () => {
  srv = await startServer({ label: 'ai-fixes' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  ch.secret = (await so.ok('channel:create', { name: 'fusion-secreta-globex', isPrivate: true })).id;
  member = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [ch.acme] });
  pedro = await invitePerson(owner, { name: 'Pedro Interno Confidencial', email: 'pedro@b.co', channelIds: [ch.secret] });
  guest = await invitePerson(owner, { role: 'guest', channelIds: [ch.acme], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  ids.owner = (await me(owner)).id; ids.member = (await me(member)).id; ids.guest = (await me(guest)).id; ids.pedro = (await me(pedro)).id;
  sm = await sock(member); sg = await sock(guest);
  await so.ok('ai:admin:update', { apiKey: KEY });
  llm.setClientFactory(() => mock.client);
});
test.after(async () => { llm.setClientFactory(null); sockets.forEach((s) => s.close()); await srv.stop(); });

// ---------------------------------------------------------------- #16
test('#16 deleting the @Claude question before the answer streams keeps the server alive, posts nothing and stops the model', async () => {
  mock.reset();
  // first text chunk arrives ~300 ms after the request: the question is deleted before that
  mock.push({ text: 'La entrega del proyecto ACME se movió al viernes por la tarde, según el último acuerdo.', delayMs: 300 });
  const m = await post(sm, ch.acme, '<@usr_claude> ¿cuándo es la entrega?');
  await sm.waitFor('ai:status', (p) => p.parentId === m.id && p.state === 'thinking');
  await sm.ok('message:delete', { id: m.id });
  await statusDone(sm, m.id);
  await sleep(800); // past the first chunk: the old code crashed the process here
  assert.equal((await claudeRows(m.id)).length, 0, 'no orphan reply for a deleted question');
  const cfg = await sm.ok('ai:config');
  assert.equal(cfg.configured, true, 'server still answers');
  const r = await fetch(`${srv.base}/api/ai/avatar/claude.svg`);
  assert.equal(r.status, 200, 'HTTP still served');
  // either the question was deleted before the model was called (no call at all) or the call was aborted
  const last = mock.calls.at(-1);
  assert.ok(!last || last.opts.signal.aborted === true, 'no model call, or the model call was aborted (no more tokens billed)');

  // deleted mid-answer (after the live preview started): still no reply, still alive
  mock.push({ text: 'Primero reviso el hilo y luego te confirmo la fecha exacta de la entrega del proyecto.', delayMs: 120 });
  const m2 = await post(sm, ch.acme, '<@usr_claude> confirma la fecha');
  await sm.waitFor('ai:status', (p) => p.parentId === m2.id && p.state === 'writing' && typeof p.preview === 'string', 8000);
  await sm.ok('message:delete', { id: m2.id });
  await statusDone(sm, m2.id);
  await sleep(300);
  assert.equal((await claudeRows(m2.id)).length, 0);
  assert.equal((await sm.ok('ai:config')).configured, true);
  assert.deepEqual(uncaught.map((e) => e.message), [], 'no uncaught exception (in production this kills the server)');
});

test('#16 the same scenario in a real process (no test runner handlers): the server process survives', async () => {
  const child = spawn(process.execPath, [path.join(__dirname, 'crash-probe.js')], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const timer = setTimeout(() => child.kill(), 30000);
  const code = await new Promise((resolve) => child.on('exit', resolve));
  clearTimeout(timer);
  assert.equal(code, 0, `probe process died (exit ${code}): ${err.slice(-600)}`);
  assert.match(out, /ALIVE/);
});

// ---------------------------------------------------------------- #17
test('#17 guests never see names of private channels or hidden people (Buscador, @Claude prompt, summary prompt)', async () => {
  const leak = /fusion-secreta|Pedro/;
  await post(so, ch.acme, `El contrato lo revisamos en <#${ch.secret}> con <@${ids.pedro}>`);

  // Buscador (/buscar and its grounded answer prompt)
  mock.reset();
  const g = await sg.ok('ai:search', { q: 'contrato revisamos' });
  const hit = g.results.messages.find((x) => /contrato/.test(x.text));
  assert.ok(hit, 'the guest finds the message');
  assert.ok(!leak.test(hit.text), `snippet leaks: ${hit.text}`);
  assert.match(hit.text, /#canal privado/);
  assert.match(hit.text, /@usuario/);
  assert.ok(!leak.test(mock.allPromptText()), 'Buscador answer prompt leaks');

  // a member outside the secret channel: channel hidden, people visible (members see everyone)
  const mm = await sm.ok('ai:search', { q: 'contrato revisamos' });
  const mhit = mm.results.messages.find((x) => /contrato/.test(x.text));
  assert.ok(!/fusion-secreta/.test(mhit.text) && /Pedro Interno/.test(mhit.text));
  // the owner (member of that channel) sees the real name in a private result
  const oo = await so.ok('ai:search', { q: 'contrato revisamos' });
  assert.match(oo.results.messages.find((x) => /contrato/.test(x.text)).text, /#fusion-secreta-globex/);

  // @Claude asked by the guest: conversation context + tool results
  mock.reset();
  mock.push({ tools: [{ name: 'search_workspace', input: { query: 'contrato' } }] }, { text: 'Lo revisan en un canal privado.' });
  const q = await post(sg, ch.acme, '<@usr_claude> ¿dónde revisamos el contrato?');
  await botReply(q.id);
  assert.ok(!leak.test(mock.allPromptText()), 'Claude prompt (guest) leaks');

  // @Claude asked by the owner in the client channel: the answer is read by the guest too
  mock.reset();
  mock.push({ tools: [{ name: 'search_workspace', input: { query: 'contrato' } }] }, { text: 'Listo.' });
  const q2 = await post(so, ch.acme, '<@usr_claude> resume lo del contrato');
  await botReply(q2.id);
  assert.ok(!leak.test(mock.allPromptText()), 'Claude prompt (owner, shared with a guest) leaks');

  // "Resumir canal" asked by the guest
  mock.reset();
  mock.push({ text: 'Resumen [1].' });
  await sg.ok('ai:summarize', { kind: 'channel', channelId: ch.acme, range: '7d' });
  assert.ok(!leak.test(mock.allPromptText()), 'summary prompt leaks');
});

// ---------------------------------------------------------------- #18
test('#18 the answer is created once with the complete text: no fragments in message:new, notifications or the DB', async () => {
  mock.reset();
  const full = 'La propuesta para ACME quedó aprobada y la entrega es el viernes a mediodía.';
  mock.push({ text: full, delayMs: 40 });
  const dm = await sm.ok('dm:open', { userIds: [CLAUDE] });
  const dmId = dm.channel ? dm.channel.id : dm.id;
  const from = sm.events.length;
  await post(sm, dmId, 'Cuéntame de la propuesta');
  await sm.waitFor('ai:status', (p) => p.channelId === dmId && p.state === 'done', 8000);
  await sleep(200);
  const evs = sm.events.slice(from);
  const news = evs.filter((e) => e.ev === 'message:new' && e.payload && e.payload.userId === CLAUDE);
  assert.equal(news.length, 1, 'one message:new for the answer');
  assert.equal(news[0].payload.text, full, 'message:new carries the complete answer');
  assert.ok(!JSON.stringify(evs).includes('▍'), 'no caret anywhere');
  const partial = evs.filter((e) => e.ev !== 'ai:status' && JSON.stringify(e.payload || '').includes('La propuesta para ACME quedó') && !JSON.stringify(e.payload).includes('mediodía'));
  assert.deepEqual(partial.map((e) => e.ev), [], 'no fragment reached message/notification events');
  assert.ok(!evs.some((e) => e.ev === 'message:updated' && e.payload && e.payload.userId === CLAUDE), 'no in-place streaming updates');
  assert.ok(evs.some((e) => e.ev === 'ai:status' && e.payload.state === 'writing' && typeof e.payload.preview === 'string' && e.payload.preview.length > 0), 'live preview is transient');
  const rows = await db.all('SELECT text FROM messages WHERE channel_id = ? AND user_id = ?', [dmId, CLAUDE]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, full);
});

// ---------------------------------------------------------------- #19
test('#19 "No leídos" summarizes from the boundary captured when the channel was opened', async () => {
  await sm.ok('read', { channelId: ch.acme });
  await sleep(5);
  const openedFrom = Date.now(); // the client snapshot (last_read_at before opening)
  await sleep(5);
  await post(so, ch.acme, 'Nuevo: el cliente pidió adelantar la demo al martes');
  await sm.ok('read', { channelId: ch.acme }); // opening the channel marks it read immediately
  mock.reset();
  mock.push({ text: 'Piden adelantar la demo [1].' });
  const r = await sm.ok('ai:summarize', { kind: 'channel', channelId: ch.acme, range: 'unread', since: openedFrom });
  assert.equal(r.empty, false, 'unread messages from the open-time boundary are summarized');
  assert.equal(r.count, 1);
  assert.match(mock.allPromptText(), /adelantar la demo/);
  // fallback without `since`: stored last_read_at (already "now") -> nothing
  const none = await sm.ok('ai:summarize', { kind: 'channel', channelId: ch.acme, range: 'unread' });
  assert.equal(none.empty, true);
  // clamped: a future boundary is "now" (nothing), a very old one is at most 30 days back
  const future = await sm.ok('ai:summarize', { kind: 'channel', channelId: ch.acme, range: 'unread', since: Date.now() + 86400e3 });
  assert.equal(future.empty, true);
  mock.push({ text: 'Todo [1].' });
  const old = await sm.ok('ai:summarize', { kind: 'channel', channelId: ch.acme, range: 'unread', since: 0 });
  assert.equal(old.empty, false);
  // access checks are unchanged
  assert.equal((await sg.emitAck('ai:summarize', { kind: 'channel', channelId: ch.secret, range: 'unread', since: 0 })).code, 'forbidden');
});

// ---------------------------------------------------------------- #20
test('#20 AI error notices are shown only to the requester (ephemeral) outside the DM with Claude', async () => {
  // guard failure: guests blocked
  await so.ok('ai:admin:update', { allowGuests: false });
  const mFrom = sm.events.length;
  const eph = sg.waitFor('message:ephemeral', (p) => p.userId === CLAUDE && p.channelId === ch.acme);
  const q = await post(sg, ch.acme, '<@usr_claude> hola');
  const e = await eph;
  assert.equal(e.parentId, q.id);
  assert.match(e.text, /no está disponible para invitados/);
  assert.equal(e.blocks[0].type, 'ai_notice');
  assert.equal(e.blocks[0].code, 'ai_guests_disabled');
  await sleep(300);
  assert.equal((await claudeRows(q.id)).length, 0, 'nothing stored in the client channel');
  assert.ok(!sm.events.slice(mFrom).some((x) => (x.ev === 'message:new' || x.ev === 'message:ephemeral') && x.payload && x.payload.userId === CLAUDE),
    'other participants receive nothing');
  await so.ok('ai:admin:update', { allowGuests: true });

  // model error mid-answer
  mock.reset();
  mock.push({ error: Object.assign(new Error('boom'), { status: 500 }) });
  const gFrom = sg.events.length;
  const eph2 = sm.waitFor('message:ephemeral', (p) => p.userId === CLAUDE && p.channelId === ch.acme && /No se pudo|No pude/.test(p.text));
  const q2 = await post(sm, ch.acme, '<@usr_claude> ¿algo?');
  const e2 = await eph2;
  assert.equal(e2.parentId, q2.id);
  await statusDone(sm, q2.id);
  assert.equal((await claudeRows(q2.id)).length, 0);
  assert.ok(!sg.events.slice(gFrom).some((x) => (x.ev === 'message:new' || x.ev === 'message:ephemeral') && x.payload && x.payload.userId === CLAUDE),
    'the guest does not see a colleague\'s error');

  // in the requester's own DM with Claude the notice is a normal message (only they read it)
  mock.push({ error: Object.assign(new Error('boom'), { status: 500 }) });
  const dm = await sm.ok('dm:open', { userIds: [CLAUDE] });
  const dmId = dm.channel ? dm.channel.id : dm.id;
  const t0 = Date.now();
  await post(sm, dmId, 'hola');
  const end = Date.now() + 5000; let row;
  while (Date.now() < end && !row) { row = await db.get("SELECT * FROM messages WHERE channel_id = ? AND user_id = ? AND created_at >= ? AND blocks LIKE '%ai_notice%'", [dmId, CLAUDE, t0]); await sleep(40); }
  assert.ok(row, 'notice posted in the DM with Claude');
});
