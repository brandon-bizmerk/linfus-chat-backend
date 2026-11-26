// Link previews (unfurls) with SSRF protection.
//
// Every fetch: http/https only, default ports only, no userinfo, DNS resolved by us and EVERY address must be public
// unicast (private, loopback, link-local, CGNAT, metadata, multicast, documentation… are refused); the connection is
// pinned to the validated address (no DNS rebinding); redirects are followed manually (max 3) and re-validated;
// 8 s total timeout per fetch; byte caps; no cookies or credentials, ever.
const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const TIMEOUT_MS = 8000;
const MAX_HTML_BYTES = 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const MAX_URL = 3000;
const ALLOWED_PORTS = new Set(['', '80', '443']);
const IMAGE_MIME = /^image\/(png|jpeg|gif|webp)$/;

// ---------- IP policy ----------
const blocked4 = new net.BlockList();
const blocked6 = new net.BlockList(); // separate lists: a v6 list would also match v4 addresses as ::ffff:a.b.c.d
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].forEach(([a, p]) => blocked4.addSubnet(a, p, 'ipv4'));
[
  ['::', 128], ['::1', 128], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32],
  ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
].forEach(([a, p]) => blocked6.addSubnet(a, p, 'ipv6'));

function mappedV4(addr) {
  const m = /^(?:0*:)*:?ffff:(.+)$/i.exec(addr);
  if (!m) return null;
  const tail = m[1];
  if (net.isIPv4(tail)) return tail;
  const h = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
  if (!h) return null;
  const a = parseInt(h[1], 16); const b = parseInt(h[2], 16);
  return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
}

function isPublicIp(addr) {
  const a = String(addr || '').replace(/^\[|\]$/g, '').split('%')[0];
  if (net.isIPv4(a)) return !blocked4.check(a, 'ipv4') && a !== '255.255.255.255'; // await-ok: net.BlockList.check is synchronous
  if (net.isIPv6(a)) {
    const v4 = mappedV4(a);
    if (v4) return false; // IPv4-mapped / translated addresses are never needed for public previews
    return !blocked6.check(a, 'ipv6'); // await-ok: net.BlockList.check is synchronous
  }
  return false;
}

// Tests may relax the IP policy (to fetch from a local fixture server). Never set in production.
const policy = { isAllowedIp: isPublicIp, blockedHosts: () => [] };

class UnfurlError extends Error {
  constructor(msg, code) { super(msg); this.code = code; }
}

function checkUrl(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > MAX_URL) throw new UnfurlError('bad url', 'bad_url');
  let u;
  try { u = new URL(s); } catch { throw new UnfurlError('bad url', 'bad_url'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new UnfurlError('scheme', 'bad_scheme');
  if (u.username || u.password) throw new UnfurlError('userinfo', 'bad_url');
  if (!ALLOWED_PORTS.has(u.port) && !policy.allowAnyPort) throw new UnfurlError('port', 'bad_port');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host.length > 253) throw new UnfurlError('host', 'bad_url');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')
    || host.endsWith('.ts.net') || host === 'metadata.google.internal') {
    if (!policy.allowAnyHost) throw new UnfurlError('host', 'blocked_host');
  }
  for (const b of policy.blockedHosts()) {
    if (b && (host === b || host.endsWith(`.${b}`))) throw new UnfurlError('own host', 'blocked_host');
  }
  u.hash = '';
  return { u, host };
}

async function resolvePublic(host) {
  let addrs;
  if (net.isIP(host)) addrs = [{ address: host, family: net.isIPv6(host) ? 6 : 4 }];
  else {
    try { addrs = await dns.promises.lookup(host, { all: true, verbatim: true }); } catch { throw new UnfurlError('dns', 'dns'); }
  }
  if (!addrs.length) throw new UnfurlError('dns', 'dns');
  for (const a of addrs) if (!policy.isAllowedIp(a.address)) throw new UnfurlError('blocked address', 'blocked_ip');
  return addrs[0];
}

