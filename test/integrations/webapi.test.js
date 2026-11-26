// Slack-compatible Web API: auth, scopes, posting as a bot (membership, identity overrides, Block Kit sanitising),
// conversations/users/reactions/pins/files, token revocation — and privacy for guests and non-members.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers');

let srv; const sockets = []; let W; let bot;
test.before(async () => {
  srv = await H.startServer({ label: 'int-webapi' });
  W = await H.workspace(srv, sockets);
  bot = await H.createApp(W.owner);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('only admins create apps; guests cannot create tokens; secrets are shown once and stored hashed', async () => {
  assert.match(bot.token, /^xoxb-/);
  assert.equal((await W.member.post('/api/integrations/apps', { name: 'X' })).status, 403);
  assert.equal((await W.guest.post('/api/integrations/tokens', { name: 'X' })).status, 403);
  const ov = await W.member.get('/api/integrations');
  assert.equal(ov.body.canManageApps, false);
  assert.ok(ov.body.apps.find((a) => a.id === bot.app.id));
  assert.equal(ov.body.apps[0].signingSecret, undefined, 'members never see app secrets');
  const g = await W.guest.get('/api/integrations');
  assert.deepEqual(g.body.apps, []);
  const db = require('../../src/db');
  const row = await db.get("SELECT token_hash FROM int_tokens WHERE kind = 'bot' LIMIT 1");
  assert.notEqual(row.token_hash, bot.token);
  assert.equal(row.token_hash.length, 64);
});

test('auth.test and token errors', async () => {
  const ok = await H.api(srv.base, bot.token, 'auth.test');
  assert.equal(ok.ok, true);
  assert.equal(ok.user_id, bot.app.botUserId);
  assert.equal(ok.bot_id, `B${bot.app.id}`);
  assert.equal((await H.api(srv.base, '', 'auth.test')).error, 'not_authed');
  assert.equal((await H.api(srv.base, 'xoxb-abcd-abcdefghijklmnopqrstuvwxyz', 'auth.test')).error, 'invalid_auth');
  const form = await H.api(srv.base, '', 'auth.test', { token: bot.token }, { form: true });
  assert.equal(form.ok, true, 'token in form body works');
  assert.equal((await H.api(srv.base, bot.token, 'nope.method'))._status, 404);
});

test('bots post only where they are members; identity overrides need chat:write.customize; blocks are sanitised', async () => {
  const notIn = await H.api(srv.base, bot.token, 'chat.postMessage', { channel: W.general.id, text: 'hola' });
  assert.equal(notIn.error, 'not_in_channel');
  const priv = await H.api(srv.base, bot.token, 'chat.postMessage', { channel: W.secreto.id, text: 'hola' });
  assert.equal(priv.error, 'channel_not_found', 'private channels are invisible to non-member bots');

  // a member adds the bot to #general
  assert.equal((await W.member.post(`/api/integrations/apps/${bot.app.id}/channels`, { channelId: W.general.id })).status, 200);
  const r = await H.api(srv.base, bot.token, 'chat.postMessage', {
    channel: W.general.id, text: 'Despliegue &lt;listo&gt; &amp; verificado', username: 'Otro nombre',
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: 'Deploy' } },
      { type: 'section', text: { type: 'mrkdwn', text: '*ok*' }, accessory: { type: 'button', text: { type: 'plain_text', text: 'Ver' }, url: 'javascript:alert(1)', action_id: 'ver' } },
      { type: 'image', image_url: 'https://example.com/a.png', alt_text: 'a' },
      { type: 'fancy_new_block' },
    ],
    attachments: [{ color: 'good', title: 'Build #12', title_link: 'https://ci.example.com/12', fields: [{ title: 'Rama', value: 'main', short: true }] }],
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.message.text, 'Despliegue <listo> & verificado');
  assert.equal(r.message.username, undefined, 'no customize scope -> no username override');
  assert.equal(r.message.blocks[1].accessory.url, undefined, 'javascript: URLs are dropped');
  assert.equal(r.message.blocks[3].type, 'fancy_new_block');
  assert.equal(r.message.attachments[0].color, '#2EB67D');
  const live = await W.sm.waitFor('message:new', (m) => m.id === r.ts);
  assert.equal(live.botProfile.appId, bot.app.id);
  assert.equal(live.userId, bot.app.botUserId);

  // grant chat:write.customize -> username/icon apply
  await H.patch(W.owner, `/api/integrations/apps/${bot.app.id}`, { scopes: [...bot.app.scopes, 'chat:write.customize'] });
  const r2 = await H.api(srv.base, bot.token, 'chat.postMessage', { channel: W.general.id, text: 'con nombre', username: 'Alertas CI', icon_emoji: ':rocket:' });
  assert.equal(r2.message.username, 'Alertas CI');
  const live2 = await W.sm.waitFor('message:new', (m) => m.id === r2.ts);
  assert.equal(live2.botProfile.name, 'Alertas CI');
  assert.equal(live2.botProfile.iconEmoji, ':rocket:');

  // thread reply + update + delete
  const reply = await H.api(srv.base, bot.token, 'chat.postMessage', { channel: W.general.id, text: 'en hilo', thread_ts: r.ts });
  assert.equal(reply.message.thread_ts, r.ts);
  const up = await H.api(srv.base, bot.token, 'chat.update', { channel: W.general.id, ts: r.ts, text: 'editado' });
  assert.equal(up.ok, true);
  assert.equal(up.text, 'editado');
  assert.equal(up.message.blocks.length, 4, 'blocks kept when not sent');
  const human = await W.so.ok('message:send', { channelId: W.general.id, text: 'mensaje humano' });
  assert.equal((await H.api(srv.base, bot.token, 'chat.update', { channel: W.general.id, ts: human.message.id, text: 'x' })).error, 'cant_update_message');
  assert.equal((await H.api(srv.base, bot.token, 'chat.delete', { channel: W.general.id, ts: human.message.id })).error, 'cant_delete_message');
  assert.equal((await H.api(srv.base, bot.token, 'chat.delete', { channel: W.general.id, ts: reply.ts })).ok, true);

  const hist = await H.api(srv.base, bot.token, 'conversations.history', { channel: W.general.id, limit: 50 });
  assert.equal(hist.ok, true);
  assert.equal(hist.messages[0].text, 'mensaje humano', 'newest first');
  assert.ok(hist.messages.find((m) => m.ts === r.ts && m.reply_count === undefined));
  const replies = await H.api(srv.base, bot.token, 'conversations.replies', { channel: W.general.id, ts: r.ts });
  assert.equal(replies.messages[0].ts, r.ts);
});

