// 06 Files: uploads, delivery (Range, safe headers), privacy (guests / private channels / unsent uploads), policy,
// snippets, clips, sharing, details, listing, deletion (tombstones + cascade), avatars and storage usage.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, Client, connect, setupWorkspace, invitePerson, me, sleep } = require('../core/helpers');

let srv; const sockets = [];
let owner; let member; let member2; let guest; let so; let sm; let sm2; let sg;
let ownerMe; let memberMe; let guestMe; let general; let acme; let interno;

test.before(async () => {
  srv = await startServer({ label: 'files' });
  owner = await setupWorkspace(srv.base);
  ownerMe = await me(owner);
  so = await sock(owner);
  general = so.bootstrap.channels.find((c) => c.name === 'general');
  acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).channel;
  interno = (await so.ok('channel:create', { name: 'interno', isPrivate: true })).channel;
  member = await invitePerson(owner, { name: 'Mario', email: 'mario@bizmerk.co' });
  member2 = await invitePerson(owner, { name: 'Lucía', email: 'lucia@bizmerk.co' });
  guest = await invitePerson(owner, { role: 'guest', channelIds: [acme.id], company: 'ACME', name: 'Carla', email: 'carla@acme.com' });
  memberMe = await me(member);
  guestMe = await me(guest);
  sm = await sock(member);
  sm2 = await sock(member2);
  sg = await sock(guest);
  await so.ok('channel:add', { channelId: acme.id, userIds: [memberMe.id] });
});
test.after(async () => { sockets.forEach((s) => s.close()); await srv.stop(); });
async function sock(c) { const s = await connect(srv.base, c.cookie); sockets.push(s); return s; }

// PNG header with the given dimensions (enough for type sniffing + size reading).
function png(w = 640, h = 480, extra = 200) {
  const b = Buffer.alloc(33 + extra, 7);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).copy(b, 0);
  b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
  return b;
}
async function upload(c, channelId, parts, query = '') {
  const fd = new FormData();
  for (const p of [].concat(parts)) fd.append('files', new Blob([p.data], { type: p.type || 'application/octet-stream' }), p.name);
  return c.req('POST', `/api/upload?channelId=${encodeURIComponent(channelId)}${query}`, fd);
}
async function uploadOk(c, channelId, part, query) {
  const r = await upload(c, channelId, part, query);
  assert.equal(r.status, 200, r.text);
  return r.body.files[0];
}
async function post(s, channelId, fileIds, text = '') {
  return (await s.ok('message:send', { channelId, text, files: fileIds })).message;
}

