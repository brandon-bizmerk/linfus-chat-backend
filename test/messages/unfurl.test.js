// Link previews: SSRF protection (unit) + end-to-end unfurl flow with access-checked image proxy.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const unfurl = require('../../src/features/messages/unfurl');
const { startServer, connect, setupWorkspace, invitePerson, Client } = require('../core/helpers');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAYAAAC56t6BAAAAEklEQVR42mP8z8DwnwEJMCJzAFBnBAJdnYvPAAAAAElFTkSuQmCC', 'base64');
const DEFAULT_POLICY = { ...unfurl.policy };
const resetPolicy = () => Object.assign(unfurl.policy, DEFAULT_POLICY, { allowAnyPort: false, allowAnyHost: false });

function fixture(routes) {
  const srv = http.createServer((req, res) => {
    const r = routes[req.url.split('?')[0]];
    if (!r) { res.writeHead(404); return res.end(); }
    r(req, res);
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }) })));
}

test('IP policy blocks private, loopback, link-local, metadata, CGNAT, multicast and mapped addresses', () => {
  const bad = ['127.0.0.1', '127.8.8.8', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.10', '169.254.169.254', '100.64.0.1',
    '100.100.100.100', '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1', '192.0.2.5', '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '64:ff9b::a00:1', 'ff02::1', '2001:db8::1', 'not-an-ip', ''];
  for (const a of bad) assert.equal(unfurl.isPublicIp(a), false, a);
  for (const a of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111', '172.32.0.1', '100.128.0.1']) assert.equal(unfurl.isPublicIp(a), true, a);
});

test('URL policy: schemes, credentials, ports and internal host names', () => {
  resetPolicy();
  const code = (u) => { try { unfurl.checkUrl(u); return 'ok'; } catch (e) { return e.code; } };
  assert.equal(code('https://example.com/a?b=1#frag'), 'ok');
  assert.equal(code('http://example.com:80/'), 'ok');
  assert.equal(code('ftp://example.com/'), 'bad_scheme');
  assert.equal(code('file:///etc/passwd'), 'bad_scheme');
  assert.equal(code('javascript:alert(1)'), 'bad_scheme');
  assert.equal(code('http://user:pw@example.com/'), 'bad_url');
  assert.equal(code('http://example.com:22/'), 'bad_port');
  assert.equal(code('http://example.com:6379/'), 'bad_port');
  assert.equal(code('http://localhost/'), 'blocked_host');
  assert.equal(code('http://metadata.google.internal/'), 'blocked_host');
  assert.equal(code(`https://x.com/${'a'.repeat(3100)}`), 'bad_url');
});

test('fetcher refuses loopback targets, re-validates redirects, caps size and times out', async () => {
  const fx = await fixture({
    '/redir-v6': (req, res) => { res.writeHead(302, { Location: 'http://[::1]:1/' }); res.end(); },
    '/redir-meta': (req, res) => { res.writeHead(301, { Location: 'http://169.254.169.254/latest/meta-data/' }); res.end(); },
    '/redir-loop': (req, res) => { res.writeHead(302, { Location: '/redir-loop' }); res.end(); },
    '/big': (req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(`<html><title>Grande</title>${'x'.repeat(3 * 1024 * 1024)}`); },
    '/slow': () => { /* never answers */ },
    '/page': (req, res) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end('<html><head><title>Hola &amp; adiós</title></head><body>'); },
  });
  try {
    resetPolicy();
    unfurl.policy.allowAnyPort = true;
    await assert.rejects(unfurl.safeGet(`http://127.0.0.1:${fx.port}/page`), (e) => e.code === 'blocked_ip');
    await assert.rejects(unfurl.safeGet(`http://[::1]:${fx.port}/page`), (e) => e.code === 'blocked_ip');
    await assert.rejects(unfurl.safeGet(`http://0x7f000001:${fx.port}/page`), (e) => e.code === 'blocked_ip');
    // allow only the fixture address: redirects to other internal targets are still refused
    unfurl.policy.isAllowedIp = (ip) => ip === '127.0.0.1';
    const ok = await unfurl.safeGet(`http://127.0.0.1:${fx.port}/page`);
    assert.equal(ok.type, 'text/html');
    await assert.rejects(unfurl.safeGet(`http://127.0.0.1:${fx.port}/redir-v6`), (e) => e.code === 'blocked_ip');
    await assert.rejects(unfurl.safeGet(`http://127.0.0.1:${fx.port}/redir-meta`), (e) => e.code === 'blocked_ip');
    await assert.rejects(unfurl.safeGet(`http://127.0.0.1:${fx.port}/redir-loop`), (e) => e.code === 'redirects');
    const big = await unfurl.safeGet(`http://127.0.0.1:${fx.port}/big`);
    assert.equal(big.truncated, true);
    assert.ok(big.body.length <= 1024 * 1024);
    const t0 = Date.now();
    await assert.rejects(unfurl.safeGet(`http://127.0.0.1:${fx.port}/slow`, { timeoutMs: 400 }), (e) => e.code === 'timeout');
    assert.ok(Date.now() - t0 < 2000);
  } finally { resetPolicy(); await fx.close(); }
});

test('metadata parsing and URL extraction', () => {
  const html = Buffer.from(`<html><head><title>Fallback</title>
    <meta property="og:title" content="Bizmerk &mdash; chat &amp; clientes">
    <meta name="description" content="Descripción larga">
    <meta property="og:image" content="/img/cover.png">
    <meta property='og:site_name' content='Bizmerk'>
    <link rel="shortcut icon" href="/favicon.ico"></head>`);
  const m = unfurl.parseHtml(html, 'https://www.bizmerk.co/blog/post');
  assert.equal(m.title, 'Bizmerk — chat & clientes');
  assert.equal(m.description, 'Descripción larga');
  assert.equal(m.image, 'https://www.bizmerk.co/img/cover.png');
  assert.equal(m.siteName, 'Bizmerk');
  assert.equal(unfurl.parseHtml(Buffer.from('<title>Solo título</title>'), 'https://www.a.com/').siteName, 'a.com');
  assert.equal(unfurl.parseHtml(Buffer.from('<meta property="og:image" content="javascript:alert(1)"><title>x</title>'), 'https://a.com/').image, null);

  assert.deepEqual(unfurl.extractUrls('mira https://a.com/x, y <https://b.com/y|B> y `https://c.com` ```https://d.com```'), ['https://b.com/y', 'https://a.com/x']);
  assert.deepEqual(unfurl.extractUrls('https://a.com/#frag (https://e.com/p).'), ['https://a.com/', 'https://e.com/p']);
  assert.deepEqual(unfurl.extractUrls([1, 2, 3, 4, 5, 6].map((i) => `https://s${i}.com`).join(' ')), [], 'more than 5 links: none');
  assert.equal(unfurl.imageInfo(PNG).mime, 'image/png');
  assert.equal(unfurl.imageInfo(PNG).width, 2);
  assert.equal(unfurl.imageInfo(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
});

test('end to end: preview appears, image is proxied with access checks, author can remove it', async () => {
  const fx = await fixture({
    '/articulo': (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': 'x=1' });
      res.end('<html><head><meta property="og:title" content="Artículo de prueba"><meta property="og:description" content="Una descripción"><meta property="og:image" content="/cover.png"></head><body>');
    },
    '/cover.png': (req, res) => { res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(PNG); },
    '/otro': (req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html><head><title>Otro</title></head>'); },
  });
  const srv = await startServer({ label: 'feat-messages-unfurl' });
  const sockets = [];
  try {
    Object.assign(unfurl.policy, { allowAnyPort: true, isAllowedIp: (ip) => ip === '127.0.0.1' });
    const owner = await setupWorkspace(srv.base);
    const so = await connect(srv.base, owner.cookie); sockets.push(so);
    const acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
    const member = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [acme] });
    const otro = (await so.ok('channel:create', { name: 'cliente-otro', isPrivate: true })).id;
    const guest = await invitePerson(owner, { role: 'guest', channelIds: [otro], company: 'Otra', name: 'Gina', email: 'gina@otra.com' });
    const sm = await connect(srv.base, member.cookie); sockets.push(sm);
    const url = `http://127.0.0.1:${fx.port}/articulo`;
    const sent = await so.ok('message:send', { channelId: acme, text: `lean esto ${url}` });
    const upd = await sm.waitFor('message:updated', (m) => m.id === sent.message.id && m.unfurls && m.unfurls.length, 8000);
    const u = upd.unfurls[0];
    assert.equal(u.title, 'Artículo de prueba');
    assert.equal(u.description, 'Una descripción');
    assert.match(u.imageUrl, /^\/api\/unfurl-image\/[a-f0-9]{64}$/);
    assert.equal(u.imageWidth, 2);
    // image proxy: members yes, outsiders no, anonymous no
    const img = await member.get(u.imageUrl);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/png');
    assert.match(img.headers.get('content-security-policy'), /default-src 'none'/);
    assert.equal((await guest.get(u.imageUrl)).status, 404);
    assert.equal((await new Client(srv.base).get(u.imageUrl)).status, 401);
    // history includes it
    const h = await sm.ok('history', { channelId: acme });
    assert.equal(h.messages.find((m) => m.id === sent.message.id).unfurls.length, 1);
    // only the author (or an admin) removes it
    assert.ok((await sm.emitAck('unfurl:remove', { id: sent.message.id, url: u.url })).error);
    const rm = await so.ok('unfurl:remove', { id: sent.message.id, url: u.url });
    assert.ok(!rm.message.unfurls);
    assert.equal((await member.get(u.imageUrl)).status, 404, 'hidden preview image no longer served');
    // editing to another link replaces previews; the page without og data still gets a title card
    await so.ok('message:edit', { id: sent.message.id, text: `mejor http://127.0.0.1:${fx.port}/otro` });
    const upd2 = await sm.waitFor('message:updated', (m) => m.id === sent.message.id && m.unfurls && m.unfurls[0].title === 'Otro', 8000);
    assert.equal(upd2.unfurls.length, 1);
    assert.equal(upd2.unfurls[0].imageUrl, null);
    // blocked targets never produce previews (policy back to default)
    resetPolicy();
    const internal = await so.ok('message:send', { channelId: acme, text: 'http://169.254.169.254/latest/meta-data/ y http://localhost:3000/' });
    await new Promise((r) => setTimeout(r, 800));
    const again = await sm.ok('history', { channelId: acme });
    assert.ok(!again.messages.find((m) => m.id === internal.message.id).unfurls);
  } finally {
    resetPolicy();
    sockets.forEach((s) => s.close());
    await srv.stop();
    await fx.close();
  }
});
