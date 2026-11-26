// MCP server at /mcp (Streamable HTTP, stateless): auth with a personal token, tool list, tools acting with the
// person's permissions, guest isolation — plus the Integraciones overview served to the UI.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');

let srv; const sockets = []; let W; let tok; let gtok;
test.before(async () => {
  srv = await H.startServer({ label: 'int-mcp' });
  W = await H.workspace(srv, sockets);
  tok = (await W.member.post('/api/integrations/tokens', { name: 'Claude' })).body.secret;
  const store = require('../../src/features/integrations/store');
  gtok = (await store.createToken({ kind: 'user', userId: W.ids.guest, scopes: require('../../src/features/integrations/scopes').USER_DEFAULT })).secret;
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

let rpcId = 0;
async function rpc(token, method, params = {}) {
  const r = await fetch(`${srv.base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* sse or empty */ }
  return { status: r.status, json, text };
}
const call = async (token, name, args) => {
  const r = await rpc(token, 'tools/call', { name, arguments: args });
  assert.equal(r.status, 200, r.text);
  return { text: r.json.result.content.map((c) => c.text).join('\n'), isError: !!r.json.result.isError };
};

test('auth is required and the handshake works', async () => {
  const no = await rpc(null, 'tools/list');
  assert.equal(no.status, 401);
  assert.equal((await rpc('xoxp-nope-nopenopenopenope', 'tools/list')).status, 401);
  const init = await rpc(tok, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.status, 200, init.text);
  assert.equal(init.json.result.serverInfo.name, 'bizmerk');
  const tools = await rpc(tok, 'tools/list');
  assert.deepEqual(tools.json.result.tools.map((t) => t.name).sort(), ['add_reaction', 'get_user', 'list_channels', 'post_message', 'read_channel', 'read_thread', 'search_messages']);
  assert.equal((await fetch(`${srv.base}/mcp`)).status, 405);
});

test('tools act with the member permissions', async () => {
  await W.so.ok('message:send', { channelId: W.secreto.id, text: 'código turquesa confidencial' });
  const sent = await W.so.ok('message:send', { channelId: W.general.id, text: 'Reunión turquesa a las 3' });
  await W.so.ok('message:send', { channelId: W.general.id, text: 'respuesta en hilo', parentId: sent.message.id });

  const ch = await call(tok, 'list_channels', {});
  assert.match(ch.text, /#general/);
  assert.doesNotMatch(ch.text, /secreto|cliente-acme/);
  const s = await call(tok, 'search_messages', { query: 'turquesa' });
  assert.match(s.text, /Reunión turquesa/);
  assert.doesNotMatch(s.text, /confidencial/);
  const rc = await call(tok, 'read_channel', { channel: '#general' });
  assert.match(rc.text, /Reunión turquesa/);
  assert.match(rc.text, /Hilo: 1 respuesta/);
  const denied = await call(tok, 'read_channel', { channel: '#secreto' });
  assert.equal(denied.isError, true);
  const th = await call(tok, 'read_thread', { message_id: sent.message.id });
  assert.match(th.text, /respuesta en hilo/);

  const posted = await call(tok, 'post_message', { channel: 'general', text: 'Hola desde *Claude*', thread_id: sent.message.id });
  assert.match(posted.text, /message_id: msg_/);
  const live = await W.so.waitFor('message:new', (m) => m.text === 'Hola desde *Claude*');
  assert.equal(live.userId, W.ids.member);
  assert.equal(live.parentId, sent.message.id);
  const re = await call(tok, 'add_reaction', { message_id: sent.message.id, emoji: 'tada' });
  assert.equal(re.isError, false);
  await W.so.waitFor('message:updated', (m) => m.id === sent.message.id && m.reactions['🎉']);
  const u = await call(tok, 'get_user', { user: 'Carla' });
  assert.match(u.text, /Invitado/);
  assert.match(u.text, /ACME/);
});

test('a guest token never authenticates (guests cannot hold MCP credentials)', async () => {
  await W.so.ok('message:send', { channelId: W.acme.id, text: 'propuesta turquesa para ACME' });
  assert.equal((await rpc(gtok, 'tools/list')).status, 401);
  assert.equal((await rpc(gtok, 'tools/call', { name: 'search_messages', arguments: { query: 'turquesa' } })).status, 401);
});

test('Integraciones overview for the UI', async () => {
  const o = await W.member.get('/api/integrations');
  assert.equal(o.status, 200);
  assert.match(o.body.mcpUrl, /\/mcp$/);
  assert.equal(o.body.tokens.length, 1);
  assert.equal(o.body.tokens[0].name, 'Claude');
  assert.equal(o.body.tokens[0].secret, undefined);
  assert.ok(o.body.scopes.length > 10);
  assert.ok(o.body.events.find((e) => e.id === 'app_mention'));
  const g = await W.guest.get('/api/integrations');
  assert.equal(g.body.canUse, false);
  assert.deepEqual(g.body.tokens, []);
});
