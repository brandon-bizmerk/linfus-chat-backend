// Voice notes (WhatsApp): recorded in the composer and uploaded through the files upload path as a clip with
// clipType=voice. The server checks the real container (WebM / Ogg / MP4 audio), the duration (≤ the clip limit,
// 5 min max) and keeps a small waveform; everything else follows the files policy (size, guests, privacy).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, connect, setupWorkspace, invitePerson, me } = require('../core/helpers');

let srv; const sockets = [];
let owner; let member; let guest;
let so; let sm; let sg;
let general; let acme; let interno;

const sock = async (c) => { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; };

// Minimal containers: magic bytes + padding.
const WEBM = () => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(2000, 3)]);
const OGG = () => Buffer.concat([Buffer.from('OggS'), Buffer.alloc(2000, 3)]);
const M4A = () => Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A '), Buffer.alloc(2000, 3)]);

async function upload(c, channelId, { name = 'Nota de voz.webm', type = 'audio/webm', data = WEBM() } = {}, query = '') {
  const fd = new FormData();
  fd.append('files', new Blob([data], { type }), name);
  return c.req('POST', `/api/upload?channelId=${encodeURIComponent(channelId)}&kind=clip&clipType=voice${query}`, fd);
}

test.before(async () => {
  srv = await startServer({ label: 'voice' });
  owner = await setupWorkspace(srv.base);
  so = await sock(owner);
  general = so.bootstrap.channels.find((c) => c.name === 'general').id;
  acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  interno = (await so.ok('channel:create', { name: 'interno', isPrivate: true })).id;
  member = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [acme] });
  guest = await invitePerson(owner, { role: 'guest', channelIds: [acme], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  await me(guest);
  sm = await sock(member); sg = await sock(guest);
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });

test('voice note: upload + send, with duration, waveform and a normalized audio type', async () => {
  const r = await upload(member, acme, {}, '&durationMs=12500&waveform=0123456789987654321');
  assert.equal(r.status, 200, r.text);
  const f = r.body.files[0];
  assert.equal(f.subtype, 'clip');
  assert.equal(f.clipType, 'voice');
  assert.equal(f.durationMs, 12500);
  assert.equal(f.mime, 'audio/webm');
  assert.equal(f.waveform, '0123456789987654321');
  const { message } = await sm.ok('message:send', { channelId: acme, text: '', files: [f.id] });
  assert.equal(message.files[0].clipType, 'voice');
  assert.equal(message.files[0].waveform, '0123456789987654321');
  const seen = await sg.waitFor('message:new', (m) => m.id === message.id);
  assert.equal(seen.files[0].durationMs, 12500);
  const dl = await guest.get(`/files/${f.id}`);
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get('content-type'), 'audio/webm');

  // Ogg and MP4 (Safari) work too; the claimed type is replaced by the sniffed one
  const o = await upload(member, acme, { name: 'n.ogg', type: 'audio/ogg', data: OGG() }, '&durationMs=3000');
  assert.equal(o.status, 200, o.text);
  assert.equal(o.body.files[0].mime, 'audio/ogg');
  const a = await upload(member, acme, { name: 'n.m4a', type: 'video/mp4', data: M4A() }, '&durationMs=3000');
  assert.equal(a.status, 200, a.text);
  assert.equal(a.body.files[0].mime, 'audio/mp4');
});

test('server validation: real audio container, duration required and max 5 min, sane waveform', async () => {
  // a text file pretending to be audio
  const fake = await upload(member, acme, { name: 'x.webm', type: 'audio/webm', data: Buffer.from('hola, no soy audio') }, '&durationMs=2000');
  assert.equal(fake.status, 415);
  assert.equal(fake.body.code, 'file_type_not_allowed');
  // an HTML page with an audio type
  const html = await upload(member, acme, { name: 'x.webm', type: 'audio/webm', data: Buffer.from('<html><script>alert(1)</script></html>') }, '&durationMs=2000');
  assert.equal(html.status, 415);
  // no / zero duration
  assert.equal((await upload(member, acme, {}, '')).body.code, 'bad_duration');
  assert.equal((await upload(member, acme, {}, '&durationMs=0')).body.code, 'bad_duration');
  // over 5 minutes
  const long = await upload(member, acme, {}, '&durationMs=310000&waveform=1');
  assert.equal(long.status, 400);
  assert.equal(long.body.code, 'clip_too_long');
  // two files in one voice note
  const fd = new FormData();
  fd.append('files', new Blob([WEBM()], { type: 'audio/webm' }), 'a.webm');
  fd.append('files', new Blob([WEBM()], { type: 'audio/webm' }), 'b.webm');
  const two = await member.req('POST', `/api/upload?channelId=${acme}&kind=clip&clipType=voice&durationMs=1000`, fd);
  assert.equal(two.status, 400);
  // a waveform that isn't digits is dropped, never stored
  const w = await upload(member, acme, {}, `&durationMs=1000&waveform=${encodeURIComponent('<b>1</b>')}`);
  assert.equal(w.status, 200);
  assert.equal(w.body.files[0].waveform, null);
  const big = await upload(member, acme, {}, `&durationMs=1000&waveform=${'9'.repeat(500)}`);
  assert.equal(big.body.files[0].waveform.length, 64);
});

test('policy reuse: size limit, disabled clips, guest uploads off, conversations the person is not in', async () => {
  await owner.req('PUT', '/api/files/settings', { maxMb: 1 });
  const big = await upload(member, acme, { data: Buffer.concat([WEBM(), Buffer.alloc(1.5 * 1024 * 1024, 1)]) }, '&durationMs=2000');
  assert.equal(big.status, 413);
  await owner.req('PUT', '/api/files/settings', { maxMb: 50 });

  await owner.req('PUT', '/api/files/settings', { clipsEnabled: false });
  assert.equal((await upload(member, acme, {}, '&durationMs=2000')).status, 403);
  await owner.req('PUT', '/api/files/settings', { clipsEnabled: true });

  // guests: allowed in their channel, never elsewhere
  assert.equal((await upload(guest, acme, {}, '&durationMs=2000')).status, 200);
  assert.notEqual((await upload(guest, interno, {}, '&durationMs=2000')).status, 200);
  assert.notEqual((await upload(guest, general, {}, '&durationMs=2000')).status, 200);
  await owner.req('PUT', '/api/files/settings', { guestsCanUpload: false });
  assert.equal((await upload(guest, acme, {}, '&durationMs=2000')).status, 403);
  await owner.req('PUT', '/api/files/settings', { guestsCanUpload: true });
  // members cannot drop voice notes into private conversations they're not in
  assert.notEqual((await upload(member, interno, {}, '&durationMs=2000')).status, 200);
});