function once(u, pinned, { deadline, maxBytes, accept }) {
  return new Promise((resolve, reject) => {
    const mod = u.protocol === 'https:' ? https : http;
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const remaining = deadline - Date.now();
    if (remaining <= 0) return reject(new UnfurlError('timeout', 'timeout'));
    const req = mod.request({
      protocol: u.protocol,
      host,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: `${u.pathname}${u.search}`,
      method: 'GET',
      agent: false,
      servername: net.isIP(host) ? undefined : host,
      // Pin the connection to the address we validated (defeats DNS rebinding).
      lookup: (_h, opts, cb) => {
        if (opts && opts.all) cb(null, [{ address: pinned.address, family: pinned.family }]);
        else cb(null, pinned.address, pinned.family);
      },
      headers: {
        'User-Agent': 'BizmerkBot/1.0 (+vista previa de enlaces)',
        Accept: accept,
        'Accept-Language': 'es,en;q=0.8',
        'Accept-Encoding': 'identity',
      },
    });
    const timer = setTimeout(() => { req.destroy(new UnfurlError('timeout', 'timeout')); }, remaining);
    req.on('error', (e) => { clearTimeout(timer); reject(e instanceof UnfurlError ? e : new UnfurlError(e.message, 'network')); });
    req.on('response', (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        clearTimeout(timer); res.resume(); req.destroy();
        return resolve({ redirect: String(res.headers.location), status });
      }
      if (status < 200 || status >= 300) { clearTimeout(timer); res.resume(); req.destroy(); return reject(new UnfurlError(`http ${status}`, 'http')); }
      const type = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const len = Number(res.headers['content-length']);
      const chunks = []; let size = 0; let truncated = false;
      const finish = () => { clearTimeout(timer); resolve({ status, type, body: Buffer.concat(chunks), truncated, headers: res.headers }); };
      res.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) {
          const keep = c.length - (size - maxBytes);
          if (keep > 0) chunks.push(c.subarray(0, keep));
          truncated = true; res.destroy(); req.destroy(); finish(); return;
        }
        chunks.push(c);
        // HTML: stop once the <head> is over — everything we need lives there.
        if (type.includes('html') && /<\/head>/i.test(c.toString('latin1'))) { res.destroy(); req.destroy(); finish(); }
      });
      res.on('end', finish);
      res.on('error', (e) => { clearTimeout(timer); if (chunks.length) finish(); else reject(new UnfurlError(e.message, 'network')); });
      if (Number.isFinite(len) && len > maxBytes * 20) { res.destroy(); req.destroy(); clearTimeout(timer); reject(new UnfurlError('too large', 'too_large')); }
    });
    req.end();
  });
}

// SSRF-safe GET. Returns {url (final), type, body, truncated}.
async function safeGet(rawUrl, { maxBytes = MAX_HTML_BYTES, accept = 'text/html,application/xhtml+xml,image/*;q=0.8', timeoutMs = TIMEOUT_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  let current = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const { u, host } = checkUrl(current);
    const pinned = await resolvePublic(host);
    const r = await once(u, pinned, { deadline, maxBytes, accept });
    if (r.redirect) {
      try { current = new URL(r.redirect, u).toString(); } catch { throw new UnfurlError('bad redirect', 'bad_url'); }
      continue;
    }
    return { url: u.toString(), type: r.type, body: r.body, truncated: r.truncated };
  }
  throw new UnfurlError('too many redirects', 'redirects');
}

// ---------- HTML metadata ----------
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–', laquo: '«', raquo: '»', copy: '©', reg: '®', trade: '™' };
function decodeEntities(s) {
  return String(s || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
    }
    return ENTITIES[e.toLowerCase()] ?? all;
  });
}
const clean = (s, max) => {
  const t = decodeEntities(s).replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};

function attrs(tag) {
  const out = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  const body = tag.replace(/^<\s*[a-zA-Z]+/, '').replace(/\/?>$/, '');
  while ((m = re.exec(body))) out[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  return out;
}

function charsetOf(buf, type) {
  const head = buf.subarray(0, 4096).toString('latin1');
  const m = /<meta[^<>]+charset\s*=\s*["']?([a-z0-9_-]+)/i.exec(head);
  const cs = (m && m[1]) || '';
  if (/^(iso-8859-1|latin1|windows-1252|cp1252)$/i.test(cs)) return 'latin1';
  return 'utf8';
}

// Text of the first <title> (max 2000 chars), found with indexOf instead of a lazy regex scan per '<title'.
function titleOf(html) {
  const open = /<title\b[^<>]*>/i.exec(html);
  if (!open) return null;
  const from = open.index + open[0].length;
  const end = html.slice(from, from + 2010).search(/<\/title/i);
  return end === -1 || end > 2000 ? null : [null, html.slice(from, from + end)];
}

function parseHtml(buf, pageUrl) {
  const html = buf.toString(charsetOf(buf));
  const meta = {};
  const links = [];
  // Tag patterns never cross a '<' so a hostile page (e.g. 1 MB of "<meta" without '>') parses in linear time.
  for (const m of html.matchAll(/<meta\b[^<>]*>/gi)) {
    const a = attrs(m[0]);
    const key = (a.property || a.name || a.itemprop || '').toLowerCase();
    if (key && a.content !== undefined && meta[key] === undefined) meta[key] = a.content;
  }
  for (const m of html.matchAll(/<link\b[^<>]*>/gi)) links.push(attrs(m[0]));
  const t = titleOf(html);
  const abs = (v) => { if (!v) return null; try { const x = new URL(decodeEntities(v).trim(), pageUrl); return /^https?:$/.test(x.protocol) ? x.toString() : null; } catch { return null; } };
  const host = (() => { try { return new URL(pageUrl).hostname.replace(/^www\./, ''); } catch { return ''; } })();
  const title = clean(meta['og:title'] || meta['twitter:title'] || (t && t[1]) || '', 300);
  const description = clean(meta['og:description'] || meta['twitter:description'] || meta.description || '', 1000);
  const icon = links.find((l) => /(^|\s)icon(\s|$)/i.test(l.rel || '') && l.href);
  return {
    title,
    description,
    siteName: clean(meta['og:site_name'] || host, 100),
    image: abs(meta['og:image'] || meta['og:image:url'] || meta['og:image:secure_url'] || meta['twitter:image'] || meta['twitter:image:src']),
    imageAlt: clean(meta['og:image:alt'] || '', 300),
    type: clean(meta['og:type'] || '', 40),
    icon: icon ? abs(icon.href) : null,
  };
}

// ---------- images ----------
function imageInfo(buf) {
  if (buf.length < 12) return null;
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mime: 'image/png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.subarray(0, 3).toString('latin1') === 'GIF') return { mime: 'image/gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') {
    const kind = buf.subarray(12, 16).toString('latin1');
    let width = null; let height = null;
    if (kind === 'VP8 ' && buf.length > 30) { width = buf.readUInt16LE(26) & 0x3fff; height = buf.readUInt16LE(28) & 0x3fff; }
    else if (kind === 'VP8L' && buf.length > 25) { const b = buf.readUInt32LE(21); width = (b & 0x3fff) + 1; height = ((b >> 14) & 0x3fff) + 1; }
    else if (kind === 'VP8X' && buf.length > 30) { width = buf.readUIntLE(24, 3) + 1; height = buf.readUIntLE(27, 3) + 1; }
    return { mime: 'image/webp', width, height };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { mime: 'image/jpeg', height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) break;
      i += 2 + len;
    }
    return { mime: 'image/jpeg', width: null, height: null };
  }
  return null;
}

