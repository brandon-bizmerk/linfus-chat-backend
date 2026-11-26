// Slash commands (custom app commands with signed payloads + response_url, built-ins /remove /away /active /dnd) and
// Block Kit interactivity (validated block_actions, response_url replace/delete), including privacy checks.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');
const outbound = require('../../src/features/integrations/outbound');

let srv; const sockets = []; let W; let rx; let A; let secret;
test.before(async () => {
  outbound.setAllowPrivate(true);
  srv = await H.startServer({ label: 'int-cmd' });
  W = await H.workspace(srv, sockets);
  rx = await H.receiver();
  A = await H.createApp(W.owner, { name: 'Deployer' });
  secret = (await W.owner.get(`/api/integrations/apps/${A.app.id}`)).body.app.signingSecret;
});
test.after(async () => { outbound.setAllowPrivate(false); sockets.forEach((s) => s.close()); await rx.close(); await srv.stop(); });

const localPath = (url) => new URL(url).pathname;

test('command management: admins only, validation, reserved names, list for everyone', async () => {
  assert.equal((await W.member.post(`/api/integrations/apps/${A.app.id}/commands`, { command: '/deploy', url: `${rx.url}/cmd` })).status, 403);
  const reserved = await W.owner.post(`/api/integrations/apps/${A.app.id}/commands`, { command: '/invite', url: `${rx.url}/cmd` });
  assert.equal(reserved.status, 400);
  const badUrl = await W.owner.post(`/api/integrations/apps/${A.app.id}/commands`, { command: '/deploy', url: 'javascript:alert(1)' });
  assert.equal(badUrl.status, 400);
  const ok = await W.owner.post(`/api/integrations/apps/${A.app.id}/commands`, { command: 'Deploy', url: `${rx.url}/cmd`, description: 'Despliega a producción', usageHint: '[ambiente]' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.body.app.commands[0].command, '/deploy');
  assert.equal((await W.owner.post(`/api/integrations/apps/${A.app.id}/commands`, { command: '/deploy', url: `${rx.url}/x` })).status, 400, 'duplicate');
  const list = await W.sm.ok('commands:list');
  assert.equal(list.commands[0].command, '/deploy');
  assert.equal(list.commands[0].description, 'Despliega a producción');
  assert.equal(list.commands[0].url, undefined, 'the app URL is never exposed to people');
});

test('custom command: signed form payload, ephemeral and in_channel replies, response_url', async () => {
  rx.handler((hit) => {
    if (hit.url !== '/cmd') return null;
    if (hit.body.text === 'publico') return { response_type: 'in_channel', text: 'Desplegando a *producción* :rocket:' };
    if (hit.body.text === 'lento') return new Promise((r) => setTimeout(() => r(null), 3600));
    if (hit.body.text === 'roto') return { status: 500 };
    return { text: `Recibido: ${hit.body.text}` };
  });
  await W.sm.ok('command:run', { channelId: W.general.id, command: '/deploy', text: 'staging' });
  const hit = await rx.wait((x) => x.url === '/cmd' && x.body.text === 'staging');
  assert.ok(H.verifySignature(hit, secret));
  assert.equal(hit.body.command, '/deploy');
  assert.equal(hit.body.user_id, W.ids.member);
  assert.equal(hit.body.channel_id, W.general.id);
  assert.equal(hit.body.channel_name, 'general');
  assert.match(hit.body.response_url, /\/hooks\/respond\//);
  const eph = await W.sm.waitFor('message:ephemeral', (e) => e.text === 'Recibido: staging');
  assert.equal(eph.userId, A.app.botUserId);
  await H.sleep(100);
  assert.ok(!W.so.events.some((e) => e.ev === 'message:ephemeral' && e.payload.id === eph.id), 'ephemeral only for the caller');

  await W.sm.ok('command:run', { channelId: W.general.id, command: '/deploy', text: 'publico' });
  const pub = await W.so.waitFor('message:new', (m) => m.text.startsWith('Desplegando'));
  assert.equal(pub.userId, A.app.botUserId);
  assert.equal(pub.botProfile.appId, A.app.id);
  assert.ok(W.so.events.some((e) => e.ev === 'message:new' && e.payload.text === '/deploy publico' && e.payload.userId === W.ids.member), 'in_channel shows the invocation');

  // response_url: delayed ephemeral + in_channel, 5 uses max
  const url = localPath(hit.body.response_url);
  const later = await fetch(`${srv.base}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Listo después' }) });
  assert.equal(later.status, 200);
  await W.sm.waitFor('message:ephemeral', (e) => e.text === 'Listo después');
  await fetch(`${srv.base}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Para todos', response_type: 'in_channel' }) });
  await W.so.waitFor('message:new', (m) => m.text === 'Para todos');
  for (let i = 0; i < 3; i++) await fetch(`${srv.base}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: `uso ${i}` }) });
  const sixth = await fetch(`${srv.base}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'sexto' }) });
  assert.equal(sixth.status, 404);

  // failures become an ephemeral error in Spanish
  await W.sm.ok('command:run', { channelId: W.general.id, command: '/deploy', text: 'roto' });
  await W.sm.waitFor('message:ephemeral', (e) => /falló con el error "dispatch_failed"/.test(e.text));
  await W.sm.ok('command:run', { channelId: W.general.id, command: '/deploy', text: 'lento' });
  await W.sm.waitFor('message:ephemeral', (e) => /operation_timeout/.test(e.text), 6000);

  // unknown command / channel you are not in
  assert.match((await W.sm.emitAck('command:run', { channelId: W.general.id, command: '/noexiste', text: '' })).error, /no es un comando válido/);
  assert.ok((await W.sg.emitAck('command:run', { channelId: W.general.id, command: '/deploy', text: 'x' })).error, 'guest cannot run commands in channels they cannot see');
});