test('image upload: dimensions, message attachment, inline delivery with safe headers', async () => {
  const f = await uploadOk(owner, general.id, { name: 'Foto oficina.png', type: 'image/png', data: png(640, 480) });
  assert.equal(f.mime, 'image/png');
  assert.equal(f.width, 640);
  assert.equal(f.height, 480);
  const m = await post(so, general.id, [f.id], 'Mira la oficina');
  assert.equal(m.files.length, 1);
  assert.equal(m.files[0].id, f.id);
  assert.equal(m.files[0].width, 640);
  assert.equal(m.files[0].uploaderId, ownerMe.id);
  const got = await sm.waitFor('message:new', (x) => x.id === m.id);
  assert.equal(got.files[0].name, 'Foto oficina.png');

  const r = await member.get(`/files/${f.id}`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.match(r.headers.get('content-disposition'), /^inline; filename="Foto oficina.png"; filename\*=UTF-8''Foto%20oficina\.png$/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.match(r.headers.get('content-security-policy'), /sandbox/);
  assert.equal(r.headers.get('accept-ranges'), 'bytes');
  const dl = await member.get(`/files/${f.id}?dl=1`);
  assert.match(dl.headers.get('content-disposition'), /^attachment;/);

  // Range + conditional requests
  const part = await member.get(`/files/${f.id}`, { range: 'bytes=0-7' });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 0-7/${png().length}`);
  assert.equal(part.headers.get('content-length'), '8');
  const tail = await member.get(`/files/${f.id}`, { range: 'bytes=-10' });
  assert.equal(tail.status, 206);
  assert.equal(tail.headers.get('content-length'), '10');
  const bad = await member.get(`/files/${f.id}`, { range: 'bytes=99999-' });
  assert.equal(bad.status, 416);
  const cached = await member.get(`/files/${f.id}`, { 'if-none-match': r.headers.get('etag') });
  assert.equal(cached.status, 304);
  const head = await member.req('HEAD', `/files/${f.id}`);
  assert.equal(head.status, 200);
  assert.equal(head.text, '');

  // privacy
  assert.equal((await new Client(srv.base).get(`/files/${f.id}`)).status, 401);
  assert.equal((await guest.get(`/files/${f.id}`)).status, 404, 'guest never reads #general files');
  assert.equal((await guest.get(`/api/files/${f.id}`)).status, 404);
});

test('active content is never served inline (HTML, SVG, fake images)', async () => {
  const html = await uploadOk(owner, general.id, { name: 'ataque.html', type: 'text/html', data: Buffer.from('<script>alert(1)</script>') });
  const svg = await uploadOk(owner, general.id, { name: 'logo.svg', type: 'image/svg+xml', data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>') });
  const fake = await uploadOk(owner, general.id, { name: 'foto.png', type: 'image/png', data: Buffer.from('<html><script>alert(1)</script></html>') });
  await post(so, general.id, [html.id, svg.id, fake.id]);
  for (const f of [html, svg, fake]) {
    const r = await member.get(`/files/${f.id}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'application/octet-stream', f.name);
    assert.match(r.headers.get('content-disposition'), /^attachment;/, f.name);
    assert.match(r.headers.get('content-security-policy'), /sandbox/);
  }
  assert.equal(fake.mime, 'application/octet-stream', 'claimed image that is not one is not trusted');
  // raw text view is text/plain, sandboxed
  const raw = await member.get(`/files/${html.id}?raw=1`);
  assert.equal(raw.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.match(raw.headers.get('content-security-policy'), /sandbox/);
});

test('PDF is inline, frameable by the app only (viewer iframe)', async () => {
  const pdf = await uploadOk(owner, general.id, { name: 'Contrato.pdf', type: 'application/pdf', data: Buffer.from('%PDF-1.4\n%fake\n') });
  await post(so, general.id, [pdf.id]);
  const r = await member.get(`/files/${pdf.id}`);
  assert.equal(r.headers.get('content-type'), 'application/pdf');
  assert.match(r.headers.get('content-disposition'), /^inline;/);
  assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'self'/);
  assert.doesNotMatch(r.headers.get('content-security-policy'), /sandbox/);
});

test('unsent uploads are private to the uploader and can be cancelled', async () => {
  const f = await uploadOk(member, general.id, { name: 'borrador.txt', type: 'text/plain', data: Buffer.from('hola') });
  assert.equal((await member.get(`/files/${f.id}`)).status, 200);
  assert.equal((await owner.get(`/files/${f.id}`)).status, 404, 'others cannot read a file that was never sent');
  // someone else cannot attach it
  const steal = await so.emitAck('message:send', { channelId: general.id, text: 'x', files: [f.id] });
  assert.ok(steal.error);
  const del = await member.req('DELETE', `/api/files/${f.id}`);
  assert.equal(del.status, 200);
  assert.equal((await member.get(`/files/${f.id}`)).status, 404);
});

test('upload authorization: membership, private channels, guests, archived, admin-only posting', async () => {
  // member is not in #interno
  assert.equal((await upload(member, interno.id, { name: 'a.txt', data: Buffer.from('a') })).status, 403);
  // guest only in their channel
  assert.equal((await upload(guest, general.id, { name: 'a.txt', data: Buffer.from('a') })).status, 403);
  const gf = await uploadOk(guest, acme.id, { name: 'propuesta.txt', type: 'text/plain', data: Buffer.from('Propuesta ACME') });
  // a file uploaded to one conversation cannot be posted into another
  const cross = await sg.emitAck('message:send', { channelId: general.id, files: [gf.id] });
  assert.ok(cross.error);
  await post(sg, acme.id, [gf.id]);
  // admin-only posting
  await srv.ctx.db.run("UPDATE channels SET posting_policy = 'admins' WHERE id = ?", [general.id]);
  const r = await upload(member, general.id, { name: 'a.txt', data: Buffer.from('a') });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'posting_restricted');
  assert.equal((await upload(member, general.id, { name: 'a.txt', data: Buffer.from('a') }, '&parentId=msg_x')).status, 200, 'thread replies are allowed');
  await srv.ctx.db.run("UPDATE channels SET posting_policy = 'all' WHERE id = ?", [general.id]);
  // archived
  const old = (await so.ok('channel:create', { name: 'viejo' })).channel;
  await so.ok('channel:update', { channelId: old.id, archived: true });
  const ar = await upload(owner, old.id, { name: 'a.txt', data: Buffer.from('a') });
  assert.equal(ar.status, 403);
});

