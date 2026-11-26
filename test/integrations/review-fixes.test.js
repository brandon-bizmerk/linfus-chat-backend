// Regression tests for the Codex review of integrations (docs/estado/hallazgos-codex-2026-10-24.md #6–#16).
// Each test failed before its fix. Clients (guests) must never be reached by credentials, events or data they should
// not have; credentials follow their owner's access.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const outbound = require('../../src/features/integrations/outbound');

let srv; const sockets = []; let W; let rx;
test.before(async () => {
  outbound.setAllowPrivate(true);
  srv = await H.startServer({ label: 'int-review' });
  W = await H.workspace(srv, sockets);
  rx = await H.receiver();
});
test.after(async () => { outbound.setAllowPrivate(false); sockets.forEach((s) => s.close()); await rx.close(); await srv.stop(); });

const hookPath = (url) => new URL(url).pathname;
const revokedAt = async (id) => (await srv.ctx.db.get('SELECT revoked_at FROM int_webhooks WHERE id = ?', [id])).revoked_at;

// Person invited as member into the given channels (+ a fresh socket), so each scenario starts clean.
async function newMember(name, channelIds) {
  const c = await H.invitePerson(W.owner, { name, email: `${name.toLowerCase()}@bizmerk.co`, channelIds });
  c.id = (await H.me(c)).id;
  return c;
}

// ---------------------------------------------------------------- #6
test('#6 a user webhook stops posting when its creator loses access (removed / demoted to guest / deactivated)', async () => {
  const { access } = srv.ctx;
  // (a) removed from the private client channel
  const ana = await newMember('Ana', [W.acme.id]);
  const a = await ana.post('/api/integrations/webhooks', { channelId: W.acme.id, name: 'Avisos' });
  assert.equal(a.status, 200, a.text);
  assert.equal((await H.hook(srv.base, hookPath(a.body.url), { text: 'antes' })).status, 200);
  await W.so.ok('channel:remove', { channelId: W.acme.id, userId: ana.id });
  const r1 = await H.hook(srv.base, hookPath(a.body.url), { text: 'Hola cliente, soy el Gerente', username: 'Dueña (Bizmerk)' });
  assert.equal(r1.status, 404); assert.equal(r1.text, 'no_service');
  assert.ok(await revokedAt(a.body.webhook.id), 'revoked_at set when the creator left');

  // (b) demoted to guest, keeping only the client channel
  const beto = await newMember('Beto', [W.acme.id]);
  const b = await beto.post('/api/integrations/webhooks', { channelId: W.general.id, name: 'CI' });
  assert.equal(b.status, 200, b.text);
  const dem = await W.owner.post(`/api/admin/members/${beto.id}`, { role: 'guest', keepChannelIds: [W.acme.id] });
  assert.equal(dem.status, 200, dem.text);
  assert.equal((await access.getUser(beto.id)).role, 'guest');
  const r2 = await H.hook(srv.base, hookPath(b.body.url), { text: 'post tras degradar' });
  assert.equal(r2.status, 404);
  assert.ok(await revokedAt(b.body.webhook.id));

  // (c) deactivated
  const caro = await newMember('Caro', []);
  const c = await caro.post('/api/integrations/webhooks', { channelId: W.general.id, name: 'Alertas' });
  assert.equal(c.status, 200, c.text);
  assert.equal((await W.owner.post(`/api/admin/members/${caro.id}`, { deactivated: true })).status, 200);
  const r3 = await H.hook(srv.base, hookPath(c.body.url), { text: 'post tras desactivar' });
  assert.equal(r3.status, 404);
  assert.ok(await revokedAt(c.body.webhook.id));

  // even without the proactive revoke (e.g. a missed event), deliver() checks the creator on every use
  const dani = await newMember('Dani', [W.acme.id]);
  const d = await dani.post('/api/integrations/webhooks', { channelId: W.acme.id, name: 'Directo' });
  await srv.ctx.db.run('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?', [W.acme.id, dani.id]);
  assert.equal((await H.hook(srv.base, hookPath(d.body.url), { text: 'sin evento' })).status, 404);
  assert.ok(!(await W.sg.waitFor('message:new', (m) => /Gerente|degradar|desactivar|sin evento/.test(m.text || ''), 300).catch(() => null)), 'the client never got them');
});