async function fetchImage(url) {
  const r = await safeGet(url, { maxBytes: MAX_IMAGE_BYTES, accept: 'image/png,image/jpeg,image/gif,image/webp' });
  if (r.truncated) throw new UnfurlError('image too large', 'too_large');
  const info = imageInfo(r.body);
  if (!info || !IMAGE_MIME.test(info.mime)) throw new UnfurlError('not an image', 'bad_type');
  return { ...info, body: r.body, hash: crypto.createHash('sha256').update(r.body).digest('hex') };
}

// Full preview for one URL: page metadata (+ image), or a direct image.
async function preview(url) {
  const r = await safeGet(url);
  if (IMAGE_MIME.test(r.type)) {
    const info = imageInfo(r.body);
    if (!info || r.truncated) return null;
    let name = '';
    try { name = decodeURIComponent(new URL(r.url).pathname.split('/').pop() || ''); } catch { /* keep empty */ }
    return {
      kind: 'image', url: r.url, title: clean(name, 200), description: '', siteName: clean(new URL(r.url).hostname.replace(/^www\./, ''), 100),
      image: { ...info, body: r.body, hash: crypto.createHash('sha256').update(r.body).digest('hex') },
    };
  }
  if (!/^(text\/html|application\/xhtml\+xml)$/.test(r.type)) return null;
  const meta = parseHtml(r.body, r.url);
  if (!meta.title && !meta.description) return null;
  let image = null;
  if (meta.image) { try { image = await fetchImage(meta.image); } catch { image = null; } }
  return { kind: 'link', url: r.url, title: meta.title, description: meta.description, siteName: meta.siteName, type: meta.type, imageAlt: meta.imageAlt, image };
}

// ---------- URL extraction from message text ----------
function stripCode(text) {
  return String(text || '').replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
}
function extractUrls(text, { max = 5 } = {}) {
  const s = stripCode(text);
  const found = [];
  const TRAIL = new Set([...')].,;:!?\'"»']);
  const seen = new Set(); // each distinct raw URL is parsed once (hostile text can repeat one URL thousands of times)
  const push = (u) => {
    let end = u.length; // trailing punctuation is not part of the URL (a loop: a regex here was quadratic)
    while (end > 0 && TRAIL.has(u[end - 1])) end--;
    const v = u.slice(0, end);
    if (seen.has(v)) return;
    seen.add(v);
    if (!/^https?:\/\//i.test(v) || v.length > MAX_URL) return;
    try { const x = new URL(v); x.hash = ''; const n = x.toString(); if (!found.includes(n)) found.push(n); } catch { /* ignore */ }
  };
  // Token patterns never cross a '<' so hostile text (e.g. 40 000 '<') is scanned in linear time.
  for (const m of s.matchAll(/<(https?:\/\/[^|<>\s]+)(?:\|[^<>]*)?>/gi)) push(m[1]);
  const bare = s.replace(/<[^<>]*>/g, ' ');
  for (const m of bare.matchAll(/\bhttps?:\/\/[^\s<>"'`]+/gi)) push(m[0]);
  return found.length > max ? [] : found;
}

module.exports = { safeGet, preview, fetchImage, parseHtml, imageInfo, extractUrls, isPublicIp, checkUrl, policy, UnfurlError, TIMEOUT_MS };