test('workspace policy: size limit, blocked types, guest uploads, admin only settings', async () => {
  assert.equal((await member.req('PUT', '/api/files/settings', { maxMb: 1 })).status, 403);
  const pol = await owner.req('PUT', '/api/files/settings', { maxMb: 1, mode: 'block', exts: ['.EXE', 'bat'] });
  assert.equal(pol.status, 200, pol.text);
  assert.equal(pol.body.maxMb, 1);
  assert.deepEqual(pol.body.exts, ['exe', 'bat']);
  const big = await upload(member, general.id, { name: 'grande.bin', data: Buffer.alloc(1024 * 1024 + 10) });
  assert.equal(big.status, 413);
  assert.match(big.body.error, /límite de 1 MB/);
  const exe = await upload(member, general.id, { name: 'setup.exe', data: Buffer.from('MZ') });
  assert.equal(exe.status, 415);
  assert.match(exe.body.error, /\.exe no están permitidos/);
  const empty = await upload(member, general.id, { name: 'vacio.txt', data: Buffer.alloc(0) });
  assert.equal(empty.status, 400);
  // guests
  await owner.req('PUT', '/api/files/settings', { guestsCanUpload: false });
  const gp = await guest.get('/api/files/policy');
  assert.equal(gp.body.canUpload, false);
  assert.equal(gp.body.quotaGb, undefined, 'quota is not exposed to non-admins');
  const g = await upload(guest, acme.id, { name: 'a.txt', data: Buffer.from('a') });
  assert.equal(g.status, 403);
  // quota: owner only
  const admin = await invitePerson(owner, { role: 'member', name: 'Ada', email: 'ada@bizmerk.co' });
  await srv.ctx.db.run("UPDATE users SET role = 'admin' WHERE email = 'ada@bizmerk.co'");
  assert.equal((await admin.req('PUT', '/api/files/settings', { quotaGb: 5 })).status, 403);
  assert.equal((await admin.req('PUT', '/api/files/settings', { maxMb: 20 })).status, 200);
  // allow-list
  await owner.req('PUT', '/api/files/settings', { mode: 'allow', exts: ['pdf'] });
  assert.equal((await upload(member, general.id, { name: 'nota.txt', data: Buffer.from('x') })).status, 415);
  // the limit cannot exceed the server ceiling
  const ceiling = (await owner.get('/api/files/policy')).body.instanceMaxMb;
  assert.equal((await owner.req('PUT', '/api/files/settings', { maxMb: ceiling + 1 })).status, 400);
  const back = await owner.req('PUT', '/api/files/settings', { maxMb: ceiling, mode: 'all', exts: [], guestsCanUpload: true });
  assert.equal(back.status, 200, back.text);
  assert.equal(so.events.some((e) => e.ev === 'files:policy'), true);
  assert.equal(so.events.some((e) => e.ev === 'workspace:policies'), true, 'admin clients learn the new size / types');
});

test('one source of truth: the admin workspace file rules drive uploads and the files policy', async () => {
  const r = await owner.req('PATCH', '/api/admin/settings', { policies: { files: { maxMb: 2, mode: 'block', extensions: ['zip'] } } });
  assert.equal(r.status, 200, r.text);
  const p = (await member.get('/api/files/policy')).body;
  assert.equal(p.maxMb, 2);
  assert.equal(p.mode, 'block');
  assert.deepEqual(p.exts, ['zip']);
  assert.equal((await upload(member, general.id, { name: 'fotos.zip', data: Buffer.from('PK') })).status, 415);
  assert.equal((await upload(member, general.id, { name: 'grande.bin', data: Buffer.alloc(2 * 1024 * 1024 + 10) })).status, 413);
  // and 06 settings write back to the admin policies
  await owner.req('PUT', '/api/files/settings', { maxMb: 3, mode: 'all', exts: [] });
  const adm = (await owner.get('/api/admin/settings')).body;
  assert.equal(adm.policies.files.maxMb, 3);
  assert.equal(adm.policies.files.mode, 'all');
  const ceiling = (await owner.get('/api/files/policy')).body.instanceMaxMb;
  await owner.req('PUT', '/api/files/settings', { maxMb: ceiling });
});