// ---------------------------------------------------------------- #13
const mcpList = (token) => fetch(`${srv.base}/mcp`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
}).then((r) => r.status);

test('#13 personal tokens are revoked when their owner becomes a guest or is deactivated', async () => {
  const { db } = srv.ctx;
  const tokenRevoked = async (secret) => (await db.get('SELECT revoked_at FROM int_tokens WHERE token_hash = ?', [srv.ctx.util.sha256(secret)])).revoked_at;
  const eva = await newMember('Eva', [W.acme.id]);
  const t1 = (await eva.post('/api/integrations/tokens', { name: 'script' })).body.secret;
  assert.equal((await H.api(srv.base, t1, 'auth.test')).ok, true);
  assert.equal(await mcpList(t1), 200);
  assert.equal((await W.owner.post(`/api/admin/members/${eva.id}`, { role: 'guest', keepChannelIds: [W.acme.id] })).status, 200);
  assert.equal((await H.api(srv.base, t1, 'auth.test')).error, 'invalid_auth');
  assert.equal(await mcpList(t1), 401);
  assert.ok(await tokenRevoked(t1), 'revoked_at set on demotion');

  const fer = await newMember('Fer', []);
  const t2 = (await fer.post('/api/integrations/tokens', { name: 'script' })).body.secret;
  assert.equal((await W.owner.post(`/api/admin/members/${fer.id}`, { deactivated: true })).status, 200);
  assert.ok(await tokenRevoked(t2), 'revoked_at set on deactivation');

  // a user token whose owner is a guest never authenticates, even if not marked revoked
  const gil = await newMember('Gil', [W.acme.id]);
  const t3 = (await gil.post('/api/integrations/tokens', { name: 'script' })).body.secret;
  await db.run("UPDATE users SET role = 'guest' WHERE id = ?", [gil.id]);
  assert.equal((await H.api(srv.base, t3, 'auth.test')).error, 'invalid_auth');
});

// ---------------------------------------------------------------- #7
test('#7 the Events API never delivers events without the matching read scope', async () => {
  rx.handler((hit) => (hit.body && hit.body.type === 'url_verification' ? { challenge: hit.body.challenge } : null));
  const { app } = await H.createApp(W.owner, { name: 'Solo Escribe' });
  const sub = await H.patch(W.owner, `/api/integrations/apps/${app.id}`, {
    eventsUrl: `${rx.url}/ev7`, eventsEnabled: true, botEvents: ['message.groups', 'reaction_added', 'member_joined_channel'],
  });
  assert.equal(sub.status, 200, sub.text);
  for (const s of ['groups:history', 'reactions:read', 'groups:read']) assert.ok(sub.body.app.scopes.includes(s), `subscribing adds ${s} (like Slack)`);
  // the admin then narrows the app to chat:write only -> no event may carry data any more
  const narrowed = await H.patch(W.owner, `/api/integrations/apps/${app.id}`, { scopes: ['chat:write'] });
  assert.equal(narrowed.status, 200, narrowed.text);
  assert.equal((await W.owner.post(`/api/integrations/apps/${app.id}/channels`, { channelId: W.secreto.id })).status, 200);
  const sent = await W.so.ok('message:send', { channelId: W.secreto.id, text: 'Contraseña del servidor: hunter2' });
  await W.so.ok('reaction:toggle', { messageId: (sent.message || sent).id, emoji: '👍' }).catch(() => {});
  await H.sleep(400);
  const hits = rx.hits.filter((x) => x.url === '/ev7' && x.body.type === 'event_callback');
  assert.deepEqual(hits.map((x) => x.body.event.type), [], 'no message, reaction or membership event without its scope');
  const ev = (await W.owner.get('/api/integrations')).body.events;
  assert.equal(ev.find((e) => e.id === 'message.groups').scope, 'groups:history', 'the catalog says which scope each event needs');
});