test('ephemeral messages reach only the target person', async () => {
  const r = await H.api(srv.base, bot.token, 'chat.postEphemeral', { channel: W.general.id, user: W.ids.member, text: 'solo para Mario' });
  assert.equal(r.ok, true);
  const e = await W.sm.waitFor('message:ephemeral', (x) => x.id === r.message_ts);
  assert.equal(e.text, 'solo para Mario');
  await H.sleep(150);
  assert.ok(!W.so.events.some((x) => x.ev === 'message:ephemeral' && x.payload.id === r.message_ts));
  assert.equal((await H.api(srv.base, bot.token, 'chat.postEphemeral', { channel: W.general.id, user: W.ids.guest, text: 'x' })).error, 'user_not_in_channel');
});

test('conversations & users respect scopes and privacy', async () => {
  const list = await H.api(srv.base, bot.token, 'conversations.list', { types: 'public_channel,private_channel,im,mpim' });
  assert.equal(list.ok, true);
  const names = list.channels.map((c) => c.name);
  assert.ok(names.includes('general') && names.includes('random'));
  assert.ok(!names.includes('secreto') && !names.includes('cliente-acme'), 'bot never lists private channels it is not in');
  assert.equal((await H.api(srv.base, bot.token, 'conversations.history', { channel: W.acme.id })).error, 'channel_not_found');

  const users = await H.api(srv.base, bot.token, 'users.list');
  assert.equal(users.ok, true);
  assert.ok(users.members.length >= 4);
  assert.ok(users.members.every((u) => !u.profile.email), 'no emails without users:read.email');
  assert.equal((await H.api(srv.base, bot.token, 'users.lookupByEmail', { email: 'mario@bizmerk.co' })).error, 'missing_scope');
  const guestInfo = await H.api(srv.base, bot.token, 'users.info', { user: W.ids.guest });
  assert.equal(guestInfo.user.is_restricted, true);

  // scopes are enforced
  await H.patch(W.owner, `/api/integrations/apps/${bot.app.id}`, { scopes: ['chat:write'] });
  const denied = await H.api(srv.base, bot.token, 'conversations.list');
  assert.equal(denied.error, 'missing_scope');
  assert.equal(denied.needed, 'channels:read');
  await H.patch(W.owner, `/api/integrations/apps/${bot.app.id}`, { scopes: [...bot.app.scopes, 'chat:write.customize', 'users:read.email', 'pins:write', 'channels:manage', 'channels:join'] });
  const byEmail = await H.api(srv.base, bot.token, 'users.lookupByEmail', { email: 'mario@bizmerk.co' });
  assert.equal(byEmail.user.id, W.ids.member);
  assert.equal(byEmail.user.profile.email, 'mario@bizmerk.co');

  // create + join + invite
  const created = await H.api(srv.base, bot.token, 'conversations.create', { name: 'alertas-ci' });
  assert.equal(created.ok, true, JSON.stringify(created));
  const inv = await H.api(srv.base, bot.token, 'conversations.invite', { channel: created.channel.id, users: W.ids.member });
  assert.equal(inv.ok, true);
  const members = await H.api(srv.base, bot.token, 'conversations.members', { channel: created.channel.id });
  assert.ok(members.members.includes(W.ids.member));
  const joined = await H.api(srv.base, bot.token, 'conversations.join', { channel: (W.so.bootstrap.channels.find((c) => c.name === 'random')).id });
  assert.equal(joined.ok, true);
  const dm = await H.api(srv.base, bot.token, 'conversations.open', { users: W.ids.member });
  assert.equal(dm.ok, true);
  assert.equal((await H.api(srv.base, bot.token, 'chat.postMessage', { channel: dm.channel.id, text: 'Hola Mario' })).ok, true);
});