test('snippets: create, render data, read content, edit (uploader only), raw view', async () => {
  const code = 'def hola():\n    print("hola")\n\nfor i in range(3):\n    hola()\n# fin\nx = 1\n';
  const r = await member.post('/api/files/snippets', { channelId: general.id, title: 'Saludo', language: 'python', content: code });
  assert.equal(r.status, 200, r.text);
  const f = r.body.file;
  assert.equal(f.subtype, 'snippet');
  assert.equal(f.language, 'python');
  assert.equal(f.name, 'Saludo.py');
  assert.equal(f.lineCount, 7);
  assert.equal(f.preview.split('\n').length, 5);
  const m = await post(sm, general.id, [f.id]);
  assert.equal(m.files[0].subtype, 'snippet');
  assert.equal(m.files[0].title, 'Saludo');
  const c = await owner.get(`/api/files/${f.id}/content`);
  assert.equal(c.body.text, code);
  assert.equal(c.body.language, 'python');
  assert.equal((await owner.req('PUT', `/api/files/${f.id}/snippet`, { content: 'hack' })).status, 403);
  const empty = await member.post('/api/files/snippets', { channelId: general.id, content: '   ' });
  assert.equal(empty.status, 400);
  // edit
  const e = await member.req('PUT', `/api/files/${f.id}/snippet`, { title: 'Saludo v2', language: 'javascript', content: 'console.log(1)\n' });
  assert.equal(e.status, 200, e.text);
  const upd = await so.waitFor('message:updated', (x) => x.id === m.id && x.files[0].title === 'Saludo v2');
  assert.equal(upd.files[0].language, 'javascript');
  assert.equal((await owner.get(`/api/files/${f.id}/content`)).body.text, 'console.log(1)\n');
  const raw = await owner.get(`/files/${f.id}?raw=1`);
  assert.equal(raw.text, 'console.log(1)\n');
  // multipart snippet near 1 MB (past the JSON body limit)
  const big = 'a'.repeat(1000 * 1000);
  const fd = new FormData();
  fd.append('content', new Blob([big], { type: 'text/plain' }), 'snippet.txt');
  const mp = await member.req('POST', `/api/files/snippets?channelId=${general.id}&title=Grande&language=plaintext`, fd);
  assert.equal(mp.status, 200, mp.text);
  assert.equal(mp.body.file.size, big.length);
  const fd2 = new FormData();
  fd2.append('content', new Blob(['a'.repeat(1024 * 1024 + 10)]), 'snippet.txt');
  assert.equal((await member.req('POST', `/api/files/snippets?channelId=${general.id}`, fd2)).status, 413);
  // text file previews on upload
  const t = await uploadOk(member, general.id, { name: 'app.js', type: 'text/javascript', data: Buffer.from('const a = 1;\nconst b = 2;\n') });
  assert.equal(t.language, 'javascript');
  assert.equal(t.lineCount, 2);
});

