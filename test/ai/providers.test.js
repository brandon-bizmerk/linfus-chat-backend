// Bizmerk IA with any provider (OpenAI-compatible path through a local SSE mock registered as 'custom') and the
// knowledge base ("entrenar al bot"): extraction, upload, visibility rules for guests.
for (const k of ['ANTHROPIC_API_KEY', 'CUSTOM_AI_API_KEY', 'OPENAI_API_KEY']) delete process.env[k];
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { zipSync, strToU8 } = require('fflate');
const { startServer, connect, setupWorkspace, invitePerson, sleep } = require('../core/helpers');
const knowledge = require('../../src/features/ai/knowledge');
const providers = require('../../src/features/ai/providers');
const db = require('../../src/db');

const CLAUDE = 'usr_claude';
const KEY = 'sk-custom-test-key-ABCD1234';

// ---------- OpenAI-compatible mock (SSE) ----------
function createOpenAIMock() {
  const calls = [];
  const queue = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      calls.push({ url: req.url, auth: req.headers.authorization || '', body: parsed });
      const spec = queue.length ? queue.shift() : { text: 'Respuesta de prueba.' };
      if (spec.status) {
        res.writeHead(spec.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: spec.message || 'error' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      for (const piece of (spec.text || '').match(/.{1,10}/gs) || []) send({ choices: [{ index: 0, delta: { content: piece } }] });
      (spec.tools || []).forEach((t, i) => {
        const args = JSON.stringify(t.input || {});
        send({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: `call_${i}`, type: 'function', function: { name: t.name, arguments: '' } }] } }] });
        send({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, function: { arguments: args.slice(0, 5) } }] } }] });
        send({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, function: { arguments: args.slice(5) } }] } }] });
      });
      send({ choices: [{ index: 0, delta: {}, finish_reason: spec.tools ? 'tool_calls' : 'stop' }] });
      send({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 7 } });
      res.end('data: [DONE]\n\n');
    });
  });
  return {
    calls, push: (...r) => queue.push(...r), reset: () => { calls.length = 0; queue.length = 0; },
    start: () => new Promise((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}/v1`))),
    stop: () => new Promise((r) => server.close(() => r())),
  };
}

// ---------- tiny fixtures ----------
function docx(paragraphs) {
  const body = paragraphs.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join('');
  return Buffer.from(zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types/>'),
    'word/document.xml': strToU8(`<?xml version="1.0"?><w:document xmlns:w="x"><w:body>${body}</w:body></w:document>`),
  }));
}
function pdf(text) {
  const stream = `BT /F1 18 Tf 20 100 Td (${text}) Tj ET`;
  const objs = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 400 144]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    `<</Length ${stream.length}>>\nstream\n${stream}\nendstream`,
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

let srv; let mock; let base; const sockets = [];
let owner; let member; let guest; let so; let sm; let sg;
const ch = {};
const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const post = async (s, channelId, text) => (await s.ok('message:send', { channelId, text })).message;

async function botReply(parentId, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const row = await db.get('SELECT * FROM messages WHERE parent_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 1', [parentId, CLAUDE]);
    if (row && row.blocks) return row;
    await sleep(40);
  }
  throw new Error('no bot reply');
}

test.before(async () => {
  mock = createOpenAIMock();
  base = await mock.start();
  srv = await startServer({ label: 'ai-providers' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  ch.equipo = (await so.ok('channel:create', { name: 'equipo', isPrivate: true })).id;
  member = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [ch.acme, ch.equipo] });
  guest = await invitePerson(owner, { role: 'guest', channelIds: [ch.acme], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  sm = await sock(member); sg = await sock(guest);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); await mock.stop(); });

test('providers: refs, URLs and the OpenAI message adapter', () => {
  assert.deepEqual(providers.parseRef('claude-sonnet-5'), { provider: 'anthropic', model: 'claude-sonnet-5' });
  assert.deepEqual(providers.parseRef('ollama:llama3.1:8b'), { provider: 'ollama', model: 'llama3.1:8b' });
  assert.equal(providers.parseRef('gpt-4'), null, 'bare non-Claude ids need a provider');
  assert.equal(providers.normalizeRef('anthropic:claude-opus-5'), 'claude-opus-5');
  assert.equal(providers.cleanBaseUrl('http://localhost:11434/v1/'), 'http://localhost:11434/v1');
  assert.throws(() => providers.cleanBaseUrl('ftp://x'), /bad_url/);
  assert.throws(() => providers.cleanBaseUrl('http://u:p@x/v1'), /bad_url/);
  assert.throws(() => providers.cleanBaseUrl('http://example.com/v1'), /bad_url/, 'plain http only for local / LAN hosts');
  assert.throws(() => providers.cleanBaseUrl('http://169.254.169.254/latest'), /bad_url/, 'cloud metadata is blocked');
  assert.throws(() => providers.cleanBaseUrl('https://metadata.google.internal/v1'), /bad_url/);
  assert.equal(providers.cleanBaseUrl('http://192.168.1.20:11434/v1'), 'http://192.168.1.20:11434/v1');
  assert.equal(providers.cleanBaseUrl('https://llm.example.com/v1'), 'https://llm.example.com/v1');
  const m = providers.toOpenAIMessages([{ type: 'text', text: 'SYS' }], [
    { role: 'user', content: 'hola' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'get_user', input: { user: 'Ana' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Ana, diseño' }] },
  ]);
  assert.deepEqual(m.map((x) => x.role), ['system', 'user', 'assistant', 'tool']);
  assert.equal(m[2].tool_calls[0].function.arguments, '{"user":"Ana"}');
  assert.equal(m[3].tool_call_id, 't1');
});

test('admin: custom provider (URL + key), per-provider key never returned, test connection with {ref}', async () => {
  assert.equal((await sm.emitAck('ai:admin:update', { providerKey: { provider: 'custom', key: KEY } })).code, 'forbidden');
  assert.ok((await so.emitAck('ai:admin:update', { providers: { custom: { baseUrl: 'notaurl' } } })).error, 'rejects bad URLs');
  assert.ok((await so.emitAck('ai:admin:update', { providerKey: { provider: 'nope', key: KEY } })).error, 'rejects unknown providers');
  assert.ok((await so.emitAck('ai:admin:update', { model: 'nope:x' })).error, 'rejects unknown provider refs');
  const r = await so.ok('ai:admin:update', {
    providers: { custom: { baseUrl: base } }, providerKey: { provider: 'custom', key: KEY },
    model: 'custom:modelo-principal', fastModel: 'custom:modelo-rapido', featureModels: { translate: 'custom:modelo-traductor' },
    instructions: 'Firma siempre como "Equipo Bizmerk".',
  });
  const custom = r.providers.find((p) => p.id === 'custom');
  assert.equal(custom.baseUrl, base);
  assert.equal(custom.key.last4, '1234');
  assert.ok(!JSON.stringify(r).includes(KEY), 'key never returned');
  assert.equal(r.settings.model, 'custom:modelo-principal');
  assert.equal(r.settings.featureModels.translate, 'custom:modelo-traductor');
  assert.equal(r.configured, true);
  const audit = (await db.all("SELECT meta FROM audit_log WHERE action = 'ai.settings'")).map((x) => x.meta).join(' ');
  assert.ok(!audit.includes(KEY), 'audit log never stores the key');

  mock.reset();
  mock.push({ text: 'listo' });
  const t = await so.ok('ai:admin:test', { ref: 'custom:otro-modelo' });
  assert.equal(t.reply, 'listo');
  assert.equal(t.model, 'custom:otro-modelo');
  assert.equal(mock.calls[0].url, '/v1/chat/completions');
  assert.equal(mock.calls[0].auth, `Bearer ${KEY}`);
  assert.equal(mock.calls[0].body.model, 'otro-modelo');
  assert.equal(mock.calls[0].body.stream, true);
});

test('OpenAI path: per-feature model, streamed text, usage recorded with the ref', async () => {
  mock.reset();
  mock.push({ text: 'Hello, world' });
  const m = await post(so, ch.general, 'Hola, mundo');
  const out = await sm.ok('ai:translate', { messageId: m.id, target: 'en' });
  assert.match(out.text, /Hello, world/);
  assert.equal(mock.calls[0].body.model, 'modelo-traductor', 'feature override wins over the fast model');
  const u = await db.get("SELECT model, input_tokens, output_tokens FROM ai_usage WHERE feature = 'translate' ORDER BY id DESC LIMIT 1");
  assert.equal(u.model, 'custom:modelo-traductor');
  assert.equal(Number(u.input_tokens), 50);
  const stats = await so.ok('ai:admin:usage', {});
  assert.ok(stats.byModel.some((x) => x.model === 'custom:modelo-traductor'));
});

test('OpenAI path: @Claude tool loop (tool_calls -> role tool), workspace instructions in the system prompt', async () => {
  mock.reset();
  mock.push({ tools: [{ name: 'search_workspace', input: { query: 'presupuesto' } }] }, { text: 'El presupuesto es 1200.' });
  await post(so, ch.acme, 'Presupuesto aprobado: 1200 dólares');
  const q = await post(sm, ch.acme, '<@usr_claude> ¿cuál es el presupuesto?');
  const reply = await botReply(q.id);
  assert.match(reply.text, /1200/);
  assert.equal(mock.calls.length, 2);
  const first = mock.calls[0].body;
  assert.equal(first.model, 'modelo-principal');
  assert.match(first.messages[0].content, /Equipo Bizmerk/, 'admin instructions reach the system prompt');
  assert.deepEqual(first.tools.map((t) => t.function.name), ['search_workspace', 'read_thread', 'read_channel_recent', 'get_user', 'summarize']);
  assert.ok(!JSON.stringify(first.tools).includes('eager_input_streaming'), 'Anthropic-only fields are stripped');
  const second = mock.calls[1].body.messages;
  const asst = second.find((x) => x.role === 'assistant');
  assert.equal(asst.tool_calls[0].function.name, 'search_workspace');
  const tool = second.find((x) => x.role === 'tool');
  assert.equal(tool.tool_call_id, asst.tool_calls[0].id);
  assert.match(tool.content, /1200/);
});

test('OpenAI path errors: 401 -> ai_bad_key, 404 -> ai_model_not_found, unreachable -> ai_unreachable', async () => {
  mock.reset();
  mock.push({ status: 401, message: 'invalid api key' });
  assert.equal((await sm.emitAck('ai:rewrite', { text: 'hola', mode: 'fix' })).code, 'ai_bad_key');
  mock.push({ status: 404, message: 'model not found' });
  assert.equal((await sm.emitAck('ai:rewrite', { text: 'hola', mode: 'fix' })).code, 'ai_model_not_found');
  await so.ok('ai:admin:update', { providers: { custom: { baseUrl: 'http://127.0.0.1:1/v1' } } });
  const e = await sm.emitAck('ai:rewrite', { text: 'hola', mode: 'fix' });
  assert.equal(e.code, 'ai_unreachable');
  assert.match(e.error, /Ollama/);
  await so.ok('ai:admin:update', { providers: { custom: { baseUrl: base } } });
  // changing the server URL forgets the key saved for the previous server (it is never sent elsewhere)
  assert.ok(!(await db.get("SELECT 1 AS x FROM ai_secrets WHERE key = 'custom'")), 'key cleared on URL change');
  // a provider without a key (and not key-optional) is "not configured"
  await so.ok('ai:admin:update', { model: 'openai:gpt-5-mini' });
  assert.equal((await so.ok('ai:admin:get')).configured, false);
  await so.ok('ai:admin:update', { model: 'custom:modelo-principal' });
});

test('knowledge: extraction (txt, html, docx, pdf) and chunking', async () => {
  assert.equal(await knowledge.extract(Buffer.from('﻿hola\r\nmundo'), 'a.txt'), 'hola\nmundo');
  assert.match(await knowledge.extract(Buffer.from('<p>Uno &amp; dos</p><script>x()</script>'), 'a.html'), /Uno & dos/);
  const d = await knowledge.extract(docx(['Política de devoluciones &amp; cambios', 'Treinta días']), 'p.docx');
  assert.match(d, /Política de devoluciones & cambios\nTreinta días/);
  assert.match(await knowledge.extract(pdf('Manual ESMERALDA'), 'm.pdf'), /Manual ESMERALDA/);
  await assert.rejects(knowledge.extract(Buffer.from('x'), 'a.exe'), (e) => e.code === 'bad_file_type');
  // zip bomb: a tiny .docx whose document.xml expands past the limit is refused before decompressing
  const bomb = Buffer.from(zipSync({ 'word/document.xml': new Uint8Array(61 * 1024 * 1024).fill(97) }, { level: 9 }));
  assert.ok(bomb.length < 1024 * 1024);
  await assert.rejects(knowledge.extract(bomb, 'bomba.docx'), (e) => e.code === 'doc_too_long');
  const parts = knowledge.chunk(`${'Frase corta. '.repeat(300)}\n\nOtro párrafo.`);
  assert.ok(parts.length >= 3 && parts.every((p) => p.length <= 1250));
});

test('knowledge: admin-only upload (multipart docx or JSON text), list, update, delete', async () => {
  assert.equal((await member.post('/api/ai/knowledge', { title: 'x', text: 'y' })).status, 403);
  const fd = new FormData();
  fd.append('file', new Blob([docx(['Garantía de los equipos: dos años ONIX'])]), 'Garantía.docx');
  fd.append('visibility', 'all');
  const up = await owner.req('POST', '/api/ai/knowledge', fd);
  assert.equal(up.status, 200, up.text);
  assert.equal(up.body.doc.title, 'Garantía');
  assert.equal(up.body.doc.visibility, 'all');
  const tmp = await owner.post('/api/ai/knowledge', { title: 'Temporal', text: 'borrar' });
  assert.equal(tmp.status, 200, tmp.text);
  assert.equal(tmp.body.doc.visibility, 'team', 'team by default');
  const list = (await so.ok('ai:admin:get')).knowledge;
  assert.deepEqual(list.map((x) => x.title).sort(), ['Garantía', 'Temporal']);
  assert.equal((await sm.emitAck('ai:admin:knowledge:delete', { id: tmp.body.doc.id })).code, 'forbidden');
  const upd = await so.ok('ai:admin:knowledge:update', { id: tmp.body.doc.id, title: 'Temporal 2' });
  assert.equal(upd.doc.title, 'Temporal 2');
  await so.ok('ai:admin:knowledge:delete', { id: tmp.body.doc.id });
  assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM ai_knowledge_chunks WHERE doc_id = ?', [tmp.body.doc.id])).n), 0, 'chunks cascade');
});

test('knowledge: team docs never reach guests or conversations with guests; search_knowledge only when docs are visible', async () => {
  const team = await owner.post('/api/ai/knowledge', { title: 'Vacaciones', text: 'Política de vacaciones del equipo: quince días ZAFIRO.', visibility: 'team' });
  assert.equal(team.status, 200, team.text);
  const prompt = (c) => JSON.stringify(c.body.messages);

  // member in a team-only channel: both docs, and the knowledge tool
  mock.reset();
  mock.push({ text: 'Quince días.' });
  const q1 = await post(sm, ch.equipo, '<@usr_claude> ¿cuántos días de vacaciones y qué garantía?');
  await botReply(q1.id);
  assert.match(prompt(mock.calls[0]), /ZAFIRO/);
  assert.match(prompt(mock.calls[0]), /ONIX/);
  assert.ok(mock.calls[0].body.tools.some((t) => t.function.name === 'search_knowledge'));

  // member in a channel with a guest: the answer is read by the guest -> only 'all' docs, also through the tool
  mock.reset();
  mock.push({ tools: [{ name: 'search_knowledge', input: { query: 'vacaciones' } }] }, { text: 'No tengo ese dato.' });
  const q2 = await post(sm, ch.acme, '<@usr_claude> ¿cuántos días de vacaciones y qué garantía?');
  await botReply(q2.id);
  const all2 = mock.calls.map(prompt).join('\n');
  assert.ok(!/ZAFIRO/.test(all2), 'team doc stays out of a conversation with guests');
  assert.match(prompt(mock.calls[0]), /ONIX/);

  // the guest asking: only 'all' docs
  mock.reset();
  mock.push({ text: 'Dos años.' });
  const q4 = await post(sg, ch.acme, '<@usr_claude> vacaciones y garantía');
  await botReply(q4.id);
  assert.ok(!/ZAFIRO/.test(mock.calls.map(prompt).join('\n')));

  // with no visible docs at all, the tool is not offered
  const docs = (await so.ok('ai:admin:get')).knowledge.filter((x) => x.visibility === 'all');
  for (const d of docs) await so.ok('ai:admin:knowledge:update', { id: d.id, visibility: 'team' });
  mock.reset();
  mock.push({ text: 'Hola.' });
  const q5 = await post(sg, ch.acme, '<@usr_claude> hola');
  await botReply(q5.id);
  assert.ok(!mock.calls[0].body.tools.some((t) => t.function.name === 'search_knowledge'));
  assert.ok(!/ZAFIRO|ONIX/.test(prompt(mock.calls[0])));
  await sleep(300); // let the reply's other bus listeners (threads, integrations) finish before shutdown
});

test('admin AI actions follow the workspace "admins need 2FA" rule (socket and HTTP)', async () => {
  // (turned on directly: the owner of this test workspace has no 2FA of their own)
  await db.setSetting('security', { require2faAdmins: true });
  assert.equal((await so.emitAck('ai:admin:get')).code, '2fa_required');
  assert.equal((await so.emitAck('ai:admin:update', { instructions: 'x' })).code, '2fa_required');
  assert.equal((await owner.post('/api/ai/knowledge', { title: 'x', text: 'y' })).status, 403);
});
