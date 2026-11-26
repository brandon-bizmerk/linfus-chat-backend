// Feature 02: threads (follow rules, unread, Hilos view), reactions (+ limits), custom emoji, pins and Más tarde.
// Every block also checks that guests (clients) never see or touch anything outside their channels.
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');

let srv; const sockets = [];
let owner; let member; let outsider; let guest;
let so; let sm; let sx; let sg;
const ids = {};
const ch = {};
const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };

// Minimal valid PNG (1x1) of an arbitrary size by padding a tEXt chunk.
function png(extraBytes = 0) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6;
  const idat = zlib.deflateSync(Buffer.from([0, 255, 0, 0, 255]));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr),
    ...(extraBytes ? [chunk('tEXt', Buffer.alloc(extraBytes, 97))] : []), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}
// GIF with N frames.
function gif(frames) {
  const parts = [Buffer.from('GIF89a', 'ascii'), Buffer.from([1, 0, 1, 0, 0x80, 0, 0]), Buffer.from([0, 0, 0, 255, 255, 255])];
  for (let i = 0; i < frames; i++) {
    parts.push(Buffer.from([0x21, 0xf9, 4, 0, 10, 0, 0, 0]));
    parts.push(Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x4c, 0x01, 0]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}
function emojiForm(name, buf, type = 'image/png', filename = 'emoji.png') {
  const fd = new FormData();
  fd.append('name', name);
  fd.append('image', new Blob([buf], { type }), filename);
  return fd;
}

test.before(async () => {
  srv = await startServer({ label: 'threads' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  ch.interno = (await so.ok('channel:create', { name: 'interno', isPrivate: true })).id;
  ch.anuncios = (await so.ok('channel:create', { name: 'anuncios', isPrivate: false })).id;
  member = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [ch.acme] });
  outsider = await invitePerson(owner, { name: 'Olga', email: 'olga@b.co' });
  guest = await invitePerson(owner, { role: 'guest', channelIds: [ch.acme], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  ids.owner = (await me(owner)).id; ids.member = (await me(member)).id; ids.outsider = (await me(outsider)).id; ids.guest = (await me(guest)).id;
  sm = await sock(member); sx = await sock(outsider); sg = await sock(guest);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('bootstrap carries threads, emoji and later state', () => {
  for (const s of [so, sm, sg]) {
    assert.ok(s.bootstrap.threads, 'threads');
    assert.deepEqual(s.bootstrap.threads.following, []);
    assert.equal(s.bootstrap.threads.unreadThreads, 0);
    assert.ok(Array.isArray(s.bootstrap.emoji.custom));
    assert.equal(s.bootstrap.emoji.frequent.length, 18);
    assert.equal(s.bootstrap.emoji.prefs.skinTone, 1);
    assert.deepEqual(s.bootstrap.later.counts, { inProgress: 0, overdue: 0, archived: 0, completed: 0 });
  }
  assert.equal(sg.bootstrap.emoji.canAdd, false, 'guests cannot add custom emoji');
  assert.equal(sm.bootstrap.emoji.canAdd, true);
});

test('auto-follow: root author, replier and mentioned members follow; unread + summary reach followers only', async () => {
  const root = (await so.ok('message:send', { channelId: ch.acme, text: `Propuesta para ACME, <@${ids.guest}> revisa` })).message;
  const r1 = (await sm.ok('message:send', { channelId: ch.acme, text: 'Me parece bien', parentId: root.id })).message;
  // owner (author) and the guest (mentioned in the root when the thread started) follow; member replied
  const subOwner = await so.waitFor('thread:subscription', (p) => p.rootId === root.id);
  assert.equal(subOwner.following, true);
  await sg.waitFor('thread:subscription', (p) => p.rootId === root.id && p.following);
  const un = await so.waitFor('thread:unread', (p) => p.rootId === root.id);
  assert.equal(un.unread, 1);
  const sum = await so.waitFor('threads:summary', (p) => p.unreadThreads === 1);
  assert.equal(sum.unread[root.id].unread, 1);
  // replier has nothing unread
  const tm = await sm.ok('thread', { parentId: root.id });
  assert.equal(tm.following, true);
  assert.equal(tm.unread, 0);
  assert.equal(tm.replies.length, 1);
  // the outsider (no access) never hears about it
  await sleep(700);
  assert.ok(!sx.events.some((e) => e.ev.startsWith('thread') && JSON.stringify(e.payload).includes(root.id)));
  assert.ok((await sx.emitAck('thread', { parentId: root.id })).error, 'no access to a private thread');
  assert.ok((await sx.emitAck('thread:follow', { parentId: root.id, following: true })).error);
  assert.ok((await sx.emitAck('thread:read', { parentId: root.id })).error);

  // Hilos view
  const list = await so.ok('threads:list', {});
  assert.equal(list.threads.length, 1);
  assert.equal(list.threads[0].rootId, root.id);
  assert.equal(list.threads[0].unread, 1);
  assert.equal(list.threads[0].replies[0].id, r1.id);
  const gl = await sg.ok('threads:list', {});
  assert.equal(gl.threads.length, 1, 'guest follows the thread in its own channel');

  // mark read (multi-device event)
  await so.ok('thread:read', { parentId: root.id });
  await so.waitFor('thread:read', (p) => p.rootId === root.id);
  const s2 = await so.ok('threads:summary');
  assert.equal(s2.unreadThreads, 0);

  // mentions in a reply count as mention threads
  await sm.ok('message:send', { channelId: ch.acme, text: `<@${ids.owner}> ¿lo apruebas?`, parentId: root.id });
  const s3 = await so.waitFor('threads:summary', (p) => p.mentionThreads === 1);
  assert.equal(s3.unread[root.id].mentions, 1);
  await so.ok('threads:read-all');
  assert.equal((await so.ok('threads:summary')).unreadThreads, 0);
  ch.acmeRoot = root.id;
});

test('explicit unfollow is respected for the author but replying re-follows; thread replies never make the channel unread', async () => {
  const root = (await so.ok('message:send', { channelId: ch.general, text: 'Tema para discutir' })).message;
  await so.ok('thread:follow', { parentId: root.id, following: false });
  await sm.ok('message:send', { channelId: ch.general, text: 'respuesta 1', parentId: root.id });
  await sleep(100);
  assert.equal((await so.ok('thread', { parentId: root.id })).following, false, 'author unfollowed explicitly');
  await so.ok('message:send', { channelId: ch.general, text: 'yo también respondo', parentId: root.id });
  assert.equal((await so.ok('thread', { parentId: root.id })).following, true, 'replying re-follows');
  // manual follow by someone who never replied
  await sx.ok('thread:follow', { parentId: root.id, following: true });
  assert.equal((await sx.ok('thread', { parentId: root.id })).following, true);
  // system messages cannot be followed
  const sys = (await so.ok('history', { channelId: ch.interno })).messages.find((m) => m.system);
  assert.ok(sys);
  assert.ok((await so.emitAck('thread:follow', { parentId: sys.id, following: true })).error);
  // a non-broadcast reply does not raise the channel unread count for others
  const before = (await sx.ok('history', { channelId: ch.general })).messages.length;
  await sm.ok('message:send', { channelId: ch.general, text: 'solo en el hilo', parentId: root.id });
  const after = (await sx.ok('history', { channelId: ch.general })).messages.length;
  assert.equal(after, before);
  // broadcast shows in the channel
  await sm.ok('message:send', { channelId: ch.general, text: 'también al canal', parentId: root.id, alsoInChannel: true });
  const h = await sx.ok('history', { channelId: ch.general });
  assert.ok(h.messages.some((m) => m.text === 'también al canal' && m.alsoInChannel && m.parentId === root.id));
});

test('leaving a channel stops following its threads; guests never list threads of channels they left', async () => {
  const root = (await so.ok('message:send', { channelId: ch.interno, text: 'Plan interno' })).message;
  await so.ok('channel:add', { channelId: ch.interno, userIds: [ids.member] });
  await sm.ok('message:send', { channelId: ch.interno, text: 'ok', parentId: root.id });
  assert.ok((await sm.ok('threads:list', {})).threads.some((t) => t.rootId === root.id));
  await sm.ok('channel:leave', { channelId: ch.interno });
  await sleep(50);
  assert.ok(!(await sm.ok('threads:list', {})).threads.some((t) => t.rootId === root.id));
  assert.ok((await sm.emitAck('thread', { parentId: root.id })).error);
});

test('reactions: validation, idempotent add, per-user limit, archived and non-member rules, guest privacy', async () => {
  const msg = (await so.ok('message:send', { channelId: ch.acme, text: 'Reacciona aquí' })).message;
  const r = await sg.ok('reaction:add', { id: msg.id, emoji: '🎉' });
  assert.equal(r.added, true);
  assert.equal((await sg.ok('reaction:add', { id: msg.id, emoji: '🎉' })).added, false, 'add is idempotent');
  const upd = await sm.waitFor('message:updated', (m) => m.id === msg.id && m.reactions['🎉']);
  assert.deepEqual(upd.reactions['🎉'], [ids.guest]);
  // VS16 normalization keeps one key
  await sm.ok('reaction:add', { id: msg.id, emoji: '❤️' });
  await so.ok('reaction:add', { id: msg.id, emoji: '❤' });
  const h = (await so.ok('history', { channelId: ch.acme })).messages.find((m) => m.id === msg.id);
  assert.equal(Object.keys(h.reactions).filter((k) => k.startsWith('❤')).length, 1);
  // shortcodes resolve
  assert.equal((await sm.ok('reaction:add', { id: msg.id, emoji: ':tada:' })).emoji, '🎉');
  // junk is rejected
  for (const bad of ['hola', '<script>', ':no_existe_nunca:', '', 'a🎉']) {
    assert.ok((await sm.emitAck('reaction:toggle', { id: msg.id, emoji: bad })).error, `rejects ${bad}`);
  }
  // toggle removes
  assert.equal((await sg.ok('reaction:toggle', { id: msg.id, emoji: '🎉' })).added, false);
  // 23 per person
  const many = ['😀', '😃', '😄', '😁', '😆', '😅', '🤣', '😂', '🙂', '🙃', '😉', '😊', '😇', '🥰', '😍', '🤩', '😘', '😗', '😚', '😙', '😋', '😛', '😜', '🤪'];
  const target = (await sm.ok('message:send', { channelId: ch.acme, text: 'muchas' })).message;
  for (const e of many.slice(0, 23)) await sm.ok('reaction:add', { id: target.id, emoji: e });
  const over = await sm.emitAck('reaction:add', { id: target.id, emoji: many[23] });
  assert.equal(over.code, 'too_many_reactions_user');
  // outsiders cannot react to (or even detect) private messages
  const x = await sx.emitAck('reaction:add', { id: msg.id, emoji: '👍' });
  assert.equal(x.code, 'not_found');
  // public channel non-member must join first
  const pub = (await so.ok('message:send', { channelId: ch.anuncios, text: 'anuncio' })).message;
  assert.equal((await sm.emitAck('reaction:add', { id: pub.id, emoji: '👍' })).code, 'not_member');
  // guest cannot react outside its channel
  assert.equal((await sg.emitAck('reaction:add', { id: pub.id, emoji: '👍' })).code, 'not_found');
  // reactions feed "Frecuentes"
  const fr = await sg.ok('emoji:list');
  assert.equal(fr.frequent[0], '🎉');
});

test('custom emoji: upload rules, aliases, reactions, permissions, delete', async () => {
  // guests: forbidden
  assert.equal((await guest.req('POST', '/api/emoji', emojiForm('logo', png()))).status, 403);
  assert.ok((await sg.emitAck('emoji:alias', { name: 'yay', target: '🎉' })).error);
  // invalid inputs
  assert.equal((await member.req('POST', '/api/emoji', emojiForm('Mal Nombre!', png()))).body.code, 'emoji_name_invalid');
  assert.equal((await member.req('POST', '/api/emoji', emojiForm('tada', png()))).body.code, 'emoji_name_standard');
  assert.equal((await member.req('POST', '/api/emoji', emojiForm('grande', png(140 * 1024)))).body.code, 'emoji_too_large');
  assert.equal((await member.req('POST', '/api/emoji', emojiForm('texto', Buffer.from('<svg></svg>'), 'image/png'))).body.code, 'emoji_file_type');
  assert.equal((await member.req('POST', '/api/emoji', emojiForm('animado', gif(51), 'image/gif', 'a.gif'))).body.code, 'emoji_too_many_frames');
  // valid
  const ok = await member.req('POST', '/api/emoji', emojiForm('bizmerk-logo', png()));
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.body.emoji.name, 'bizmerk-logo');
  const gifOk = await member.req('POST', '/api/emoji', emojiForm('baile', gif(3), 'image/gif', 'baile.gif'));
  assert.equal(gifOk.status, 200, gifOk.text);
  const added = await sg.waitFor('emoji:added', (p) => p.emoji.name === 'bizmerk-logo');
  assert.equal(added.emoji.userId, undefined, 'catalog broadcasts carry no creator ids');
  assert.equal((await member.req('POST', '/api/emoji', emojiForm('bizmerk-logo', png()))).body.code, 'emoji_name_taken');
  // image is readable by guests (workspace-wide) but not anonymously
  const img = await guest.get(ok.body.emoji.url);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.equal((await fetch(srv.base + ok.body.emoji.url)).status, 401);
  // alias
  const al = await sm.ok('emoji:alias', { name: 'bzk', target: ':bizmerk-logo:' });
  assert.equal(al.emoji.aliasOf, 'bizmerk-logo');
  assert.equal(al.emoji.url, ok.body.emoji.url);
  const al2 = await sm.ok('emoji:alias', { name: 'listo', target: '✅' });
  assert.equal(al2.emoji.unicode, '✅');
  // react with custom + alias (alias resolves to the target key)
  const msg = (await so.ok('message:send', { channelId: ch.acme, text: 'con :bizmerk-logo:' })).message;
  assert.equal((await sg.ok('reaction:add', { id: msg.id, emoji: ':bzk:' })).emoji, ':bizmerk-logo:');
  assert.equal((await sg.ok('reaction:add', { id: msg.id, emoji: ':listo:' })).emoji, '✅');
  // listing: non-guests see creator + delete rights
  const list = await owner.get('/api/emoji');
  const row = list.body.custom.find((e) => e.name === 'bizmerk-logo');
  assert.equal(row.userId, ids.member);
  assert.equal(row.canDelete, true);
  const gl = await guest.get('/api/emoji');
  assert.equal(gl.body.custom.find((e) => e.name === 'bizmerk-logo').userId, undefined);
  // policy: only admins can add
  assert.ok((await sm.emitAck('emoji:settings', { addPolicy: 'admins' })).error, 'members cannot change the policy');
  await so.ok('emoji:settings', { addPolicy: 'admins' });
  assert.equal((await member.req('POST', '/api/emoji', emojiForm('otro', png()))).status, 403);
  assert.equal((await owner.req('POST', '/api/emoji', emojiForm('del-admin', png()))).status, 200);
  // members delete their own even under admins-only; not others'
  const adminOne = (await owner.get('/api/emoji')).body.custom.find((e) => e.name === 'del-admin');
  assert.equal((await sm.emitAck('emoji:remove', { id: adminOne.id })).code, 'forbidden');
  const rm = await sm.ok('emoji:remove', { id: row.id });
  assert.deepEqual(rm.names.sort(), ['bizmerk-logo', 'bzk']);
  assert.equal((await guest.get(ok.body.emoji.url)).status, 404, 'image removed');
  assert.ok((await sm.emitAck('reaction:add', { id: msg.id, emoji: ':bizmerk-logo:' })).error, 'deleted emoji cannot be used');
  // existing reaction with the deleted key can still be removed
  assert.equal((await sg.ok('reaction:toggle', { id: msg.id, emoji: ':bizmerk-logo:' })).added, false);
  await so.ok('emoji:settings', { addPolicy: 'everyone' });
  // name is reusable after delete
  assert.equal((await member.req('POST', '/api/emoji', emojiForm('bizmerk-logo', png()))).status, 200);
});

test('pins: notice, limit, list, counts, permissions and privacy', async () => {
  const msg = (await sm.ok('message:send', { channelId: ch.acme, text: 'Dato importante' })).message;
  const r = await sm.ok('pin:toggle', { id: msg.id });
  assert.equal(r.pinned, true);
  assert.equal(r.pinCount, 1);
  const notice = await sg.waitFor('message:new', (m) => m.subtype === 'pinned_item');
  assert.equal(notice.system, true);
  assert.match(notice.text, /fijó un mensaje en este canal/);
  assert.equal(notice.blocks[0].messageId, msg.id);
  const changed = await sg.waitFor('pins:changed', (p) => p.messageId === msg.id && p.pinned);
  assert.equal(changed.pinCount, 1);
  assert.ok((await sg.emitAck('pin:toggle', { id: msg.id })).error, 'guests cannot pin');
  assert.ok((await so.emitAck('pin:toggle', { id: notice.id })).error, 'system notices cannot be pinned');
  // list + count (guest may read the pins of its channel)
  const gl = await sg.ok('pins:list', { channelId: ch.acme });
  assert.equal(gl.pins.length, 1);
  assert.equal(gl.canPin, false);
  assert.equal(gl.pins[0].pinnedBy, ids.member);
  assert.ok((await sg.emitAck('pins:list', { channelId: ch.general })).error, 'guest cannot list other channel pins');
  assert.ok((await sx.emitAck('pins:list', { channelId: ch.acme })).error, 'outsider cannot list private pins');
  const s2 = await connect(srv.base, guest.cookie); sockets.push(s2);
  assert.equal(s2.bootstrap.channels.find((c) => c.id === ch.acme).pinCount, 1);
  // unpin: no new notice
  const count = sg.events.filter((e) => e.ev === 'message:new' && e.payload.subtype === 'pinned_item').length;
  await so.ok('pin:toggle', { id: msg.id, pinned: false });
  await sg.waitFor('pins:changed', (p) => p.messageId === msg.id && !p.pinned);
  await sleep(100);
  assert.equal(sg.events.filter((e) => e.ev === 'message:new' && e.payload.subtype === 'pinned_item').length, count);
  // limit 100
  // (bulk messages through the in-process pipeline to stay under the per-user send rate limit)
  const ownerUser = await srv.ctx.access.getUser(ids.owner);
  for (let i = 0; i < 100; i++) {
    const m = await srv.ctx.messages.createMessage({ user: ownerUser }, { channelId: ch.interno, userId: ids.owner, text: `fijo ${i}` });
    await srv.ctx.messages.setPinned(ownerUser, { id: m.id, pinned: true });
  }
  const extra = await srv.ctx.messages.createMessage({ user: ownerUser }, { channelId: ch.interno, userId: ids.owner, text: 'uno más' });
  assert.equal((await so.emitAck('pin:toggle', { id: extra.id, pinned: true })).code, 'pin_limit_reached');
});

test('Más tarde: save, states, reminders (job), privacy of saved items', async () => {
  const msg = (await so.ok('message:send', { channelId: ch.acme, text: 'Revisar contrato' })).message;
  const s = await sg.ok('later:save', { messageId: msg.id });
  assert.equal(s.item.state, 'in_progress');
  assert.equal(s.counts.inProgress, 1);
  await sg.waitFor('later:item', (p) => p.item.messageId === msg.id);
  // not visible to others; others cannot touch it
  assert.equal((await so.ok('later:counts')).inProgress, 0);
  assert.equal((await so.emitAck('later:update', { id: s.item.id, state: 'completed' })).code, 'not_found');
  assert.equal((await so.emitAck('later:remove', { id: s.item.id })).code, 'not_found');
  // guest cannot save messages from channels it cannot read
  const pub = (await so.ok('message:send', { channelId: ch.general, text: 'secreto del equipo' })).message;
  assert.equal((await sg.emitAck('later:save', { messageId: pub.id })).code, 'not_found');
  // states
  const done = await sg.ok('later:update', { id: s.item.id, state: 'completed' });
  assert.equal(done.item.state, 'completed');
  assert.deepEqual(done.counts, { inProgress: 0, overdue: 0, archived: 0, completed: 1 });
  assert.equal((await sg.ok('later:list', { state: 'completed' })).items.length, 1);
  assert.equal((await sg.emitAck('later:update', { id: s.item.id, remindAt: Date.now() + 60000 })).code, 'invalid_state_transition');
  await sg.ok('later:update', { id: s.item.id, state: 'archived' });
  const back = await sg.ok('later:save', { messageId: msg.id });
  assert.equal(back.item.state, 'in_progress', 'saving again moves it back to En curso');
  // reminder validation + firing
  assert.equal((await sg.emitAck('later:update', { id: s.item.id, remindAt: Date.now() - 3600e3 })).code, 'invalid_reminder_time');
  await sg.ok('later:update', { id: s.item.id, remindAt: Date.now() + 1500 });
  const fired = await sg.waitFor('later:reminder', (p) => p.item.id === s.item.id, 9000);
  assert.equal(fired.item.overdue, true);
  assert.equal(fired.item.message.text, 'Revisar contrato');
  const cnt = await sg.ok('later:counts');
  assert.equal(cnt.overdue, 1);
  const l = await sg.ok('later:list', { state: 'in_progress' });
  assert.equal(l.items[0].id, s.item.id);
  // bootstrap decoration map
  const s3 = await connect(srv.base, guest.cookie); sockets.push(s3);
  assert.ok(s3.bootstrap.later.saved[msg.id]);
  assert.equal(s3.bootstrap.later.counts.overdue, 1);
  // a saved message becomes unavailable (no content leak) when access is lost
  const inside = (await so.ok('message:send', { channelId: ch.interno, text: 'nota privada interna' })).message;
  await so.ok('channel:add', { channelId: ch.interno, userIds: [ids.member] });
  const saved = await sm.ok('later:save', { messageId: inside.id });
  await sm.ok('channel:leave', { channelId: ch.interno });
  const ml = await sm.ok('later:list', { state: 'in_progress' });
  const gone = ml.items.find((i) => i.id === saved.item.id);
  assert.equal(gone.unavailable, 'no_access');
  assert.equal(gone.message, null);
  assert.ok(!JSON.stringify(gone).includes('nota privada'));
  // deleted message placeholder
  const del = (await sm.ok('message:send', { channelId: ch.acme, text: 'lo borro' })).message;
  await sm.ok('later:save', { messageId: del.id });
  await sm.ok('message:delete', { id: del.id });
  const dl = (await sm.ok('later:list', { state: 'in_progress' })).items.find((i) => i.messageId === del.id);
  assert.equal(dl.unavailable, 'deleted');
  // remove by message id + clear completed
  await sm.ok('later:remove', { messageId: del.id });
  assert.ok(!(await sm.ok('later:list', {})).items.some((i) => i.messageId === del.id));
  await sg.ok('later:update', { id: s.item.id, state: 'completed' });
  const cl = await sg.ok('later:clear-completed');
  assert.equal(cl.deleted, 1);
  assert.equal(cl.counts.completed, 0);
});

test('emoji preferences are per user and validated', async () => {
  const p = await sm.ok('emoji:prefs', { skinTone: 3, oneClick: { enabled: true, mode: 'custom', emoji: ['👍', ':tada:', '🚀'] } });
  assert.equal(p.skinTone, 3);
  assert.deepEqual(p.oneClick.emoji, ['👍', '🎉', '🚀']);
  assert.ok((await sm.emitAck('emoji:prefs', { skinTone: 9 })).error);
  assert.ok((await sm.emitAck('emoji:prefs', { oneClick: { emoji: ['x', 'y', 'z'] } })).error);
  assert.equal((await so.ok('emoji:list')).prefs.skinTone, 1, 'others unaffected');
});