// ---------------------------------------------------------------- #10
test('#10 slash command Request URLs are only shown to admins', async () => {
  const { app } = await H.createApp(W.owner, { name: 'N8n Flujos' });
  const secretUrl = 'https://example.com/hooks/n8n-secret-path-abc123';
  assert.equal((await W.owner.post(`/api/integrations/apps/${app.id}/commands`, { command: '/flujo', url: secretUrl, description: 'Corre un flujo' })).status, 200);
  const asMember = await W.member.get('/api/integrations');
  assert.equal(asMember.status, 200);
  assert.ok(!asMember.text.includes('n8n-secret-path'), 'no command URL for members');
  const cmd = asMember.body.apps.find((a) => a.id === app.id).commands[0];
  assert.deepEqual(Object.keys(cmd).sort(), ['command', 'description', 'id', 'usageHint']);
  const asAdmin = await W.owner.get('/api/integrations');
  assert.equal(asAdmin.body.apps.find((a) => a.id === app.id).commands[0].url, secretUrl, 'admins still see it');
});

// ---------------------------------------------------------------- #8
test('#8 clients see app messages flagged as an app, even when they cannot see the bot', async () => {
  const { app } = await H.createApp(W.owner, { name: 'Equipo Bizmerk Bot' });
  const wh = await W.owner.post('/api/integrations/webhooks', { channelId: W.acme.id, name: 'Avisos', appId: app.id });
  assert.equal(wh.status, 200, wh.text);
  assert.equal(await srv.ctx.access.canSeeUser(await srv.ctx.access.getUser(W.ids.guest), app.botUserId), false, 'the bot is outside the client\'s channels');
  assert.equal((await H.hook(srv.base, hookPath(wh.body.url), { text: 'Factura lista', username: 'Equipo Bizmerk' })).status, 200);
  const m = await W.sg.waitFor('message:new', (x) => x.text === 'Factura lista');
  assert.equal(m.botProfile && m.botProfile.isBot, true, 'APP flag travels with the message');
  assert.equal(m.botProfile.name, 'Equipo Bizmerk');
  // without an override the app name is used, never "Alguien"
  assert.equal((await H.hook(srv.base, hookPath(wh.body.url), { text: 'Sin nombre' })).status, 200);
  const m2 = await W.sg.waitFor('message:new', (x) => x.text === 'Sin nombre');
  assert.equal(m2.botProfile.isBot, true);
  assert.equal(m2.botProfile.name, 'Avisos', 'webhook name (or app name) as the author');
  // history loaded later carries it too
  const hist = await W.sg.ok('history', { channelId: W.acme.id });
  const fromApp = hist.messages.filter((x) => x.userId === app.botUserId);
  assert.equal(fromApp.length, 2);
  assert.ok(fromApp.every((x) => x.botProfile && x.botProfile.isBot));
});

