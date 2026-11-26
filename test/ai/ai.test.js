// Bizmerk IA (feature #13): @Claude, Buscador, summaries, translation, writing help, admin settings — with an
// injected mock Anthropic client (no key, no network) and strict privacy checks for guests and shared answers.
delete process.env.ANTHROPIC_API_KEY;
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');
const { createMock } = require('./mock-anthropic');
const llm = require('../../src/features/ai/llm');
const db = require('../../src/db');

const CLAUDE = 'usr_claude';
const BUSCADOR = 'usr_buscador';
const KEY = 'sk-ant-api03-test-0123456789abcdefghijWXYZ';

let srv; const sockets = [];
let owner; let member; let guest; let guest2;
let so; let sm; let sg; let sg2;
const ids = {}; const ch = {};
const mock = createMock();

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const post = async (s, channelId, text, extra = {}) => (await s.ok('message:send', { channelId, text, ...extra })).message;

// Wait until a bot reply in a thread (or top-level after `afterAt` in a DM) is finished (has a final block).
async function botReply({ botId = CLAUDE, parentId = null, channelId = null, afterAt = 0, ms = 8000, final = true }) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const row = parentId
      ? await db.get('SELECT * FROM messages WHERE parent_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 1', [parentId, botId])
      : await db.get('SELECT * FROM messages WHERE channel_id = ? AND user_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1', [channelId, botId, afterAt]);
    if (row && (!final || row.blocks)) return { ...row, blocks: row.blocks ? JSON.parse(row.blocks) : null };
    await sleep(40);
  }
  throw new Error('no bot reply');
}

