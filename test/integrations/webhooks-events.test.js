// Incoming webhooks (Slack payloads, errors, privacy) + Events API (url_verification, signatures, membership-scoped
// delivery, retries) + SSRF protection of outgoing requests.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const outbound = require('../../src/features/integrations/outbound');

let srv; const sockets = []; let W; let rx;
test.before(async () => {
  srv = await H.startServer({ label: 'int-hooks' });
  W = await H.workspace(srv, sockets);
  rx = await H.receiver((hit) => (hit.body && hit.body.type === 'url_verification' ? { challenge: hit.body.challenge } : null));
});
test.after(async () => { outbound.setAllowPrivate(false); sockets.forEach((s) => s.close()); await rx.close(); await srv.stop(); });

test('SSRF guard blocks private, loopback, link-local, metadata and mapped addresses', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.10', '172.20.0.1', '169.254.169.254', '100.100.1.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::a9fe:a9fe']) {
    assert.equal(outbound.isBlockedIp(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(outbound.isBlockedIp(ip), false, ip);
  assert.throws(() => outbound.checkUrl('ftp://example.com'), /https/);
  assert.throws(() => outbound.checkUrl('http://user:pw@example.com'), /usuario/);
  assert.throws(() => outbound.checkUrl('http://localhost:8080/x'), /no está permitida/);
  await assert.rejects(outbound.request(`${rx.url}/x`), (e) => e.code === 'blocked_host');
  await assert.rejects(outbound.request('http://localtest.me/'), (e) => e.code === 'blocked_host' || e.code === 'dns_failed', 'DNS names resolving to loopback are blocked too');
  // Events URL pointing at the local network is refused
  const { app } = await H.createApp(W.owner, { name: 'SSRF' });
  const r = await H.patch(W.owner, `/api/integrations/apps/${app.id}`, { eventsUrl: `${rx.url}/events` });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /no está permitida/);
});

test('incoming webhooks: Slack payloads, form payloads, errors, revoke, privacy', async () => {
  outbound.setAllowPrivate(false);
  assert.equal((await W.guest.post('/api/integrations/webhooks', { channelId: W.acme.id })).status, 403, 'guests cannot create webhooks');
  assert.equal((await W.member.post('/api/integrations/webhooks', { channelId: W.secreto.id })).status, 403, 'only members of the conversation');
  const c = await W.owner.post('/api/integrations/webhooks', { channelId: W.secreto.id, name: 'GitHub' });
  assert.equal(c.status, 200);
  const path = new URL(c.body.url).pathname;
  assert.match(path, /^\/hooks\/[A-Za-z0-9_-]{30,}$/);

  const ok = await H.hook(srv.base, path, {
    text: 'Nuevo PR &lt;#42&gt;', icon_emoji: ':octocat:',
    attachments: [{ color: 'danger', title: 'Falló el build', title_link: 'https://ci.example.com/1', text: 'Tests rotos', fields: [{ title: 'Rama', value: 'main', short: true }], footer: 'CI', ts: 1700000000 }],
  });
  assert.deepEqual(ok, { status: 200, text: 'ok' });
  const m = await W.so.waitFor('message:new', (x) => x.channelId === W.secreto.id && x.text.startsWith('Nuevo PR'));
  assert.equal(m.text, 'Nuevo PR <#42>');
  assert.equal(m.botProfile.name, 'GitHub');
  assert.equal(m.botProfile.iconEmoji, ':octocat:');
  assert.equal(m.blocks[0].type, 'attachment');
  assert.equal(m.blocks[0].color, '#E01E5A');
  assert.equal(m.blocks[0].ts, 1700000000000);
  await H.sleep(150);
  assert.ok(!W.sm.events.some((e) => e.ev === 'message:new' && e.payload.channelId === W.secreto.id), 'non-members never receive it');
  assert.ok(!W.sg.events.some((e) => e.ev === 'message:new' && e.payload.channelId === W.secreto.id), 'guests never receive it');

  assert.equal((await H.hook(srv.base, path, { text: 'desde n8n' }, { form: true })).text, 'ok');
  assert.equal((await H.hook(srv.base, path, { username: 'x' })).text, 'no_text');
  assert.equal((await H.hook(srv.base, path, null, { raw: '{no json' })).status, 400);
  assert.equal((await H.hook(srv.base, '/hooks/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', { text: 'x' })).text, 'no_service');

  const list = await W.owner.get(`/api/integrations/webhooks?channelId=${W.secreto.id}`);
  assert.equal(list.body.webhooks[0].uses, 2);
  assert.equal((await W.member.get('/api/integrations/webhooks')).body.webhooks.length, 0, 'member does not see webhooks of #secreto');
  assert.equal((await H.del(W.member, `/api/integrations/webhooks/${c.body.webhook.id}`)).status, 404);
  assert.equal((await W.owner.post(`/api/integrations/webhooks/${c.body.webhook.id}/test`, {})).status, 200);
  assert.equal((await H.del(W.owner, `/api/integrations/webhooks/${c.body.webhook.id}`)).status, 200);
  assert.deepEqual(await H.hook(srv.base, path, { text: 'x' }), { status: 404, text: 'no_service' });

  // archived channel
  const tmp = (await W.so.ok('channel:create', { name: 'temporal-hook' })).channel;
  const h2 = await W.owner.post('/api/integrations/webhooks', { channelId: tmp.id });
  await W.so.ok('channel:update', { channelId: tmp.id, archived: true });
  assert.deepEqual(await H.hook(srv.base, new URL(h2.body.url).pathname, { text: 'x' }), { status: 410, text: 'channel_is_archived' });
});