test('clips: audio/video with duration, limits and disabled clips', async () => {
  const a = await uploadOk(member, general.id, { name: 'Clip de audio.webm', type: 'audio/webm', data: Buffer.alloc(3000, 1) }, '&kind=clip&clipType=audio&durationMs=42000');
  assert.equal(a.subtype, 'clip');
  assert.equal(a.clipType, 'audio');
  assert.equal(a.durationMs, 42000);
  const v = await uploadOk(member, general.id, { name: 'Pantalla.webm', type: 'video/webm', data: Buffer.alloc(3000, 1) }, '&kind=clip&clipType=screen&durationMs=5000');
  assert.equal(v.clipType, 'screen');
  const m = await post(sm, general.id, [a.id, v.id]);
  assert.equal(m.files[0].durationMs, 42000);
  const vr = await member.get(`/files/${v.id}`);
  assert.equal(vr.headers.get('content-type'), 'video/webm');
  assert.match(vr.headers.get('content-disposition'), /^inline/);
  const long = await upload(member, general.id, { name: 'largo.webm', type: 'audio/webm', data: Buffer.alloc(100, 1) }, '&kind=clip&durationMs=400000');
  assert.equal(long.status, 400);
  const notMedia = await upload(member, general.id, { name: 'x.txt', type: 'text/plain', data: Buffer.from('x') }, '&kind=clip');
  assert.equal(notMedia.status, 415);
  await owner.req('PUT', '/api/files/settings', { clipsEnabled: false });
  assert.equal((await upload(member, general.id, { name: 'c.webm', type: 'audio/webm', data: Buffer.alloc(10, 1) }, '&kind=clip')).status, 403);
  await owner.req('PUT', '/api/files/settings', { clipsEnabled: true });
});

test('share to another conversation: guests only ever see the share in their channel', async () => {
  const f = await uploadOk(owner, general.id, { name: 'Plan.pdf', type: 'application/pdf', data: Buffer.from('%PDF-1.4 plan') });
  const orig = await post(so, general.id, [f.id], 'Plan interno');
  // member shares it into the client channel
  const r = await member.post(`/api/files/${f.id}/share`, { channelId: acme.id, text: 'Les comparto el plan' });
  assert.equal(r.status, 200, r.text);
  const copyId = r.body.fileId;
  assert.notEqual(copyId, f.id);
  const gm = await sg.waitFor('message:new', (x) => x.id === r.body.message.id);
  assert.equal(gm.files[0].id, copyId);
  assert.equal(gm.files[0].uploaderId, ownerMe.id, 'shared file keeps its original uploader');
  assert.equal(gm.text, 'Les comparto el plan');
  assert.equal((await guest.get(`/files/${copyId}`)).status, 200);
  assert.equal((await guest.get(`/files/${f.id}`)).status, 404);
  // details: guest only sees the share in their channel
  const gd = await guest.get(`/api/files/${copyId}`);
  assert.equal(gd.status, 200);
  assert.deepEqual(gd.body.shares.map((s) => s.channelId), [acme.id]);
  assert.equal(gd.body.canDelete, false);
  const od = await owner.get(`/api/files/${f.id}`);
  assert.deepEqual(od.body.shares.map((s) => s.channelId).sort(), [general.id, acme.id].sort());
  assert.equal(od.body.canDelete, true);
  assert.equal(od.body.canEdit, true);
  // guests cannot share files they cannot read, nor into channels they are not in
  assert.equal((await guest.post(`/api/files/${f.id}/share`, { channelId: acme.id })).status, 404);
  assert.equal((await guest.post(`/api/files/${copyId}/share`, { channelId: general.id })).status, 403);
  // member cannot share into a private channel they are not in
  assert.equal((await member.post(`/api/files/${f.id}/share`, { channelId: interno.id })).status, 403);
  // listing dedupes shares; guest list only has their channel's files
  const ol = await owner.get(`/api/files?q=${encodeURIComponent('Plan.pdf')}`);
  assert.equal(ol.body.files.length, 1);
  const gl = await guest.get('/api/files');
  assert.ok(gl.body.files.length >= 1);
  assert.ok(gl.body.files.every((x) => x.channelId === acme.id), 'guest listing never leaks other channels');
  assert.equal((await guest.get(`/api/files?channelId=${general.id}`)).status, 404);
  assert.equal((await member.get(`/api/files?channelId=${interno.id}`)).status, 404);
  // edit details propagates to all shares
  const e = await owner.req('PATCH', `/api/files/${f.id}`, { title: 'Plan 2027', altText: '' });
  assert.equal(e.status, 200);
  await sg.waitFor('message:updated', (x) => x.id === gm.id && x.files[0].title === 'Plan 2027');
  assert.equal((await member.req('PATCH', `/api/files/${f.id}`, { title: 'x' })).status, 403);
  return orig;
});