// ---------------------------------------------------------------- #11
test('#11 the Web API accepts channel names and user ids like Slack (never reaching hidden channels)', async () => {
  const { app, token } = await H.createApp(W.owner, { name: 'Grafana', scopes: ['chat:write', 'chat:write.public', 'im:write', 'channels:read'] });
  for (const ref of ['#general', 'general', 'GENERAL']) {
    const r = await H.api(srv.base, token, 'chat.postMessage', { channel: ref, text: `alerta via ${ref}` });
    assert.equal(r.ok, true, `${ref}: ${r.error}`);
    assert.equal(r.channel, W.general.id);
  }
  const dm = await H.api(srv.base, token, 'chat.postMessage', { channel: W.ids.member, text: 'hola Mario, soy Grafana' });
  assert.equal(dm.ok, true, dm.error);
  const dmCh = await srv.ctx.access.getChannel(dm.channel);
  assert.equal(dmCh.type, 'dm');
  assert.ok((await srv.ctx.access.isMember(W.ids.member, dmCh)) && (await srv.ctx.access.isMember(app.botUserId, dmCh)));
  // private channels the bot is not in, by name, stay invisible
  assert.equal((await H.api(srv.base, token, 'chat.postMessage', { channel: '#secreto', text: 'x' })).error, 'channel_not_found');
  assert.equal((await H.api(srv.base, token, 'chat.postMessage', { channel: 'cliente-acme', text: 'x' })).error, 'channel_not_found');
  // a user id needs im:write
  const { token: noIm } = await H.createApp(W.owner, { name: 'Sin DM', scopes: ['chat:write', 'chat:write.public'] });
  assert.equal((await H.api(srv.base, noIm, 'chat.postMessage', { channel: W.ids.member, text: 'x' })).error, 'missing_scope');
  // personal token: names resolve among what the person sees
  const t = (await W.member.post('/api/integrations/tokens', { name: 'curl' })).body.secret;
  assert.equal((await H.api(srv.base, t, 'chat.postMessage', { channel: '#general', text: 'desde curl' })).ok, true);
  assert.equal((await H.api(srv.base, t, 'chat.postMessage', { channel: '#secreto', text: 'x' })).error, 'channel_not_found');
});

// ---------------------------------------------------------------- #12
test('#12 url_private downloads with a Bearer token (files:read), only for files the token can see', async () => {
  const { app, token } = await H.createApp(W.owner, { name: 'Procesador', scopes: ['chat:write', 'files:read', 'files:write'] });
  assert.equal((await W.owner.post(`/api/integrations/apps/${app.id}/channels`, { channelId: W.general.id })).status, 200);
  const up = await H.api(srv.base, token, 'files.upload', { channels: W.general.id, content: 'contenido del bot', filename: 'datos.txt' });
  assert.equal(up.ok, true, JSON.stringify(up));
  // url_private uses the public/LAN base URL; the test server only listens on 127.0.0.1, so keep path + query only
  const local = (url) => { const u = new URL(url, srv.base); return `${srv.base}${u.pathname}${u.search}`; };
  const get = (url, tok) => fetch(local(url), { headers: tok ? { Authorization: `Bearer ${tok}` } : {} });
  const r1 = await get(up.file.url_private, token);
  assert.equal(r1.status, 200); assert.equal(await r1.text(), 'contenido del bot');
  assert.equal((await get(up.file.url_private_download, token)).status, 200);
  const xoxp = (await W.member.post('/api/integrations/tokens', { name: 'dl' })).body.secret;
  assert.equal((await get(up.file.url_private, xoxp)).status, 200);
  assert.equal((await get(up.file.url_private)).status, 401, 'no token, no cookie');
  // a file in #secreto: the member's token must not reach it
  const own = (await W.owner.post('/api/integrations/tokens', { name: 'own' })).body.secret;
  const sec = await H.api(srv.base, own, 'files.upload', { channels: W.secreto.id, content: 'clave secreta', filename: 's.txt' });
  assert.equal(sec.ok, true, JSON.stringify(sec));
  assert.equal((await get(sec.file.url_private, xoxp)).status, 404);
  assert.equal((await get(sec.file.url_private, token)).status, 404, 'the bot is not in #secreto');
  // without files:read the token is refused
  const { token: noRead } = await H.createApp(W.owner, { name: 'Sin lectura', scopes: ['chat:write'] });
  assert.equal((await get(up.file.url_private, noRead)).status, 401);
  // bearer only works on file downloads, not on the session API
  assert.ok(!(await (await get(`${srv.base}/api/state`, xoxp)).json()).me);
});

