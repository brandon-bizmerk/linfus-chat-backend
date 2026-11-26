// Reply with quote ("Responder", WhatsApp): message:send {quoteId} shows a snippet of the original above the new
// message. Only messages of the same conversation can be quoted, so a quote never shows content from a conversation
// the reader can't access (guests included). The snippet follows edits / deletion of the original.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');

let srv; const sockets = [];
let owner; let ana; let carla;
let so; let sa; let sg;
const ids = {}; const ch = {};

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };

test.before(async () => {
  srv = await startServer({ label: 'quotes' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  ch.general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  ch.acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  ch.interno = (await so.ok('channel:create', { name: 'interno', isPrivate: true })).id;
  ana = await invitePerson(owner, { name: 'Ana', email: 'ana@b.co', channelIds: [ch.acme, ch.interno] });
  carla = await invitePerson(owner, { role: 'guest', channelIds: [ch.acme], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  for (const [k, c] of Object.entries({ owner, ana, carla })) ids[k] = (await me(c)).id;
  sa = await sock(ana); sg = await sock(carla);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('quoting a message of the same conversation embeds a live snippet', async () => {
  const orig = (await sg.ok('message:send', { channelId: ch.acme, text: '¿Cuándo llega el pedido?' })).message;
  const r = await so.ok('message:send', { channelId: ch.acme, text: 'El martes', quoteId: orig.id });
  assert.equal(r.message.quote.id, orig.id, 'the ack carries the quote');
  const upd = await sg.waitFor('message:updated', (m) => m.id === r.message.id && m.quote);
  assert.equal(upd.quote.id, orig.id);
  assert.equal(upd.quote.userId, ids.carla);
  assert.equal(upd.quote.text, '¿Cuándo llega el pedido?');
  assert.equal(upd.quote.deleted, false);
  // history carries it too
  const h = await sg.ok('history', { channelId: ch.acme });
  assert.equal(h.messages.find((m) => m.id === r.message.id).quote.id, orig.id);

  // edits of the original refresh the quoting message
  await sg.ok('message:edit', { id: orig.id, text: '¿Cuándo llega el pedido 42?' });
  const ed = await sa.waitFor('message:updated', (m) => m.id === r.message.id && m.quote && /42/.test(m.quote.text));
  assert.ok(ed.quote.edited);
  // deletion leaves a tombstone, never the old text
  await sg.ok('message:delete', { id: orig.id });
  const del = await sa.waitFor('message:updated', (m) => m.id === r.message.id && m.quote && m.quote.deleted);
  assert.equal(del.quote.text, '');
});

test('privacy: messages of other conversations can never be quoted', async () => {
  const secret = (await so.ok('message:send', { channelId: ch.interno, text: 'Margen interno 40%' })).message;
  // owner and Ana can read #interno, but the quote would show it to the guest in #cliente-acme
  for (const s of [so, sa]) {
    const r = await s.emitAck('message:send', { channelId: ch.acme, text: 'mira', quoteId: secret.id });
    assert.equal(r.code, 'bad_quote');
  }
  // a guest probing ids from conversations they can't see gets the same answer
  const r2 = await sg.emitAck('message:send', { channelId: ch.acme, text: 'x', quoteId: secret.id });
  assert.equal(r2.code, 'bad_quote');
  const h = await sg.ok('history', { channelId: ch.acme });
  assert.ok(!JSON.stringify(h).includes('Margen interno'));
  // unknown / system messages
  assert.equal((await so.emitAck('message:send', { channelId: ch.acme, text: 'x', quoteId: 'msg_nope' })).code, 'bad_quote');
  const sys = await srv.ctx.db.get("SELECT id FROM messages WHERE channel_id = ? AND system = 1 LIMIT 1", [ch.acme]);
  assert.equal((await so.emitAck('message:send', { channelId: ch.acme, text: 'x', quoteId: sys.id })).code, 'bad_quote');
});

test('a view never exposes a quote from another conversation, even if one was stored', async () => {
  const secret = (await so.ok('message:send', { channelId: ch.interno, text: 'Solo interno' })).message;
  const m = (await so.ok('message:send', { channelId: ch.acme, text: 'Hola' })).message;
  await srv.ctx.db.run('INSERT INTO message_quotes (message_id, quoted_id, created_at) VALUES (?, ?, ?)', [m.id, secret.id, Date.now()]);
  const h = await sg.ok('history', { channelId: ch.acme });
  const v = h.messages.find((x) => x.id === m.id);
  assert.equal(v.quote, undefined);
  assert.ok(!JSON.stringify(h).includes('Solo interno'));
  await sleep(10);
});