test('Events API: url_verification, signed callbacks only from channels the bot is in, retries', async () => {
  outbound.setAllowPrivate(true);
  const { app, token } = await H.createApp(W.owner, { name: 'Eventos' });
  const full = (await W.owner.get(`/api/integrations/apps/${app.id}`)).body.app;
  const bad = await H.patch(W.owner, `/api/integrations/apps/${app.id}`, { eventsUrl: `${rx.url}/sin-challenge?x=1` });
  rx.handler((hit) => (hit.body && hit.body.type === 'url_verification' && !hit.url.includes('sin-challenge') ? { challenge: hit.body.challenge } : (hit.body && hit.body.type === 'url_verification' ? 'nope' : null)));
  const bad2 = await H.patch(W.owner, `/api/integrations/apps/${app.id}`, { eventsUrl: `${rx.url}/sin-challenge` });
  assert.equal(bad2.status, 400);
  assert.match(bad2.body.error, /challenge/);
  void bad;
  const r = await H.patch(W.owner, `/api/integrations/apps/${app.id}`, {
    eventsUrl: `${rx.url}/events`, eventsEnabled: true,
    botEvents: ['message.channels', 'message.groups', 'app_mention', 'reaction_added', 'member_joined_channel', 'channel_created', 'bogus'],
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.verified, true);
  assert.deepEqual(r.body.app.botEvents.includes('bogus'), false);
  const vhit = rx.hits.find((x) => x.url === '/events' && x.body.type === 'url_verification');
  assert.ok(H.verifySignature(vhit, full.signingSecret), 'challenge request is signed');

  // bot joins #general -> member_joined_channel
  await W.owner.post(`/api/integrations/apps/${app.id}/channels`, { channelId: W.general.id });
  const joined = await rx.wait((x) => x.body.event && x.body.event.type === 'member_joined_channel');
  assert.equal(joined.body.event.user, app.botUserId);
  assert.ok(H.verifySignature(joined, full.signingSecret));
  assert.equal(joined.body.type, 'event_callback');
  assert.equal(joined.body.api_app_id, app.id);

  await W.sm.emitAck('message:send', { channelId: W.general.id, text: `hola <@${app.botUserId}> ¿estás?` });
  const msg = await rx.wait((x) => x.body.event && x.body.event.type === 'message' && x.body.event.text.startsWith('hola'));
  assert.equal(msg.body.event.channel, W.general.id);
  assert.equal(msg.body.event.channel_type, 'channel');
  assert.equal(msg.body.event.user, W.ids.member);
  const mention = await rx.wait((x) => x.body.event && x.body.event.type === 'app_mention');
  assert.equal(mention.body.event.ts, msg.body.event.ts);

  // private channel without the bot: nothing is delivered
  const before = rx.hits.length;
  await W.so.ok('message:send', { channelId: W.secreto.id, text: 'confidencial: no debe salir' });
  await W.so.ok('message:send', { channelId: W.acme.id, text: 'confidencial acme' });
  await H.sleep(2600);
  assert.ok(!rx.hits.slice(before).some((x) => JSON.stringify(x.body).includes('confidencial')), 'no events from conversations the bot is not in');

  // reaction_added + channel_created
  const own = await H.api(srv.base, token, 'chat.postMessage', { channel: W.general.id, text: 'reaccionen' });
  await W.sm.emitAck('reaction:toggle', { id: own.ts, emoji: '🎉' });
  const re = await rx.wait((x) => x.body.event && x.body.event.type === 'reaction_added');
  assert.equal(re.body.event.reaction, 'tada');
  assert.equal(re.body.event.item.ts, own.ts);
  await W.so.ok('channel:create', { name: 'nuevo-publico' });
  await W.so.ok('channel:create', { name: 'nuevo-privado', isPrivate: true });
  const cc = await rx.wait((x) => x.body.event && x.body.event.type === 'channel_created');
  assert.equal(cc.body.event.channel.name, 'nuevo-publico');
  await H.sleep(2500);
  assert.ok(!rx.hits.some((x) => x.body.event && x.body.event.type === 'channel_created' && x.body.event.channel.name === 'nuevo-privado'));

  // retries with X-Slack-Retry-Num
  let fails = 1;
  rx.handler((hit) => {
    if (hit.body.event && hit.body.event.text === 'reintento' && fails > 0) { fails--; return { status: 500 }; }
    return null;
  });
  await W.sm.emitAck('message:send', { channelId: W.general.id, text: 'reintento' });
  await rx.wait((x) => x.body.event && x.body.event.text === 'reintento' && !x.headers['x-slack-retry-num']);
  const db = require('../../src/db');
  const jobs = require('../../src/core/jobs');
  for (let i = 0; i < 20 && !rx.hits.some((x) => x.headers['x-slack-retry-num']); i++) {
    await db.run("UPDATE jobs SET run_at = 0 WHERE type = 'integrations.event' AND status = 'pending'");
    await jobs.tick();
    await H.sleep(100);
  }
  const retry = await rx.wait((x) => x.body.event && x.body.event.text === 'reintento' && x.headers['x-slack-retry-num'] === '1');
  assert.equal(retry.headers['x-slack-retry-reason'], 'http_error');
  const dl = await W.owner.get(`/api/integrations/apps/${app.id}/deliveries`);
  assert.ok(dl.body.deliveries.some((d) => d.status === 'ok' && d.attempts === 2));
  assert.equal((await W.member.get(`/api/integrations/apps/${app.id}/deliveries`)).status, 403);
});