test('reactions, pins, permalinks', async () => {
  const m = await H.api(srv.base, bot.token, 'chat.postMessage', { channel: W.general.id, text: 'reacciona' });
  assert.equal((await H.api(srv.base, bot.token, 'reactions.add', { channel: W.general.id, timestamp: m.ts, name: 'thumbsup' })).ok, true);
  assert.equal((await H.api(srv.base, bot.token, 'reactions.add', { channel: W.general.id, timestamp: m.ts, name: 'thumbsup' })).error, 'already_reacted');
  const got = await H.api(srv.base, bot.token, 'reactions.get', { channel: W.general.id, timestamp: m.ts });
  assert.equal(got.message.reactions.length, 1);
  assert.ok(['+1', 'thumbsup'].includes(got.message.reactions[0].name));
  const live = await W.sm.waitFor('message:updated', (x) => x.id === m.ts && Object.keys(x.reactions).length);
  assert.deepEqual(Object.keys(live.reactions), ['👍'], 'stored as the same unicode the web client uses');
  assert.equal((await H.api(srv.base, bot.token, 'reactions.remove', { channel: W.general.id, timestamp: m.ts, name: '+1' })).ok, true);
  assert.equal((await H.api(srv.base, bot.token, 'pins.add', { channel: W.general.id, timestamp: m.ts })).ok, true);
  const link = await H.api(srv.base, bot.token, 'chat.getPermalink', { channel: W.general.id, message_ts: m.ts });
  assert.match(link.permalink, new RegExp(`/c/${W.general.id}/p/${m.ts}$`));
});