test('delete file: uploader or admin, tombstones everywhere, shares removed', async () => {
  const f = await uploadOk(member, general.id, { name: 'informe.txt', type: 'text/plain', data: Buffer.from('informe') });
  const m = await post(sm, general.id, [f.id], 'El informe');
  const sh = await member.post(`/api/files/${f.id}/share`, { channelId: acme.id });
  assert.equal((await member2.req('DELETE', `/api/files/${f.id}`)).status, 403, 'other members cannot delete');
  assert.equal((await guest.req('DELETE', `/api/files/${f.id}`)).status, 404, 'guest cannot even see the original');
  const d = await member.req('DELETE', `/api/files/${f.id}`);
  assert.equal(d.status, 200, d.text);
  assert.equal(d.body.deleted, 2);
  const u1 = await so.waitFor('message:updated', (x) => x.id === m.id && x.files[0].deleted);
  assert.deepEqual(u1.files[0], { id: f.id, deleted: true });
  assert.equal(u1.text, 'El informe', 'message text is kept');
  await sg.waitFor('message:updated', (x) => x.id === sh.body.message.id && x.files[0].deleted);
  assert.equal((await member.get(`/files/${f.id}`)).status, 404);
  assert.equal((await guest.get(`/files/${sh.body.fileId}`)).status, 404);
  const h = await sm.ok('history', { channelId: general.id });
  const hm = h.messages.find((x) => x.id === m.id);
  assert.deepEqual(hm.files, [{ id: f.id, deleted: true }]);

  // admin deletes someone else's file in a public channel
  const f2 = await uploadOk(member, general.id, { name: 'otro.txt', type: 'text/plain', data: Buffer.from('otro') });
  await post(sm, general.id, [f2.id]);
  assert.equal((await owner.req('DELETE', `/api/files/${f2.id}`)).status, 200);
  const audit = await srv.ctx.db.get("SELECT * FROM audit_log WHERE action = 'file.deleted' ORDER BY created_at DESC LIMIT 1");
  assert.ok(audit && audit.meta.includes(f2.id));
});

test('deleting the upload message deletes its shares too', async () => {
  const f = await uploadOk(member, general.id, { name: 'cascada.txt', type: 'text/plain', data: Buffer.from('c') });
  const m = await post(sm, general.id, [f.id]);
  const sh = await member2.post(`/api/files/${f.id}/share`, { channelId: general.id, text: 'reenvío' });
  assert.equal(sh.status, 200);
  await sm.ok('message:delete', { id: m.id });
  await so.waitFor('message:updated', (x) => x.id === sh.body.message.id && x.files[0] && x.files[0].deleted);
  assert.equal((await owner.get(`/files/${sh.body.fileId}`)).status, 404);
});

test('files listing: filters, sort, pagination, conversation tab', async () => {
  const a = await uploadOk(member2, general.id, { name: 'zeta.png', type: 'image/png', data: png(10, 10) });
  const b = await uploadOk(member2, general.id, { name: 'alfa.mp3', type: 'audio/mpeg', data: Buffer.alloc(5000, 2) });
  await post(sm2, general.id, [a.id, b.id]);
  const imgs = await member.get('/api/files?type=images');
  assert.ok(imgs.body.files.every((x) => x.mime.startsWith('image/')));
  assert.ok(imgs.body.files.some((x) => x.id === a.id));
  const aud = await member.get('/api/files?type=audio,clips');
  assert.ok(aud.body.files.some((x) => x.id === b.id));
  const lucia = (await me(member2)).id;
  const byUser = await member.get(`/api/files?userId=${lucia}`);
  assert.ok(byUser.body.files.length >= 2 && byUser.body.files.every((x) => x.userId === lucia));
  const byName = await member.get(`/api/files?userId=${lucia}&sort=name`);
  assert.equal(byName.body.files[0].name, 'alfa.mp3');
  const largest = await member.get(`/api/files?userId=${lucia}&sort=largest`);
  assert.ok(largest.body.files[0].size >= largest.body.files[1].size);
  const page = await member.get('/api/files?limit=2');
  assert.equal(page.body.files.length, 2);
  assert.equal(page.body.hasMore, true);
  const page2 = await member.get(`/api/files?limit=2&offset=${page.body.nextOffset}`);
  assert.notEqual(page2.body.files[0].id, page.body.files[0].id);
  const tab = await member.get(`/api/files?channelId=${general.id}`);
  assert.ok(tab.body.files.every((x) => x.channelId === general.id));
  const pct = await member.get('/api/files?q=%25');
  assert.equal(pct.status, 200);
  // private channel files never show to non-members
  const secret = await uploadOk(owner, interno.id, { name: 'secreto.png', type: 'image/png', data: png(5, 5) });
  await post(so, interno.id, [secret.id]);
  const ml = await member.get('/api/files?q=secreto');
  assert.equal(ml.body.files.length, 0);
  assert.equal((await member.get(`/api/files/${secret.id}`)).status, 404);
  assert.equal((await member.post(`/api/files/${secret.id}/share`, { channelId: general.id })).status, 404);
});

