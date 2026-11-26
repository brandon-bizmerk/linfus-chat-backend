// Feature #05 notifications: delivery rules, Actividad, DND, presence, status, reminders, scheduled messages,
// Web Push — with guest privacy checks everywhere.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');

let srv; const sockets = [];
let owner; let mario; let olga; let carla; let bruno;
let so; let sm; let sx; let sg; let sg2;
const ids = {}; const ch = {};
const pushed = [];

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };
const clear = (...ss) => ss.forEach((s) => { s.events.length = 0; });
const got = (s, ev, pred = () => true) => s.events.filter((e) => e.ev === ev && pred(e.payload)).map((e) => e.payload);
const db = () => srv.ctx.db;

// Run a pending job now (the scheduler also ticks every 2 s; wait until it is gone).
async function runJob(dedupeKey) {
  await db().run('UPDATE jobs SET run_at = 0 WHERE dedupe_key = ?', [dedupeKey]);
  for (let i = 0; i < 40; i++) {
    await srv.ctx.jobs.tick();
    if (!(await db().get("SELECT 1 AS x FROM jobs WHERE dedupe_key = ? AND status = 'pending' AND run_at = 0", [dedupeKey]))) return;
    await sleep(50);
  }
  throw new Error(`job ${dedupeKey} did not run`);
}