test('files: files.upload (content + multipart) and the external upload flow', async () => {
  const snip = await H.api(srv.base, bot.token, 'files.upload', { channels: W.general.id, content: 'línea 1\nlínea 2', filename: 'notas.txt', initial_comment: 'Adjunto notas' });
  assert.equal(snip.ok, true, JSON.stringify(snip));
  assert.equal(snip.file.name, 'notas.txt');
  const fd = new FormData();
  fd.append('channels', W.general.id);
  fd.append('file', new Blob([Buffer.from('hola mundo')], { type: 'text/plain' }), 'hola.txt');
  const r = await fetch(`${srv.base}/api/slack/files.upload`, { method: 'POST', headers: { Authorization: `Bearer ${bot.token}` }, body: fd });
  const j = await r.json();
  assert.equal(j.ok, true, JSON.stringify(j));
  const dl = await W.member.get(`/files/${j.file.id}`);
  assert.equal(dl.text, 'hola mundo');

  const u = await H.api(srv.base, bot.token, 'files.getUploadURLExternal', { filename: 'reporte.csv', length: 12 });
  assert.equal(u.ok, true);
  const path = new URL(u.upload_url).pathname;
  const put = await fetch(`${srv.base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: 'a,b\n1,2\n3,4\n' });
  assert.equal(put.status, 200);
  const again = await fetch(`${srv.base}${path}`, { method: 'POST', body: 'x' });
  assert.equal(again.status, 404, 'upload URL is single use');
  const done = await H.api(srv.base, bot.token, 'files.completeUploadExternal', { files: [{ id: u.file_id, title: 'reporte.csv' }], channel_id: W.general.id, initial_comment: 'Reporte' });
  assert.equal(done.ok, true, JSON.stringify(done));
  const got = await W.member.get(`/files/${done.files[0].id}?dl=1`);
  assert.equal(got.text, 'a,b\n1,2\n3,4\n');
  // a guest never gets files from channels they are not in
  assert.equal((await W.guest.get(`/files/${done.files[0].id}`)).status, 404);
});

test('personal tokens act exactly as their owner; guest tokens never authenticate', async () => {
  const t = await W.member.post('/api/integrations/tokens', { name: 'Mi script' });
  assert.equal(t.status, 200);
  assert.match(t.body.secret, /^xoxp-/);
  const who = await H.api(srv.base, t.body.secret, 'auth.test');
  assert.equal(who.user_id, W.ids.member);
  const list = await H.api(srv.base, t.body.secret, 'conversations.list', { types: 'public_channel,private_channel' });
  assert.ok(!list.channels.some((c) => c.name === 'secreto'));
  assert.equal((await H.api(srv.base, t.body.secret, 'chat.postMessage', { channel: W.secreto.id, text: 'x' })).error, 'channel_not_found');
  const sent = await H.api(srv.base, t.body.secret, 'chat.postMessage', { channel: W.general.id, text: 'desde mi script' });
  assert.equal(sent.ok, true);
  assert.equal(sent.message.user, W.ids.member);
  assert.equal(sent.message.bot_id, undefined);

  // secret in #secreto, then search as the member / as a guest token must not find it
  await W.so.ok('message:send', { channelId: W.secreto.id, text: 'clave ultrasecreta zafiro' });
  await W.so.ok('message:send', { channelId: W.acme.id, text: 'propuesta zafiro para ACME' });
  const s = await H.api(srv.base, t.body.secret, 'search.messages', { query: 'zafiro' });
  assert.equal(s.messages.total, 0, 'member is not in #secreto nor #cliente-acme');

  // A guest token (e.g. created while the person was a member, before becoming a guest)
  const store = require('../../src/features/integrations/store');
  const gtok = (await store.createToken({ kind: 'user', userId: W.ids.guest, scopes: require('../../src/features/integrations/scopes').USER_DEFAULT })).secret;
  // guests (clients) never hold API credentials: the token does not authenticate at all (codex #13)
  for (const [m, p] of [['auth.test', {}], ['conversations.list', { types: 'private_channel' }], ['search.messages', { query: 'zafiro' }], ['users.list', {}]]) {
    assert.equal((await H.api(srv.base, gtok, m, p)).error, 'invalid_auth', m);
  }

  // revoke
  assert.equal((await H.del(W.member, `/api/integrations/tokens/${t.body.token.id}`)).status, 200);
  assert.equal((await H.api(srv.base, t.body.secret, 'auth.test')).error, 'invalid_auth');
  assert.equal((await H.del(W.guest, `/api/integrations/tokens/${t.body.token.id}`)).status, 404);
});

test('regenerating the bot token revokes the old one; deleting the app deactivates its bot', async () => {
  const other = await H.createApp(W.owner, { name: 'Temporal' });
  const regen = await W.owner.post(`/api/integrations/apps/${other.app.id}/token`, {});
  assert.equal(regen.status, 200);
  assert.equal((await H.api(srv.base, other.token, 'auth.test')).error, 'invalid_auth');
  assert.equal((await H.api(srv.base, regen.body.token, 'auth.test')).ok, true);
  assert.equal((await H.del(W.owner, `/api/integrations/apps/${other.app.id}`)).status, 200);
  assert.equal((await H.api(srv.base, regen.body.token, 'auth.test')).error, 'invalid_auth');
  const u = await require('../../src/core/access').getUser(other.app.botUserId);
  assert.equal(u.deactivated, 1);
});