test('avatars: upload, visible where the user is visible, replace and remove', async () => {
  const fd = new FormData();
  fd.append('file', new Blob([png(256, 256)], { type: 'image/png' }), 'yo.png');
  const r = await member2.req('POST', '/api/me/avatar', fd);
  assert.equal(r.status, 200, r.text);
  const url = r.body.avatarUrl;
  assert.match(url, /^\/files\/fil_/);
  const upd = await so.waitFor('user:updated', (u) => u.email === 'lucia@bizmerk.co' && u.avatarUrl === url);
  assert.ok(upd);
  assert.equal((await owner.get(url)).status, 200);
  assert.equal((await guest.get(url)).status, 404, 'guest does not share a channel with Lucía');
  const bad = new FormData();
  bad.append('file', new Blob(['<svg/>'], { type: 'image/svg+xml' }), 'x.svg');
  assert.equal((await member2.req('POST', '/api/me/avatar', bad)).status, 415);
  const fd2 = new FormData();
  fd2.append('file', new Blob([png(128, 128)], { type: 'image/png' }), 'yo2.png');
  const r2 = await member2.req('POST', '/api/me/avatar', fd2);
  assert.equal(r2.status, 200);
  assert.equal((await owner.get(url)).status, 404, 'previous avatar removed');
  const del = await member2.req('DELETE', '/api/me/avatar');
  assert.equal(del.status, 200);
  assert.equal((await me(member2)).avatarUrl, null);
});

test('storage usage: admins only, private conversations aggregated', async () => {
  assert.equal((await member.get('/api/files/storage')).status, 403);
  assert.equal((await guest.get('/api/files/storage')).status, 403);
  // a DM between two members with a file: the owner is not in it
  const dm = await sm.ok('dm:open', { userIds: [(await me(member2)).id] });
  const dmId = dm.channel ? dm.channel.id : dm.id;
  const f = await uploadOk(member, dmId, { name: 'privado.png', type: 'image/png', data: png(4, 4, 50000) });
  await post(sm, dmId, [f.id]);
  const s = await owner.get('/api/files/storage');
  assert.equal(s.status, 200);
  assert.ok(s.body.usedBytes > 50000);
  assert.ok(s.body.byType.some((t) => t.type === 'images'));
  assert.ok(!s.body.topChannels.some((c) => c.channelId === dmId), 'DM the admin is not in is never named');
  assert.ok(s.body.topChannels.some((c) => c.private));
  assert.ok(!s.body.largest.some((x) => x.id === f.id), 'largest files only lists files the admin can read');
  await sleep(10);
});

test('legacy rows are backfilled (sniffed type + dimensions)', async () => {
  const { ctx } = srv;
  const disk = require('crypto').randomBytes(16).toString('hex');
  require('fs').writeFileSync(ctx.storage.pathOf(disk), png(300, 200));
  await ctx.db.run(`INSERT INTO files (id, channel_id, message_id, user_id, kind, name, size, mime, disk, created_at) VALUES ('fil_legacy1', ?, NULL, ?, 'file', 'vieja.png', 233, 'image/png', ?, ?)`,
    [general.id, ownerMe.id, disk, Date.now()]);
  const svc = require('../../src/features/files/service');
  await svc.backfill();
  const row = await ctx.db.get("SELECT * FROM files WHERE id = 'fil_legacy1'");
  assert.equal(row.width, 300);
  assert.equal(row.height, 200);
  assert.equal(row.checked, 1);
});