test.before(async () => {
  srv = await startServer({ label: 'notifications' });
  srv.ctx.notifications._push.setSender(async (sub, body) => { pushed.push({ endpoint: sub.endpoint, payload: JSON.parse(body) }); });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  ch.beta = (await so.ok('channel:create', { name: 'cliente-beta', isPrivate: true })).id;
  mario = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [ch.acme] });
  olga = await invitePerson(owner, { name: 'Olga', email: 'olga@b.co' });
  carla = await invitePerson(owner, { role: 'guest', channelIds: [ch.acme], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  bruno = await invitePerson(owner, { role: 'guest', channelIds: [ch.beta], company: 'Beta', name: 'Bruno', email: 'bruno@beta.com' });
  for (const [k, c] of Object.entries({ owner, mario, olga, carla, bruno })) ids[k] = (await me(c)).id;
  sm = await sock(mario); sx = await sock(olga); sg = await sock(carla); sg2 = await sock(bruno);
  await sleep(2300); // presence batches settle
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('bootstrap carries notification state', () => {
  const n = sm.bootstrap.notifications;
  assert.ok(n, 'payload.notifications');
  assert.equal(n.prefs.level, 'mentions');
  assert.equal(n.dnd.active, false);
  assert.deepEqual(n.activity, { all: 0, mentions: 0, threads: 0, reactions: 0, invites: 0 });
  assert.ok(n.push.publicKey && n.push.publicKey.length > 40, 'VAPID public key generated');
  assert.ok(Array.isArray(n.reminders) && Array.isArray(n.scheduled));
  assert.ok(sm.bootstrap.channels.every((c) => 'notifyLevel' in c));
  assert.ok(sm.bootstrap.users.every((u) => 'dnd' in u));
});

test('direct mention: notify + Actividad for the person, nothing for anyone else', async () => {
  clear(so, sm, sx, sg, sg2);
  const { message } = await so.ok('message:send', { channelId: ch.acme, text: `Hola <@${ids.mario}>, revisa esto` });
  const n = await sm.waitFor('notify', (p) => p.messageId === message.id);
  assert.equal(n.reason, 'mention');
  assert.equal(n.title, '#cliente-acme');
  assert.match(n.body, /^Dueña: Hola @Mario, revisa esto$/);
  assert.equal(n.url, `/c/${ch.acme}/p/${message.id}`);
  const a = await sm.waitFor('activity:new', (p) => p.item.messageId === message.id);
  assert.equal(a.item.kind, 'mention');
  assert.equal(a.item.reason, 'user');
  assert.equal(a.unread.mentions, 1);
  await sleep(150);
  for (const s of [so, sx, sg2]) assert.equal(got(s, 'activity:new').length + got(s, 'notify').length, 0);
  // Carla is in the channel but was not mentioned and her level is "mentions"
  assert.equal(got(sg, 'notify').length, 0);
});

test('@channel reaches every member; @here only active ones; guests of other channels never', async () => {
  clear(so, sm, sx, sg, sg2);
  const { message } = await so.ok('message:send', { channelId: ch.general, text: '<!channel> reunión general a las 3' });
  await sm.waitFor('notify', (p) => p.messageId === message.id);
  await sx.waitFor('notify', (p) => p.messageId === message.id);
  const a = await sx.waitFor('activity:new', (p) => p.item.messageId === message.id);
  assert.equal(a.item.reason, 'channel');
  await sleep(150);
  assert.equal(got(sg, 'notify').length + got(sg, 'activity:new').length, 0, 'guest not in #general');
  assert.equal(got(sg2, 'notify').length + got(sg2, 'activity:new').length, 0);

  // Olga goes idle -> @here skips her
  await sx.ok('presence:activity', { active: false });
  clear(sm, sx);
  const h = await so.ok('message:send', { channelId: ch.general, text: '<!here> ¿alguien disponible?' });
  await sm.waitFor('notify', (p) => p.messageId === h.message.id);
  await sleep(200);
  assert.equal(got(sx, 'notify', (p) => p.messageId === h.message.id).length, 0, 'inactive people are not @here');
  await sx.ok('presence:activity', { active: true });
});

test('DMs notify (no Actividad item); level none silences; per-channel override', async () => {
  clear(sm);
  const { channel } = await so.ok('dm:open', { userIds: [ids.mario] }).then((r) => ({ channel: r.channel || r }));
  const dmId = channel.id;
  const { message } = await so.ok('message:send', { channelId: dmId, text: 'Hola Mario' });
  const n = await sm.waitFor('notify', (p) => p.messageId === message.id);
  assert.equal(n.reason, 'dm');
  assert.equal(n.title, 'Dueña');
  await sleep(100);
  assert.equal(got(sm, 'activity:new', (p) => p.item.messageId === message.id).length, 0);

  await sm.ok('notify:prefs:set', { prefs: { level: 'none' } });
  clear(sm);
  const m2 = await so.ok('message:send', { channelId: dmId, text: 'otra vez' });
  await sleep(200);
  assert.equal(got(sm, 'notify', (p) => p.messageId === m2.message.id).length, 0);

  // Per-channel "Todos los mensajes nuevos" beats the global "Nada"
  await sm.ok('notify:channel', { channelId: ch.acme, level: 'all' });
  clear(sm);
  const m3 = await so.ok('message:send', { channelId: ch.acme, text: 'mensaje normal' });
  const n3 = await sm.waitFor('notify', (p) => p.messageId === m3.message.id);
  assert.equal(n3.reason, 'all');
  await sm.ok('notify:channel', { channelId: ch.acme, level: 'default' });
  await sm.ok('notify:prefs:set', { prefs: { level: 'mentions' } });
  // not a member -> cannot set prefs
  assert.equal((await sm.emitAck('notify:channel', { channelId: ch.beta, level: 'all' })).code, 'forbidden');
  assert.ok((await sg.emitAck('notify:channel', { channelId: ch.general, level: 'all' })).error);
});

test('muted conversation: no notifications, direct mentions still land in Actividad', async () => {
  await sm.ok('channel:prefs', { channelId: ch.general, muted: true });
  clear(sm);
  const { message } = await so.ok('message:send', { channelId: ch.general, text: `<@${ids.mario}> mira` });
  await sm.waitFor('activity:new', (p) => p.item.messageId === message.id);
  await sleep(150);
  assert.equal(got(sm, 'notify', (p) => p.messageId === message.id).length, 0);
  await sm.ok('channel:prefs', { channelId: ch.general, muted: false });
});

test('keywords notify like mentions, only where the person is a member', async () => {
  await sm.ok('notify:prefs:set', { prefs: { keywords: ['factura', 'Envío'] } });
  clear(sm);
  const { message } = await so.ok('message:send', { channelId: ch.acme, text: 'La FACTURA ya salió' });
  const n = await sm.waitFor('notify', (p) => p.messageId === message.id);
  assert.equal(n.reason, 'keyword');
  const a = await sm.waitFor('activity:new', (p) => p.item.messageId === message.id);
  assert.equal(a.item.reason, 'keyword');
  const m2 = await so.ok('message:send', { channelId: ch.acme, text: 'sobre el envio de mañana' });
  await sm.waitFor('notify', (p) => p.messageId === m2.message.id); // accent-insensitive
  clear(sm);
  const m3 = await so.ok('message:send', { channelId: ch.beta, text: 'factura de beta' });
  const m4 = await so.ok('message:send', { channelId: ch.acme, text: 'facturación' });
  await sleep(200);
  assert.equal(got(sm, 'notify', (p) => [m3.message.id, m4.message.id].includes(p.messageId)).length, 0, 'no leak from #cliente-beta; whole words only');
  await sm.ok('notify:prefs:set', { prefs: { keywords: [] } });
});

test('thread replies: followers get notified and one folded Actividad item per thread', async () => {
  const parent = (await sm.ok('message:send', { channelId: ch.general, text: 'Propuesta de horario' })).message;
  clear(sm);
  const r1 = (await so.ok('message:send', { channelId: ch.general, text: 'me parece bien', parentId: parent.id })).message;
  const n = await sm.waitFor('notify', (p) => p.messageId === r1.id);
  assert.equal(n.reason, 'thread');
  assert.match(n.title, /^Respuesta en un hilo · #general/);
  const a1 = await sm.waitFor('activity:new', (p) => p.item.kind === 'thread' && p.item.parentId === parent.id);
  assert.equal(a1.item.count, 1);
  clear(sm);
  const r2 = (await sx.ok('channel:join', { channelId: ch.general }).catch(() => null), await sx.ok('message:send', { channelId: ch.general, text: 'yo también', parentId: parent.id })).message;
  const a2 = await sm.waitFor('activity:new', (p) => p.item.kind === 'thread' && p.item.messageId === r2.id);
  assert.equal(a2.item.count, 2);
  assert.equal(a2.item.id, a1.item.id, 'same folded item');
  // owner (replied) follows the thread now too
  await so.waitFor('notify', (p) => p.messageId === r2.id && p.reason === 'thread');
  // Actividad › Hilos
  const list = await sm.ok('activity:list', { tab: 'threads' });
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].parent.id, parent.id);
});

test('reactions to my messages and invitations show in Actividad', async () => {
  const mine = (await sm.ok('message:send', { channelId: ch.general, text: 'lanzamos hoy' })).message;
  clear(sm, sx);
  await so.ok('reaction:toggle', { id: mine.id, emoji: '🎉' });
  const a = await sm.waitFor('activity:new', (p) => p.item.kind === 'reaction');
  assert.equal(a.item.emoji, '🎉');
  assert.equal(a.item.actorId, ids.owner);
  await so.ok('reaction:toggle', { id: mine.id, emoji: '🎉' });
  await sm.waitFor('activity:removed');
  assert.equal((await sm.ok('activity:list', { tab: 'reactions' })).items.length, 0);

  await so.ok('channel:add', { channelId: ch.acme, userIds: [ids.olga] });
  const inv = await sx.waitFor('activity:new', (p) => p.item.kind === 'invite');
  assert.equal(inv.item.channelId, ch.acme);
  assert.equal(inv.item.actorId, ids.owner);
});

test('Actividad: tabs, unread only, mark read / all read; deleted messages disappear', async () => {
  const all = await sm.ok('activity:list', {});
  assert.ok(all.items.length >= 3);
  assert.ok(all.unread.all >= 3);
  const mentions = await sm.ok('activity:list', { tab: 'mentions' });
  assert.ok(mentions.items.every((i) => i.kind === 'mention'));
  const first = mentions.items[0];
  const r = await sm.ok('activity:read', { ids: [first.id] });
  assert.equal(r.unread.mentions, mentions.unread.mentions - 1);
  const unreadOnly = await sm.ok('activity:list', { tab: 'mentions', unreadOnly: true });
  assert.ok(!unreadOnly.items.some((i) => i.id === first.id));
  await sm.ok('activity:unread', { id: first.id });
  await sm.ok('activity:read', { all: true });
  assert.equal((await sm.ok('activity:list', {})).unread.all, 0);
  // deleting the mentioning message removes the item
  const { message } = await so.ok('message:send', { channelId: ch.acme, text: `<@${ids.mario}> borrar esto` });
  await sm.waitFor('activity:new', (p) => p.item.messageId === message.id);
  await so.ok('message:delete', { id: message.id });
  await sm.waitFor('notify:retract', (p) => p.messageId === message.id);
  assert.ok(!(await sm.ok('activity:list', {})).items.some((i) => i.messageId === message.id));
  // cannot read someone else's items
  const before = (await sm.ok('activity:list', {})).items;
  await so.ok('activity:read', { ids: before.map((i) => i.id) });
  await sm.ok('activity:unread', { id: before[0].id });
  assert.equal((await sm.ok('activity:list', { unreadOnly: true })).items.length, 1, 'owner could not mark Mario’s items');
});

test('guest privacy: Actividad only from visible conversations, even after losing access', async () => {
  const { message } = await so.ok('message:send', { channelId: ch.acme, text: `<@${ids.carla}> tu pedido` });
  await sg.waitFor('activity:new', (p) => p.item.messageId === message.id);
  // an item in a conversation she cannot see (forged directly) never shows
  await db().run(`INSERT INTO activity_items (id, user_id, kind, reason, channel_id, message_id, dedupe, created_at)
    VALUES ('act_forged', ?, 'mention', 'user', ?, NULL, 'forged', ?)`, [ids.carla, ch.general, Date.now()]);
  const l = await sg.ok('activity:list', {});
  assert.deepEqual([...new Set(l.items.map((i) => i.channelId))], [ch.acme]);
  assert.equal(l.unread.all, l.items.filter((i) => !i.read).length);
  // removed from the channel -> her items there are gone
  await srv.ctx.conversations.removeMember(ch.acme, ids.carla, { actorId: ids.owner });
  await sleep(100);
  const l2 = await sg.emitAck('activity:list', {});
  assert.ok(!l2.error);
  assert.equal(l2.items.length, 0);
  assert.equal(l2.unread.all, 0);
  await srv.ctx.conversations.addMembers(ch.acme, [ids.carla], { actorId: ids.owner, silent: true });
});

test('Pausar notificaciones: suppresses notify, keeps Actividad, zzz visible only to people who can see the user', async () => {
  clear(so, sm, sx, sg, sg2);
  const r = await sm.ok('dnd:set', { preset: '30m', tz: 'America/Bogota' });
  assert.equal(r.dnd.active, true);
  assert.ok(Math.abs(r.dnd.until - (Date.now() + 30 * 60e3)) < 5000);
  const up = await so.waitFor('user:updated', (u) => u.id === ids.mario && u.dnd === true);
  assert.ok(up.dndUntil > Date.now());
  await sg.waitFor('user:updated', (u) => u.id === ids.mario && u.dnd === true); // Carla shares #cliente-acme
  await sleep(100);
  assert.equal(got(sg2, 'user:updated', (u) => u.id === ids.mario).length, 0, 'Bruno cannot see Mario');
  const { message } = await so.ok('message:send', { channelId: ch.acme, text: `<@${ids.mario}> urgente` });
  await sm.waitFor('activity:new', (p) => p.item.messageId === message.id);
  await sleep(150);
  assert.equal(got(sm, 'notify', (p) => p.messageId === message.id).length, 0);
  assert.equal(await srv.ctx.notifications.isDnd(ids.mario), true);
  const off = await sm.ok('dnd:set', { off: true });
  assert.equal(off.dnd.active, false);
  assert.equal((await sm.emitAck('dnd:set', { until: Date.now() - 1000 })).code, 'bad_snooze');
  assert.equal((await sm.emitAck('dnd:set', { until: Date.now() + 40 * 86400e3 })).code, 'bad_snooze');
});

test('notification schedule pauses outside the allowed hours; "Reanudar" overrides until the next window', async () => {
  const tz = 'America/Bogota';
  const now = new Date(Date.now() - 5 * 3600e3); // Bogotá wall clock via UTC fields
  const h = now.getUTCHours();
  const pad = (x) => String((x + 24) % 24).padStart(2, '0');
  // allowed window that excludes the current hour: [h+2, h+3)
  const r = await sm.ok('notify:prefs:set', { prefs: { tz, schedule: { enabled: true, mode: 'every', start: `${pad(h + 2)}:00`, end: `${pad(h + 3)}:00` } } });
  assert.equal(r.dnd.active, true);
  assert.equal(r.dnd.scheduled, true);
  assert.ok(r.dnd.until > Date.now());
  assert.ok(await srv.ctx.db.get("SELECT 1 AS x FROM jobs WHERE dedupe_key = ?", [`dnd:${ids.mario}`]), 'transition job scheduled');
  const off = await sm.ok('dnd:set', { off: true });
  assert.equal(off.dnd.active, false);
  // allowed window containing now
  const r2 = await sm.ok('notify:prefs:set', { prefs: { schedule: { enabled: true, mode: 'every', start: `${pad(h)}:00`, end: `${pad(h + 1)}:59` } } });
  assert.equal(r2.dnd.active, false);
  assert.equal((await sm.emitAck('notify:prefs:set', { prefs: { schedule: { enabled: true, mode: 'custom', days: {} } } })).code, 'bad_prefs');
  await sm.ok('notify:prefs:set', { prefs: { schedule: { enabled: false } } });
  assert.equal((await sm.emitAck('notify:prefs:set', { prefs: { level: 'loud' } })).code, 'bad_prefs');
  assert.equal((await sm.emitAck('notify:prefs:set', { prefs: { tz: 'Mars/Base' } })).code, 'bad_prefs');
});

test('presence: manual away and auto-away hide the green dot; guests only hear about people they can see', async () => {
  clear(so, sg, sg2);
  await sm.ok('presence:set', { away: true });
  await so.waitFor('presence:batch', (b) => b.some((x) => x.userId === ids.mario && x.online === false), 4000);
  await sg.waitFor('presence:batch', (b) => b.some((x) => x.userId === ids.mario && x.online === false), 4000);
  await sleep(100);
  assert.ok(!got(sg2, 'presence:batch').flat().some((x) => x.userId === ids.mario));
  // a new connection sees Mario as away
  const s2 = await sock(olga);
  assert.ok(!s2.bootstrap.online.includes(ids.mario));
  assert.equal(s2.bootstrap.notifications.prefs.away, false);
  s2.close();
  // a second device of Mario sees his manual away
  const m2 = await sock(mario);
  assert.equal(m2.bootstrap.notifications.prefs.away, true);
  m2.close();
  clear(so);
  await sm.ok('presence:set', { away: false });
  await so.waitFor('presence:batch', (b) => b.some((x) => x.userId === ids.mario && x.online === true), 4000);
  // auto-away: the only tab reports inactivity
  clear(so);
  await sm.ok('presence:activity', { active: false });
  await so.waitFor('presence:batch', (b) => b.some((x) => x.userId === ids.mario && x.online === false), 4000);
  assert.equal(await srv.ctx.notifications.isActive(ids.mario), false);
  await sm.ok('presence:activity', { active: true });
  await so.waitFor('presence:batch', (b) => b.some((x) => x.userId === ids.mario && x.online === true), 4000);
});

test('custom status with expiry and recent statuses', async () => {
  clear(so, sg2);
  const r = await sm.ok('status', { status: { emoji: '🤒', text: 'Enfermo', expiresAt: Date.now() + 60e3, clear: '1h' } });
  assert.equal(r.me.status.text, 'Enfermo');
  assert.equal(r.recentStatuses[0].text, 'Enfermo');
  await so.waitFor('user:updated', (u) => u.id === ids.mario && u.status && u.status.emoji === '🤒');
  await runJob(`status:${ids.mario}`);
  await so.waitFor('user:updated', (u) => u.id === ids.mario && u.status === null);
  assert.equal(got(sg2, 'user:updated', (u) => u.id === ids.mario).length, 0);
  const long = await sm.ok('status', { status: { emoji: '🌴', text: 'x'.repeat(300) } });
  assert.equal(long.me.status.text.length, 100);
  await sm.ok('status', { status: null });
});

test('reminders: /recordar for me, delivered by Bizmerk Bot, completar / posponer / eliminar', async () => {
  const r = await sm.ok('reminder:command', { text: 'me revisar el contrato en 10 minutos', tz: 'America/Bogota' });
  assert.equal(r.reminder.text, 'revisar el contrato');
  assert.ok(Math.abs(r.reminder.at - (Date.now() + 10 * 60e3)) < 5000);
  assert.ok(r.when);
  assert.ok((await sm.ok('reminder:list')).reminders.some((x) => x.id === r.reminder.id));
  clear(sm);
  await runJob(`rem:${r.reminder.id}`);
  const msg = await sm.waitFor('message:new', (m) => m.subtype === 'reminder');
  assert.equal(msg.text, 'Recordatorio: revisar el contrato');
  const bot = sm.events.find((e) => e.ev === 'user:updated' && e.payload.isBot) || null;
  assert.ok(msg.userId && msg.userId !== ids.mario, 'posted by the bot');
  if (bot) assert.equal(bot.payload.name.startsWith('Bizmerk'), true);
  const upd = await sm.waitFor('message:updated', (m) => m.id === msg.id && m.reminder);
  assert.equal(upd.reminder.id, r.reminder.id);
  await sm.waitFor('notify', (p) => p.messageId === msg.id && p.reason === 'dm');
  const due = (await sm.ok('reminder:list')).reminders.find((x) => x.id === r.reminder.id);
  assert.equal(due.status, 'due');
  const snz = await sm.ok('reminder:snooze', { id: r.reminder.id, preset: '20m' });
  assert.equal(snz.reminder.status, 'pending');
  assert.ok(snz.reminder.at > Date.now() + 19 * 60e3);
  // others can't touch it
  assert.equal((await so.emitAck('reminder:complete', { id: r.reminder.id })).code, 'not_found');
  assert.equal((await sg.emitAck('reminder:delete', { id: r.reminder.id })).code, 'not_found');
  const done = await sm.ok('reminder:complete', { id: r.reminder.id });
  assert.equal(done.reminder.status, 'completed');
  assert.ok(!(await srv.ctx.db.get('SELECT 1 AS x FROM jobs WHERE dedupe_key = ?', [`rem:${r.reminder.id}`])));
  await sm.ok('reminder:delete', { id: r.reminder.id });
  assert.ok(!(await sm.ok('reminder:list')).reminders.some((x) => x.id === r.reminder.id));
  // parse errors & help
  assert.equal((await sm.emitAck('reminder:command', { text: 'me algo sin hora' })).code, 'when_no_time');
  assert.equal((await sm.ok('reminder:command', { text: 'ayuda' })).help, true);
  assert.ok(Array.isArray((await sm.ok('reminder:command', { text: 'lista' })).list));
});

test('reminders for other people and channels respect visibility', async () => {
  // Mario -> Carla (they share #cliente-acme): allowed, and Carla hears about it now
  clear(sg);
  const r = await sm.ok('reminder:command', { text: `<@${ids.carla}> enviar la orden de compra mañana a las 9`, tz: 'America/Bogota' });
  assert.equal(r.reminder.targetId, ids.carla);
  const note = await sg.waitFor('message:new', (m) => m.subtype === 'reminder_set');
  assert.match(note.text, /configuró un recordatorio para ti/);
  assert.ok((await sg.ok('reminder:list')).reminders.some((x) => x.id === r.reminder.id && x.forMe));
  clear(sg);
  await runJob(`rem:${r.reminder.id}`);
  const m = await sg.waitFor('message:new', (x) => x.subtype === 'reminder');
  assert.equal(m.text, `<@${ids.mario}> te pidió que te recordara: enviar la orden de compra`);
  // Bruno (other client) cannot target Mario or Carla, nor #general, nor resolve names he cannot see
  assert.equal((await sg2.emitAck('reminder:create', { text: 'x', at: Date.now() + 60e3, targetType: 'user', targetId: ids.carla })).code, 'bad_target');
  assert.equal((await sg2.emitAck('reminder:command', { text: '@carla hola en 5 minutos' })).code, 'bad_target');
  assert.equal((await sg2.emitAck('reminder:command', { text: '#general hola en 5 minutos' })).code, 'bad_target');
  assert.equal((await sg2.emitAck('reminder:create', { text: 'x', at: Date.now() + 60e3, targetType: 'channel', targetId: ch.acme })).code, 'bad_target');
  // channel reminder by a member
  clear(sm);
  const cr = await sm.ok('reminder:command', { text: `<#${ch.acme}> subir el reporte en 5 minutos` });
  await runJob(`rem:${cr.reminder.id}`);
  const posted = await sm.waitFor('message:new', (x) => x.channelId === ch.acme && x.subtype === 'reminder');
  assert.equal(posted.text, 'Recordatorio: subir el reporte');
  // "Recordarme sobre esto": only on messages you can see
  const beta = (await so.ok('message:send', { channelId: ch.beta, text: 'secreto beta' })).message;
  assert.equal((await sm.emitAck('reminder:create', { messageId: beta.id, at: Date.now() + 60e3 })).code, 'not_found');
  const target = (await so.ok('message:send', { channelId: ch.acme, text: 'revisar precios' })).message;
  const mr = await sm.ok('reminder:create', { messageId: target.id, at: Date.now() + 60e3 });
  clear(sm);
  await runJob(`rem:${mr.reminder.id}`);
  const mm = await sm.waitFor('message:new', (x) => x.subtype === 'reminder' && /Recordatorio sobre un mensaje/.test(x.text));
  assert.match(mm.text, new RegExp(`de <@${ids.owner}> en <#${ch.acme}>`));
  const upd = await sm.waitFor('message:updated', (x) => x.id === mm.id && x.reminder);
  assert.equal(upd.reminder.messageId, target.id);
  // recurring
  const rec = await sm.ok('reminder:command', { text: 'me standup cada lunes a las 9am', tz: 'America/Bogota' });
  assert.deepEqual(rec.reminder.recurrence, { freq: 'weekly', days: [1], h: 9, mi: 0 });
  assert.equal(rec.reminder.recurring, true);
  assert.equal(upd.reminder.recurring, false);
  clear(sm);
  await runJob(`rem:${rec.reminder.id}`);
  await sm.waitFor('message:new', (x) => x.subtype === 'reminder' && x.text === 'Recordatorio: standup');
  const after = (await sm.ok('reminder:list')).reminders.find((x) => x.id === rec.reminder.id);
  assert.equal(after.status, 'pending');
  assert.ok(after.at > Date.now() + 86400e3, 'next monday');
  await sm.ok('reminder:delete', { id: rec.reminder.id });
});

test('scheduled messages: create, edit, reschedule, send now, cancel; checks at send time', async () => {
  const sendAt = Date.now() + 3600e3;
  const c = await sm.ok('scheduled:create', { channelId: ch.acme, text: 'Buenos días equipo', sendAt });
  assert.equal(c.item.sendAt, sendAt);
  await sm.waitFor('scheduled:changed', (p) => p.items.some((i) => i.id === c.item.id));
  const u = await sm.ok('scheduled:update', { id: c.item.id, text: 'Buenos días a todos', sendAt: sendAt + 60e3 });
  assert.equal(u.item.text, 'Buenos días a todos');
  assert.equal(u.item.sendAt, sendAt + 60e3);
  clear(sg);
  await runJob(`sched:${c.item.id}`);
  const m = await sg.waitFor('message:new', (x) => x.text === 'Buenos días a todos');
  assert.equal(m.userId, ids.mario);
  assert.equal((await sm.ok('scheduled:list', {})).items.length, 0);

  // send now + cancel + ownership
  const c2 = await sm.ok('scheduled:create', { channelId: ch.acme, text: 'ya mismo', sendAt: Date.now() + 3600e3 });
  assert.equal((await so.emitAck('scheduled:send', { id: c2.item.id })).code, 'not_found');
  assert.equal((await so.emitAck('scheduled:delete', { id: c2.item.id })).code, 'not_found');
  const sent = await sm.ok('scheduled:send', { id: c2.item.id });
  assert.equal(sent.message.text, 'ya mismo');
  const c3 = await sm.ok('scheduled:create', { channelId: ch.acme, text: 'cancelar', sendAt: Date.now() + 3600e3 });
  await sm.ok('scheduled:delete', { id: c3.item.id });
  assert.ok(!(await srv.ctx.db.get('SELECT 1 AS x FROM jobs WHERE dedupe_key = ?', [`sched:${c3.item.id}`])));

  // validation / privacy
  assert.equal((await sm.emitAck('scheduled:create', { channelId: ch.acme, text: 'x', sendAt: Date.now() - 1 })).code, 'past');
  assert.equal((await sm.emitAck('scheduled:create', { channelId: ch.acme, text: 'x', sendAt: Date.now() + 200 * 86400e3 })).code, 'too_far');
  assert.equal((await sm.emitAck('scheduled:create', { channelId: ch.acme, text: '  ', sendAt: Date.now() + 60e3 })).code, 'empty');
  assert.equal((await sg.emitAck('scheduled:create', { channelId: ch.general, text: 'x', sendAt: Date.now() + 60e3 })).code, 'not_found');
  assert.equal((await sm.emitAck('scheduled:create', { channelId: ch.beta, text: 'x', sendAt: Date.now() + 60e3 })).code, 'not_found');

  // thread reply scheduled
  const parent = (await so.ok('message:send', { channelId: ch.acme, text: 'hilo' })).message;
  const tr = await sm.ok('scheduled:create', { channelId: ch.acme, text: 'respuesta programada', parentId: parent.id, sendAt: Date.now() + 60e3 });
  assert.equal(tr.item.parentId, parent.id);
  await runJob(`sched:${tr.item.id}`);
  const th = await sm.ok('thread', { parentId: parent.id });
  assert.ok((th.replies || []).some((x) => x.text === 'respuesta programada'));

  // lost access before sending -> failed + notice from the bot; the text is kept for editing
  const f = await sg.ok('scheduled:create', { channelId: ch.acme, text: 'no llegará', sendAt: Date.now() + 60e3 });
  await srv.ctx.conversations.removeMember(ch.acme, ids.carla, { actorId: ids.owner, silent: true });
  clear(sg);
  await runJob(`sched:${f.item.id}`);
  const notice = await sg.waitFor('message:new', (x) => x.subtype === 'scheduled_failed');
  assert.match(notice.text, /No pudimos enviar tu mensaje programado en una conversación a la que ya no tienes acceso/);
  const row = await srv.ctx.db.get('SELECT status FROM scheduled_messages WHERE id = ?', [f.item.id]);
  assert.equal(row.status, 'failed');
  assert.equal((await sg.ok('scheduled:list', {})).items.length, 0, 'not listed once the channel is invisible');
  await srv.ctx.conversations.addMembers(ch.acme, [ids.carla], { actorId: ids.owner, silent: true });
});

test('Web Push: only real push services, sent when no tab is on screen, content filtered for guests', async () => {
  const good = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc123', keys: { p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', auth: 'tBHItJI5svbpez7KI4CCXg' } };
  for (const endpoint of ['http://fcm.googleapis.com/x', 'https://127.0.0.1/x', 'https://evil.example.com/push', 'https://fcm.googleapis.com.evil.com/x']) {
    assert.equal((await sg.emitAck('push:subscribe', { subscription: { ...good, endpoint } })).code, 'bad_subscription', endpoint);
  }
  assert.equal((await sg.emitAck('push:subscribe', { subscription: { ...good, keys: { p256dh: '<script>', auth: 'x' } } })).code, 'bad_subscription');
  const ok = await sg.ok('push:subscribe', { subscription: good });
  assert.equal(ok.devices, 1);
  // Carla's tab is visible -> no push
  pushed.length = 0;
  await so.ok('message:send', { channelId: ch.acme, text: `<@${ids.carla}> visible` });
  await sleep(200);
  assert.equal(pushed.length, 0);
  // tab hidden -> push, with names Carla cannot see replaced
  await sg.ok('presence:activity', { visible: false });
  await so.ok('message:send', { channelId: ch.acme, text: `<@${ids.carla}> habla con <@${ids.bruno}> en <#${ch.beta}>` });
  for (let i = 0; i < 20 && !pushed.length; i++) await sleep(50);
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].payload.title, '#cliente-acme');
  assert.equal(pushed[0].payload.body, 'Dueña: @Carla habla con @usuario en #canal');
  assert.match(pushed[0].payload.url, new RegExp(`^/c/${ch.acme}/p/`));
  // DND blocks push too
  pushed.length = 0;
  await sg.ok('dnd:set', { preset: '1h' });
  await so.ok('message:send', { channelId: ch.acme, text: `<@${ids.carla}> pausa` });
  await sleep(200);
  assert.equal(pushed.length, 0);
  await sg.ok('dnd:set', { off: true });
  // notify:test forces a delivery
  const t = await sg.ok('notify:test');
  assert.equal(t.push, 1);
  await sg.ok('presence:activity', { visible: true });
  // HTTP API + unsubscribe
  const key = await carla.get('/api/push/key');
  assert.equal(key.status, 200);
  assert.ok(key.body.publicKey);
  assert.equal((await carla.post('/api/push/unsubscribe', { endpoint: good.endpoint })).body.ok, true);
  assert.equal((await new (require('../core/helpers').Client)(srv.base).get('/api/push/key')).status, 401);
});

test('other features: ctx.notifications API', async () => {
  const api = srv.ctx.notifications;
  assert.equal(typeof api.notify, 'function');
  assert.equal(await api.isDnd(ids.olga), false);
  assert.equal((await api.prefsOf(ids.olga)).level, 'mentions');
});
