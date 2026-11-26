// "Enviar sin notificar" (Telegram silent send): message:send {silent: true} posts normally, but nobody gets a
// notification (socket 'notify' → toast / desktop / sound, or Web Push). Mentions still count as unread and still
// reach Actividad.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');

let srv; const sockets = [];
let owner; let mario;
let so; let sm;
const ids = {}; const ch = {};
const pushed = [];

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const got = (s, ev, pred = () => true) => s.events.filter((e) => e.ev === ev && pred(e.payload)).map((e) => e.payload);

test.before(async () => {
  srv = await startServer({ label: 'silent' });
  srv.ctx.notifications._push.setSender(async (sub, body) => { pushed.push(JSON.parse(body)); });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  mario = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co' });
  for (const [k, c] of Object.entries({ owner, mario })) ids[k] = (await me(c)).id;
  sm = await sock(mario);
  ch.dm = (await so.ok('dm:open', { userIds: [ids.mario] })).id;
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('a normal DM notifies (control)', async () => {
  const { message } = await so.ok('message:send', { channelId: ch.dm, text: 'Hola' });
  await sm.waitFor('notify', (p) => p.messageId === message.id);
});

test('a silent DM is delivered but does not notify', async () => {
  const { message } = await so.ok('message:send', { channelId: ch.dm, text: 'Sin ruido', silent: true });
  const got1 = await sm.waitFor('message:new', (m) => m.id === message.id);
  assert.equal(got1.text, 'Sin ruido');
  await sleep(200);
  assert.equal(got(sm, 'notify', (p) => p.messageId === message.id).length, 0);
  assert.equal(pushed.filter((p) => p.messageId === message.id).length, 0);
  const v = await srv.ctx.views.chView(await srv.ctx.access.getUser(ids.mario), await srv.ctx.access.getChannel(ch.dm));
  assert.ok(v.unread >= 1, 'still unread');
});

test('a silent mention still counts as a mention and reaches Actividad, without notifying', async () => {
  const { message } = await so.ok('message:send', { channelId: ch.general, text: `<@${ids.mario}> revisa esto`, silent: true });
  const act = await sm.waitFor('activity:new', (p) => p.item && p.item.messageId === message.id);
  assert.equal(act.item.kind, 'mention');
  await sleep(200);
  assert.equal(got(sm, 'notify', (p) => p.messageId === message.id).length, 0);
  const v = await srv.ctx.views.chView(await srv.ctx.access.getUser(ids.mario), await srv.ctx.access.getChannel(ch.general));
  assert.ok(v.mentions >= 1);
});