test('/remove, /away, /active, /dnd', async () => {
  const lucia = await H.invitePerson(W.owner, { name: 'Lucía Gómez', email: 'lucia@bizmerk.co' });
  const luciaId = (await H.me(lucia)).id;
  const proj = (await W.sm.ok('channel:create', { name: 'proyecto-x', isPrivate: true })).channel;
  await W.sm.ok('channel:add', { channelId: proj.id, userIds: [W.ids.owner, luciaId] });
  // public channel: a plain member who did not create it cannot remove people
  const r = await W.sm.emitAck('command:run', { channelId: W.general.id, command: '/remove', text: `<@${W.ids.owner}>` });
  assert.ok(r.error);
  // private channel: members can remove, by @name too
  const ok = await W.sm.ok('command:run', { channelId: proj.id, command: '/remove', text: '@Lucía Gómez' });
  assert.deepEqual(ok.removed, [luciaId]);
  const ch = require('../../src/core/access');
  assert.equal(await ch.isMember(luciaId, proj.id), false);
  assert.match((await W.sm.emitAck('command:run', { channelId: proj.id, command: '/remove', text: '@Dueña' })).error, /dueña/, 'the owner cannot be removed by a member');
  assert.ok((await W.sg.emitAck('command:run', { channelId: W.acme.id, command: '/remove', text: `<@${W.ids.owner}>` })).error, 'guests cannot remove');

  // /away /active /dnd share one source of truth with the profile menu (the notifications feature when loaded)
  const presence = require('../../src/features/integrations/presence');
  await W.sm.ok('command:run', { channelId: W.general.id, command: '/away', text: '' });
  assert.equal(await presence.isAway(W.ids.member), true);
  await W.so.waitFor('presence:batch', (list) => list.some((x) => x.userId === W.ids.member && x.online === false));
  await W.sm.waitFor('message:ephemeral', (e) => /ausente/.test(e.text));
  const fresh = await H.connect(srv.base, W.owner.cookie); sockets.push(fresh);
  assert.ok(!fresh.bootstrap.online.includes(W.ids.member), 'manually away people are not reported online');
  await W.sm.ok('command:run', { channelId: W.general.id, command: '/active', text: '' });
  assert.equal(await presence.isAway(W.ids.member), false);
  await W.so.waitFor('presence:batch', (list) => list.some((x) => x.userId === W.ids.member && x.online === true));

  const d = await W.sm.ok('command:run', { channelId: W.general.id, command: '/dnd', text: '2 horas' });
  assert.ok(d.dndUntil > Date.now() + 119 * 60e3 && d.dndUntil < Date.now() + 121 * 60e3);
  assert.equal(await presence.isDnd(W.ids.member), true);
  await W.sm.waitFor('message:ephemeral', (e) => /Pausaste las notificaciones/.test(e.text));
  const off = await W.sm.ok('command:run', { channelId: W.general.id, command: '/dnd', text: 'off' });
  assert.equal(off.dndUntil, null);
  assert.equal(await presence.isDnd(W.ids.member), false);
  await W.sm.ok('command:run', { channelId: W.general.id, command: '/dnd', text: 'mañana por la tarde' });
  await W.sm.waitFor('message:ephemeral', (e) => /Uso: `\/dnd/.test(e.text));
  assert.equal(await presence.isDnd(W.ids.member), false, 'bad durations only show help');
  const cmds = require('../../src/features/integrations/commands');
  assert.equal(cmds.parseDuration('30 minutos'), 30);
  assert.equal(cmds.parseDuration('1,5 h'), 90);
  assert.equal(cmds.parseDuration('mañana'), null);
});

test('Block Kit interactivity: validated clicks, signed payload, response_url updates', async () => {
  await W.owner.post(`/api/integrations/apps/${A.app.id}/channels`, { channelId: W.general.id });
  await H.patch(W.owner, `/api/integrations/apps/${A.app.id}`, { interactivityUrl: `${rx.url}/interact` });
  const posted = await H.api(srv.base, A.token, 'chat.postMessage', {
    channel: W.general.id, text: '¿Aprobar despliegue?',
    blocks: [
      { type: 'section', block_id: 'q', text: { type: 'mrkdwn', text: '¿Aprobar despliegue *v2*?' } },
      { type: 'actions', block_id: 'acts', elements: [
        { type: 'button', action_id: 'aprobar', text: { type: 'plain_text', text: 'Aprobar' }, style: 'primary', value: 'si' },
        { type: 'static_select', action_id: 'amb', placeholder: { type: 'plain_text', text: 'Ambiente' }, options: [{ text: { type: 'plain_text', text: 'Producción' }, value: 'prod' }] },
      ] },
    ],
  });
  assert.equal(posted.ok, true);
  rx.handler(async (hit) => {
    if (hit.url !== '/interact') return null;
    const p = JSON.parse(hit.body.payload);
    if (p.actions[0].action_id === 'aprobar') {
      await fetch(`${srv.base}${localPath(p.response_url)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ replace_original: true, text: `Aprobado por <@${p.user.id}>` }) });
    }
    return null;
  });
  assert.equal((await W.sm.ok('block:action', { messageId: posted.ts, blockId: 'acts', actionId: 'aprobar', value: 'si' })).ok, true);
  const hit = await rx.wait((x) => x.url === '/interact');
  assert.ok(H.verifySignature(hit, secret));
  const p = JSON.parse(hit.body.payload);
  assert.equal(p.type, 'block_actions');
  assert.equal(p.user.id, W.ids.member);
  assert.equal(p.actions[0].value, 'si');
  assert.equal(p.container.message_ts, posted.ts);
  const upd = await W.so.waitFor('message:updated', (m) => m.id === posted.ts && m.text.startsWith('Aprobado'));
  assert.equal(upd.blocks, null, 'replace_original without blocks clears them');

  // tampered value / unknown action / select option not offered
  assert.match((await W.sm.emitAck('block:action', { messageId: posted.ts, blockId: 'acts', actionId: 'aprobar', value: 'hack' })).error, /no está disponible|inválida/);
  const p2 = await H.api(srv.base, A.token, 'chat.postMessage', { channel: W.general.id, text: 'elige', blocks: [{ type: 'actions', block_id: 's', elements: [{ type: 'static_select', action_id: 'amb', options: [{ text: { type: 'plain_text', text: 'Prod' }, value: 'prod' }] }] }] });
  assert.match((await W.sm.emitAck('block:action', { messageId: p2.ts, blockId: 's', actionId: 'amb', selectedOption: { value: 'dev' } })).error, /opción/);
  assert.equal((await W.sm.ok('block:action', { messageId: p2.ts, blockId: 's', actionId: 'amb', selectedOption: { value: 'prod' } })).ok, true);
  const sel = await rx.wait((x) => x.url === '/interact' && JSON.parse(x.body.payload).actions[0].action_id === 'amb');
  assert.equal(JSON.parse(sel.body.payload).actions[0].selected_option.value, 'prod');

  // a guest cannot click on messages of channels they cannot see
  assert.ok((await W.sg.emitAck('block:action', { messageId: p2.ts, blockId: 's', actionId: 'amb', selectedOption: { value: 'prod' } })).error);

  // ephemeral with buttons -> click -> response_url delete_original
  rx.handler(async (hit) => {
    if (hit.url !== '/interact') return null;
    const pp = JSON.parse(hit.body.payload);
    await fetch(`${srv.base}${localPath(pp.response_url)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ delete_original: true }) });
    return null;
  });
  const e = await H.api(srv.base, A.token, 'chat.postEphemeral', { channel: W.general.id, user: W.ids.member, text: 'confirma', blocks: [{ type: 'actions', block_id: 'e', elements: [{ type: 'button', action_id: 'ok', text: { type: 'plain_text', text: 'OK' } }] }] });
  assert.equal((await W.so.emitAck('block:action', { ephemeralId: e.message_ts, blockId: 'e', actionId: 'ok' })).code, 'expired', 'someone else cannot click my ephemeral');
  await W.sm.ok('block:action', { ephemeralId: e.message_ts, blockId: 'e', actionId: 'ok' });
  await W.sm.waitFor('message:ephemeral:delete', (x) => x.id === e.message_ts);

  // app unreachable -> Spanish error
  await H.patch(W.owner, `/api/integrations/apps/${A.app.id}`, { interactivityUrl: 'http://127.0.0.1:9/nada' });
  assert.match((await W.sm.emitAck('block:action', { messageId: p2.ts, blockId: 's', actionId: 'amb', selectedOption: { value: 'prod' } })).error, /no respondió/);
});
