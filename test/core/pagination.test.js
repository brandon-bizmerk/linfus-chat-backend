// History pagination (before / after / around), thread replies and deleted messages in history.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace } = require('./helpers');

let srv; let so; let channelId; const all = [];

test.before(async () => {
  srv = await startServer({ label: 'pagination' });
  const owner = await setupWorkspace(srv.base);
  so = await connect(srv.base, owner.cookie);
  channelId = (await so.ok('channel:create', { name: 'historial' })).id;
  const first = await so.ok('history', { channelId });
  all.push(...first.messages); // "creó el canal"
  const user = await srv.ctx.access.getUserByEmail(owner.email); // bulk insert through the same pipeline (bypasses socket rate limits)
  for (let i = 1; i <= 120; i++) all.push(await srv.ctx.messages.createMessage({ user }, { channelId, text: `mensaje ${i}` }));
});
test.after(async () => { if (so) so.close(); if (srv) await srv.stop(); });

const texts = (msgs) => msgs.map((m) => m.text);

test('latest page, then older pages until the beginning', async () => {
  const p1 = await so.ok('history', { channelId });
  assert.equal(p1.messages.length, 50);
  assert.equal(p1.hasMore, true);
  assert.equal(p1.hasNewer, false);
  assert.equal(p1.messages.at(-1).text, 'mensaje 120');
  assert.equal(p1.messages[0].text, 'mensaje 71');
  const p2 = await so.ok('history', { channelId, before: p1.messages[0].id });
  assert.equal(p2.messages.at(-1).text, 'mensaje 70');
  assert.equal(p2.messages[0].text, 'mensaje 21');
  assert.equal(p2.hasNewer, true);
  const p3 = await so.ok('history', { channelId, before: p2.messages[0].id });
  assert.equal(p3.messages.length, 21);
  assert.equal(p3.hasMore, false);
  assert.ok(p3.messages[0].system);
  const seen = [...p3.messages, ...p2.messages, ...p1.messages].map((m) => m.id);
  assert.deepEqual(seen, all.map((m) => m.id), 'no gaps, no duplicates, oldest first');
});

test('around a message and after a message', async () => {
  const target = all.find((m) => m.text === 'mensaje 60');
  const a = await so.ok('history', { channelId, around: target.id, limit: 20 });
  assert.equal(a.messages.length, 20);
  assert.ok(a.messages.some((m) => m.id === target.id));
  assert.equal(a.messages[0].text, 'mensaje 50');
  assert.equal(a.hasMore, true);
  assert.equal(a.hasNewer, true);
  const af = await so.ok('history', { channelId, after: target.id, limit: 10 });
  assert.deepEqual(texts(af.messages), Array.from({ length: 10 }, (_, i) => `mensaje ${61 + i}`));
  assert.equal(af.hasNewer, true);
  assert.equal(af.hasMore, true);
  const tail = await so.ok('history', { channelId, after: all.at(-3).id });
  assert.deepEqual(texts(tail.messages), ['mensaje 119', 'mensaje 120']);
  assert.equal(tail.hasNewer, false);
  const byTime = await so.ok('history', { channelId, before: all.at(-1).at + 1, limit: 1 });
  assert.equal(byTime.messages[0].text, 'mensaje 120');
  const capped = await so.ok('history', { channelId, limit: 5000 });
  assert.equal(capped.messages.length, 121);
});

test('thread replies stay out of history unless also sent to the channel; deleted messages disappear', async () => {
  const parent = all.at(-1);
  await so.ok('message:send', { channelId, text: 'respuesta oculta', parentId: parent.id });
  await so.ok('message:send', { channelId, text: 'respuesta visible', parentId: parent.id, alsoInChannel: true });
  const del = await so.ok('message:send', { channelId, text: 'me borrarán' });
  await so.ok('message:delete', { id: del.message.id });
  const h = await so.ok('history', { channelId, limit: 5 });
  assert.deepEqual(texts(h.messages).slice(-2), ['mensaje 120', 'respuesta visible']);
  assert.equal(h.messages.find((m) => m.id === parent.id).replyCount, 2);
  const th = await so.ok('thread', { parentId: parent.id });
  assert.deepEqual(texts(th.replies), ['respuesta oculta', 'respuesta visible']);
  // deleting a parent that has replies keeps a placeholder
  await so.ok('message:delete', { id: parent.id });
  const h2 = await so.ok('history', { channelId, limit: 3 });
  const ph = h2.messages.find((m) => m.id === parent.id);
  assert.ok(ph && ph.deleted && ph.text === '' && ph.replyCount === 2);
  // replying to a deleted reply's parent still works, and nested threads are flattened
  const nested = await so.ok('message:send', { channelId, text: 'anidada', parentId: th.replies[0].id });
  assert.equal(nested.message.parentId, parent.id);
});