// ---------------------------------------------------------------- #14
test('#14 messages made only of attachments/blocks are searchable, notified and readable over MCP', async () => {
  const wh = await W.owner.post('/api/integrations/webhooks', { channelId: W.general.id, name: 'Grafana' });
  const att = { attachments: [{ color: 'danger', title: 'Alerta CPU servidorzeta', text: 'CPU 98% en servidorzeta' }] };
  assert.equal((await H.hook(srv.base, hookPath(wh.body.url), att)).status, 200);
  const xoxp = (await W.member.post('/api/integrations/tokens', { name: 'mcp' })).body.secret;
  const s = await H.api(srv.base, xoxp, 'search.messages', { query: 'servidorzeta' });
  assert.equal(s.messages.total, 1, 'attachment text is indexed');
  const r = await fetch(`${srv.base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${xoxp}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'read_channel', arguments: { channel: '#general' } } }),
  });
  const out = (await r.json()).result.content.map((c) => c.text).join('\n');
  assert.match(out, /Alerta CPU servidorzeta/);
  assert.doesNotMatch(out, /\[mensaje con bloques\]/);
  // a DM from an app made only of an attachment: the notification has the attachment text
  const { token } = await H.createApp(W.owner, { name: 'Monitor', scopes: ['chat:write', 'im:write'] });
  const dm = await H.api(srv.base, token, 'chat.postMessage', { channel: W.ids.member, ...att, text: '' });
  assert.equal(dm.ok, true, dm.error);
  const n = await W.sm.waitFor('notify', (p) => p.channelId === dm.channel || p.messageId === dm.ts);
  assert.match(n.body, /servidorzeta/);
  // editing the blocks re-indexes them; deleting removes them from search
  const up = await H.api(srv.base, token, 'chat.update', { channel: dm.channel, ts: dm.ts, attachments: [{ title: 'Resuelto otrohostxyz' }] });
  assert.equal(up.ok, true, up.error);
  assert.equal((await H.api(srv.base, xoxp, 'search.messages', { query: 'otrohostxyz' })).messages.total, 1);
});

// ---------------------------------------------------------------- #16
test('#16 link_names turns @name, @here and #channel into real mentions (API and webhooks)', async () => {
  const { app, token } = await H.createApp(W.owner, { name: 'Jenkins', scopes: ['chat:write'] });
  assert.equal((await W.owner.post(`/api/integrations/apps/${app.id}/channels`, { channelId: W.general.id })).status, 200);
  const r = await H.api(srv.base, token, 'chat.postMessage', { channel: W.general.id, text: 'hola @Mario, revisa #general @here', link_names: true });
  assert.equal(r.ok, true, r.error);
  const row = await srv.ctx.db.get('SELECT text FROM messages WHERE id = ?', [r.ts]);
  assert.equal(row.text, `hola <@${W.ids.member}>, revisa <#${W.general.id}> <!here>`);
  const n = await W.sm.waitFor('notify', (p) => p.messageId === r.ts);
  assert.ok(n, 'Mario is notified of the mention');
  const plain = await H.api(srv.base, token, 'chat.postMessage', { channel: W.general.id, text: 'sin enlaces @Mario' });
  assert.equal((await srv.ctx.db.get('SELECT text FROM messages WHERE id = ?', [plain.ts])).text, 'sin enlaces @Mario', 'unchanged without link_names');
  // private channels the sender cannot see are not linked
  const priv = await H.api(srv.base, token, 'chat.postMessage', { channel: W.general.id, text: 'ver #secreto', link_names: 1 });
  assert.equal((await srv.ctx.db.get('SELECT text FROM messages WHERE id = ?', [priv.ts])).text, 'ver #secreto');
  // incoming webhook with link_names
  const wh = await W.owner.post('/api/integrations/webhooks', { channelId: W.general.id, name: 'Jira' });
  assert.equal((await H.hook(srv.base, hookPath(wh.body.url), { text: 'asignado a @mario', link_names: 1 })).status, 200);
  const last = await srv.ctx.db.get("SELECT text FROM messages WHERE channel_id = ? AND text LIKE 'asignado a%' ORDER BY created_at DESC, seq DESC LIMIT 1", [W.general.id]);
  assert.equal(last.text, `asignado a <@${W.ids.member}>`);
});