test.before(async () => {
  srv = await startServer({ label: 'ai' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  ch.beta = (await so.ok('channel:create', { name: 'cliente-beta', isPrivate: true })).id;
  ch.interno = (await so.ok('channel:create', { name: 'interno', isPrivate: true })).id;
  member = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [ch.acme] });
  guest = await invitePerson(owner, { role: 'guest', channelIds: [ch.acme], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  guest2 = await invitePerson(owner, { role: 'guest', channelIds: [ch.beta], company: 'Beta', name: 'Bruno', email: 'bruno@beta.com' });
  ids.owner = (await me(owner)).id; ids.member = (await me(member)).id; ids.guest = (await me(guest)).id; ids.guest2 = (await me(guest2)).id;
  sm = await sock(member); sg = await sock(guest); sg2 = await sock(guest2);

  await post(so, ch.general, 'El presupuesto interno del trimestre es 5000 dólares');
  await post(so, ch.interno, 'Presupuesto secreto de la junta: 9999 dólares');
  await post(so, ch.acme, 'Presupuesto aprobado para ACME: 1200 dólares, entrega el viernes');
  await post(so, ch.beta, 'Presupuesto de Beta: 777 dólares');
});
test.after(async () => { llm.setClientFactory(null); sockets.forEach((s) => s.close()); await srv.stop(); });

test('Claude and Buscador bots exist for everyone (guests included) with avatars; AI starts unconfigured', () => {
  for (const s of [so, sg]) {
    const claude = s.bootstrap.users.find((u) => u.id === CLAUDE);
    const buscador = s.bootstrap.users.find((u) => u.id === BUSCADOR);
    assert.ok(claude && claude.isBot && claude.name === 'Claude');
    assert.ok(buscador && buscador.isBot && buscador.name === 'Buscador');
    assert.match(claude.avatarUrl, /claude\.svg$/);
    assert.equal(claude.email, '');
  }
  assert.equal(so.bootstrap.ai.configured, false);
  assert.equal(so.bootstrap.ai.bots.claude, CLAUDE);
});

test('without a key @Claude tells only the requester (ephemeral, in the thread) that AI is not configured', async () => {
  const eph = sm.waitFor('message:ephemeral', (p) => p.userId === CLAUDE && p.channelId === ch.acme);
  const m = await post(sm, ch.acme, '<@usr_claude> ¿cuál es el presupuesto?');
  const r = await eph;
  assert.equal(r.parentId, m.id);
  assert.match(r.text, /no está configurada/);
  assert.equal(r.blocks[0].type, 'ai_notice');
  assert.equal(r.blocks[0].code, 'ai_not_configured');
  assert.ok(!(await db.get('SELECT 1 AS x FROM messages WHERE parent_id = ? AND user_id = ?', [m.id, CLAUDE])), 'not posted for everyone');
  const e = await sm.emitAck('ai:translate', { messageId: m.id });
  assert.equal(e.code, 'ai_not_configured');
  assert.match(e.error, /pide a un admin que agregue la clave/);
});

test('admin settings: only admins, key stays server-side (last 4 only), encrypted at rest', async () => {
  assert.equal((await sm.emitAck('ai:admin:get')).code, 'forbidden');
  assert.equal((await sg.emitAck('ai:admin:update', { apiKey: KEY })).code, 'forbidden');
  assert.ok((await so.emitAck('ai:admin:update', { apiKey: 'corta' })).error, 'rejects malformed keys');
  const cfgEvent = sm.waitFor('ai:config', (p) => p.configured === true);
  const r = await so.ok('ai:admin:update', { apiKey: KEY, model: 'claude-sonnet-5', fastModel: 'claude-haiku-4-5-20251001' });
  assert.equal(r.key.last4, 'WXYZ');
  assert.equal(r.key.source, 'saved');
  assert.ok(!JSON.stringify(r).includes(KEY.slice(0, 20)), 'key never returned');
  const g = await so.ok('ai:admin:get');
  assert.ok(!JSON.stringify(g).includes(KEY.slice(0, 20)));
  assert.equal(g.settings.model, 'claude-sonnet-5');
  assert.equal(g.settings.fastModel, 'claude-haiku-4-5-20251001');
  const stored = (await db.get("SELECT value FROM ai_secrets WHERE key = 'anthropic'")).value;
  assert.ok(!stored.includes(KEY) && stored.startsWith('v1:'));
  assert.equal((await cfgEvent).configured, true);
  assert.ok((await so.emitAck('ai:admin:update', { model: 'gpt-4' })).error, 'rejects unknown models');
  const audit = (await db.all("SELECT meta FROM audit_log WHERE action = 'ai.settings'")).map((x) => x.meta).join(' ');
  assert.ok(!audit.includes(KEY.slice(0, 20)), 'audit log never stores the key');
});

test('@Claude uses tools with the requester scope, streams, answers in thread with cited permalinks', async () => {
  mock.reset();
  llm.setClientFactory(() => mock.client);
  mock.push(
    { tools: [{ name: 'search_workspace', input: { query: 'presupuesto' } }] },
    (params) => {
      const results = params.messages.at(-1).content[0].content;
      const n = /\[(\d+)\][^\n]*1200/.exec(results)[1];
      return { text: `El presupuesto aprobado para ACME es de **1200 dólares** [${n}]. <!channel> <@${ids.owner}>`, delayMs: 5 };
    },
  );
  const updates = [];
  sg.on('ai:status', (v) => { if (v.state === 'writing' && typeof v.preview === 'string') updates.push(v); });
  const status = sg.waitFor('ai:status', (p) => p.state === 'thinking');
  const m = await post(sm, ch.acme, '<@usr_claude> ¿cuál es el presupuesto?');
  assert.equal((await status).parentId, m.id);
  const r = await botReply({ parentId: m.id });
  assert.equal(r.parent_id, m.id, 'answers in the thread');
  assert.match(r.text, /\*1200 dólares\*/, 'markdown converted to mrkdwn');
  assert.match(r.text, new RegExp(`<https?://[^/|]+/c/${ch.acme}/p/[^|]+\\|\\[\\d\\]>`), 'citation is a permalink');
  assert.ok(!r.text.includes('<!channel>'), 'model output can never ping @channel');
  assert.ok(!r.text.includes(`<@${ids.owner}>`), 'no user pings from the model');
  assert.ok(!(await db.get("SELECT 1 AS x FROM message_mentions WHERE message_id = ? AND user_id = '!channel'", [r.id])));
  const block = r.blocks.find((b) => b.type === 'ai_answer');
  assert.equal(block.requesterId, ids.member);
  assert.equal(block.sources.length, 1);
  assert.equal(block.sources[0].channelId, ch.acme);
  // scoped to what the requester AND the conversation can see
  const tr = mock.toolResults().join('\n');
  assert.match(tr, /1200/);
  assert.ok(!/9999/.test(tr), 'private channel of others never reaches the model');
  assert.ok(!/777/.test(tr), 'another client channel never reaches the model');
  assert.ok(!/5000/.test(tr), 'internal public channel is not cited in a channel with guests');
  // prompt caching: stable system prompt block marked cacheable, tools deterministic
  const p = mock.calls[0].params;
  assert.equal(p.system[0].cache_control.type, 'ephemeral');
  assert.deepEqual(p.tools.map((t) => t.name), ['search_workspace', 'read_thread', 'read_channel_recent', 'get_user', 'summarize']);
  assert.equal(p.model, 'claude-sonnet-5');
  assert.ok(!/\d{4}-\d{2}-\d{2}/.test(p.system[0].text), 'no timestamps in the cached prefix');
  await sleep(100);
  assert.ok(updates.length >= 1, 'streamed previews reach the conversation');
  assert.ok(updates.every((u) => u.parentId === m.id && !u.preview.includes('▍')));
  assert.ok(!r.edited_at, 'streaming does not mark the answer as edited');
});

test('sources never include the question itself nor the AI bots\' own answers', async () => {
  mock.reset();
  mock.push({ tools: [{ name: 'search_workspace', input: { query: 'cronograma zafiro' } }] }, { text: 'No encontré un cronograma.' });
  const m = await post(sm, ch.acme, '<@usr_claude> ¿cuál es el cronograma zafiro?');
  const r = await botReply({ parentId: m.id });
  const tr = mock.toolResults().join('\n');
  assert.ok(!tr.includes(m.id) && !/cuál es el cronograma zafiro/.test(tr), 'the question is not its own source');
  // a later search does not surface Claude's previous answers either
  mock.push({ tools: [{ name: 'search_workspace', input: { query: 'cronograma' } }] }, { text: 'Nada.' });
  const m2 = await post(sm, ch.acme, '<@usr_claude> busca cronograma');
  await botReply({ parentId: m2.id });
  assert.ok(!mock.toolResults().slice(-1)[0].includes('No encontré un cronograma'), 'Claude answers are not sources');
  const s = await sm.ok('ai:search', { q: 'cronograma' });
  assert.ok(s.results.messages.every((x) => x.userId !== CLAUDE && x.userId !== BUSCADOR));
  assert.ok(s.results.messages.some((x) => x.id === m.id), 'people\'s questions stay searchable in Buscador');
  assert.ok(r.id);
});

test('a DM with Claude answers top-level and may use everything the requester can see', async () => {
  mock.reset();
  mock.push({ tools: [{ name: 'search_workspace', input: { query: 'presupuesto' } }] }, { text: 'Encontré varios presupuestos.' });
  const dm = (await so.ok('dm:open', { userIds: [CLAUDE] }));
  const dmId = dm.channel ? dm.channel.id : dm.id;
  const t0 = Date.now();
  await post(so, dmId, 'Busca los presupuestos');
  const r = await botReply({ channelId: dmId, afterAt: t0 });
  assert.equal(r.parent_id, null);
  assert.match(r.text, /varios presupuestos/);
  const tr = mock.toolResults().join('\n');
  assert.match(tr, /9999/, 'owner private channel is fine in a private DM with Claude');
  assert.match(tr, /5000/);
});

test('an admin asking @Claude in a client channel never exposes internal channels to that client', async () => {
  mock.reset();
  mock.push({ tools: [{ name: 'search_workspace', input: { query: 'presupuesto' } }, { name: 'read_channel_recent', input: { channel: 'interno' } }] }, { text: 'Listo.' });
  const m = await post(so, ch.acme, '<@usr_claude> resume los presupuestos');
  await botReply({ parentId: m.id });
  const tr = mock.toolResults();
  assert.match(tr[0], /1200/);
  assert.ok(!/9999|5000|777/.test(tr.join(' ')), 'only what every participant (incl. the guest) can see');
  assert.match(tr[1], /No encontré ese canal/);
});

test('a guest asking @Claude only reaches its own channels', async () => {
  mock.reset();
  mock.push(
    { tools: [{ name: 'search_workspace', input: { query: 'presupuesto' } }, { name: 'read_channel_recent', input: { channel: 'general' } }, { name: 'get_user', input: { user: 'Bruno' } }] },
    { text: 'Solo veo el presupuesto de ACME.' },
  );
  const m = await post(sg, ch.acme, '<@usr_claude> presupuestos?');
  await botReply({ parentId: m.id });
  const tr = mock.toolResults();
  assert.match(tr[0], /1200/);
  assert.ok(!/5000|9999|777/.test(tr.join('\n')), 'nothing from channels the guest cannot see');
  assert.match(tr[1], /No encontré ese canal/);
  assert.match(tr[2], /No encontré a esa persona/, 'guests cannot look up people outside their channels');
  assert.ok(!mock.allPromptText().includes('bruno@beta.com'));
});

test('Buscador DM works without a key (FTS) and never returns inaccessible results', async () => {
  llm.setClientFactory(null);
  await so.ok('ai:admin:update', { clearKey: true });
  const dm = await sm.ok('dm:open', { userIds: [BUSCADOR] });
  const dmId = dm.channel ? dm.channel.id : dm.id;
  const t0 = Date.now();
  await post(sm, dmId, '¿cuál es el presupuesto?');
  const r = await botReply({ botId: BUSCADOR, channelId: dmId, afterAt: t0 });
  const b = r.blocks[0];
  assert.equal(b.type, 'search_results');
  const chans = new Set(b.results.messages.map((x) => x.channelId));
  assert.ok(chans.has(ch.acme) && chans.has(ch.general));
  assert.ok(!chans.has(ch.interno) && !chans.has(ch.beta), 'member never sees private channels it is not in');
  assert.equal(b.answer, '');
  assert.match(r.text, /Encontré \d+ resultado/);

  const g = await sg.ok('ai:search', { q: 'presupuesto dólares' });
  assert.deepEqual([...new Set(g.results.messages.map((x) => x.channelId))], [ch.acme]);
  assert.ok(g.results.people.every((p) => [ids.owner, ids.member, ids.guest, CLAUDE, BUSCADOR].includes(p.id)));
  const g2 = await sg.ok('ai:search', { q: 'Bruno' });
  assert.equal(g2.results.people.length, 0, 'guests of other clients stay invisible');
  const g3 = await sg.ok('ai:search', { q: 'interno' });
  assert.equal(g3.results.channels.length, 0);
  const o = await so.ok('ai:search', { q: 'interno' });
  assert.ok(o.results.channels.some((c) => c.id === ch.interno));
});

test('Buscador with a key adds a grounded answer with citations', async () => {
  await so.ok('ai:admin:update', { apiKey: KEY });
  llm.setClientFactory(() => mock.client);
  mock.reset();
  mock.push({ text: 'El presupuesto de ACME es 1200 dólares [1].' });
  const r = await sm.ok('ai:search', { q: 'presupuesto ACME' });
  assert.match(r.answer, /1200 dólares <http:\/\/127\.0\.0\.1:\d+\/c\/[^|]+\|\[1\]>/, 'links use the origin of the requesting socket');
  assert.deepEqual(r.cited, [1]);
  assert.equal(mock.calls[0].params.model, 'claude-haiku-4-5-20251001', 'fast model for search answers');
  assert.ok(!mock.calls[0].params.tools, 'grounded answer: no tools, only retrieved results');
  assert.ok(!/9999|777/.test(mock.allPromptText()));
});

test('summaries: thread and channel (7 days / unread), streamed to the caller, with citations and authz', async () => {
  const root = await post(so, ch.acme, 'Plan de lanzamiento para ACME');
  await post(sm, ch.acme, 'Yo me encargo del diseño', { parentId: root.id });
  await post(sg, ch.acme, 'Perfecto, esperamos el viernes', { parentId: root.id });
  mock.reset();
  mock.push({ text: 'Se acordó el lanzamiento.\n• Mario hace el diseño [2]\n• Entrega el viernes [3][99]', delayMs: 30 });
  const chunks = [];
  sm.on('ai:chunk', (c) => chunks.push(c));
  const r = await sm.ok('ai:summarize', { kind: 'thread', messageId: root.id, requestId: 'req-1' });
  assert.equal(r.count, 3);
  assert.deepEqual(r.sources.map((s) => s.n), [2, 3]);
  assert.ok(!r.summary.includes('[99]'), 'unknown citations are dropped');
  assert.match(r.summary, /\|\[2\]>/);
  assert.ok(chunks.length >= 1 && chunks.every((c) => c.requestId === 'req-1'));

  mock.push({ text: 'Resumen de la semana [1].' });
  const c7 = await sm.ok('ai:summarize', { kind: 'channel', channelId: ch.acme, range: '7d' });
  assert.ok(c7.count >= 4);
  assert.equal(c7.range, '7d');

  await sm.ok('read', { channelId: ch.acme });
  const un = await sm.ok('ai:summarize', { kind: 'channel', channelId: ch.acme, range: 'unread' });
  assert.equal(un.empty, true);
  assert.match(un.message, /No tienes mensajes sin leer/);

  assert.equal((await sg.emitAck('ai:summarize', { kind: 'channel', channelId: ch.general, range: '7d' })).code, 'forbidden');
  const gm = (await db.get('SELECT id FROM messages WHERE channel_id = ? ORDER BY created_at, seq LIMIT 1', [ch.interno])).id;
  assert.equal((await sm.emitAck('ai:summarize', { kind: 'thread', messageId: gm })).code, 'forbidden');
});

test('translate: auto-detects es/en, keeps tokens, caches, respects access', async () => {
  const m = await post(so, ch.acme, 'Hola <@' + ids.guest + '>, la reunión es mañana a las 3');
  mock.reset();
  mock.push({ text: `Hi <@${ids.guest}>, the meeting is tomorrow at 3 <!everyone>` });
  const r = await sg.ok('ai:translate', { messageId: m.id });
  assert.equal(r.lang, 'en');
  assert.equal(r.from, 'es');
  assert.ok(r.text.includes(`<@${ids.guest}>`), 'mention kept');
  assert.ok(!r.text.includes('<!everyone>'), 'no new pings injected');
  const again = await sg.ok('ai:translate', { messageId: m.id });
  assert.equal(again.cached, true);
  assert.equal(mock.calls.length, 1);
  const internal = (await db.get('SELECT id FROM messages WHERE channel_id = ? AND system = 0 ORDER BY created_at, seq LIMIT 1', [ch.general])).id;
  assert.equal((await sg.emitAck('ai:translate', { messageId: internal })).code, 'forbidden');
  const en = await post(so, ch.general, 'Please send the report by Friday');
  mock.push({ text: 'Por favor envía el informe antes del viernes' });
  const r2 = await sm.ok('ai:translate', { messageId: en.id });
  assert.equal(r2.lang, 'es');
});

test('composer writing help: modes, validation and token safety', async () => {
  mock.reset();
  mock.push({ text: 'Estimado equipo, ¿podrían enviarme el informe? <!channel>' });
  const r = await sm.ok('ai:rewrite', { text: 'oigan mandenme el informe', mode: 'formal' });
  assert.equal(r.text, 'Estimado equipo, ¿podrían enviarme el informe?', 'injected @channel removed');
  mock.push({ text: 'Please send me the report' });
  const t = await sm.ok('ai:rewrite', { text: 'mándame el informe por favor', mode: 'translate' });
  assert.equal(t.lang, 'en');
  assert.match(mock.calls[1].params.messages[0].content, /inglés/);
  assert.equal((await sm.emitAck('ai:rewrite', { text: 'x', mode: 'hack' })).code, 'bad_mode');
  assert.equal((await sm.emitAck('ai:rewrite', { text: '   ', mode: 'fix' })).code, 'empty');
  assert.equal((await sm.emitAck('ai:rewrite', { text: 'a'.repeat(9000), mode: 'fix' })).code, 'too_long');
});

test('admin toggles: disabled features and guests switched off', async () => {
  await so.ok('ai:admin:update', { features: { translate: false } });
  const m = (await db.get('SELECT id FROM messages WHERE channel_id = ? AND system = 0 AND deleted = 0 ORDER BY created_at, seq LIMIT 1', [ch.acme])).id;
  assert.equal((await sm.emitAck('ai:translate', { messageId: m })).code, 'ai_disabled');
  await so.ok('ai:admin:update', { features: { translate: true }, allowGuests: false });
  assert.equal((await sg.emitAck('ai:rewrite', { text: 'hola', mode: 'fix' })).code, 'ai_guests_disabled');
  const eph = sg.waitFor('message:ephemeral', (p) => p.userId === CLAUDE && /no está disponible para invitados/.test(p.text));
  const q = await post(sg, ch.acme, '<@usr_claude> hola');
  const r = await eph;
  assert.equal(r.parentId, q.id);
  const cfg = await sg.ok('ai:config');
  assert.equal(cfg.available, false);
  await so.ok('ai:admin:update', { allowGuests: true });
});

test('errors: timeouts and bad keys become friendly Spanish messages', async () => {
  assert.equal(llm.mapError(Object.assign(new Error('aborted'), { name: 'AbortError' })).code, 'ai_timeout');
  assert.equal(llm.mapError(Object.assign(new Error('x'), { status: 429 })).code, 'ai_rate_limited');
  mock.reset();
  const e401 = new Error('invalid x-api-key'); e401.status = 401;
  mock.push({ error: e401 });
  assert.equal((await sm.emitAck('ai:rewrite', { text: 'hola', mode: 'fix' })).code, 'ai_bad_key');
  mock.push({ error: Object.assign(new Error('overloaded'), { status: 529 }) });
  assert.equal((await sm.emitAck('ai:rewrite', { text: 'hola', mode: 'fix' })).code, 'ai_overloaded');
  mock.push({ text: 'x', stop_reason: 'refusal' });
  assert.equal((await sm.emitAck('ai:rewrite', { text: 'hola', mode: 'fix' })).code, 'ai_refusal');
});

test('usage stats per day / person / feature and the daily limit', async () => {
  const u = await so.ok('ai:admin:usage', { days: 7 });
  assert.ok(u.totals.requests > 0);
  assert.ok(u.byDay.length >= 1);
  const mario = u.byUser.find((x) => x.userId === ids.member);
  assert.equal(mario.name, 'Mario');
  assert.ok(mario.input > 0 && mario.output > 0);
  assert.ok(u.byFeature.some((f) => f.feature === 'assistant'));
  assert.equal((await sm.emitAck('ai:admin:usage')).code, 'forbidden');
  await so.ok('ai:admin:update', { dailyLimit: 1 });
  assert.equal((await sm.emitAck('ai:rewrite', { text: 'hola', mode: 'fix' })).code, 'ai_daily_limit');
  await so.ok('ai:admin:update', { dailyLimit: 300 });
});

test('bot answers render only from bots: user-sent ai blocks are not trusted as Claude output', async () => {
  // A person can attach arbitrary blocks, but the author stays the person (clients render AI blocks only for bot authors).
  const m = await post(sm, ch.acme, 'fake', { blocks: [{ type: 'ai_answer', sources: [] }] });
  assert.equal(m.userId, ids.member);
  assert.notEqual(m.userId, CLAUDE);
});
