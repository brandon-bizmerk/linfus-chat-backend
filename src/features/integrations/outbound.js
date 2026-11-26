// Outgoing HTTP for integrations (Events API, slash commands, interactivity, image proxy), SSRF-safe:
//  - only http/https URLs without credentials;
//  - every resolved address is checked against private / loopback / link-local / CGNAT / multicast / metadata
//    ranges, and the connection is pinned to the checked address (no DNS-rebinding window);
//  - redirects are not followed; hard timeouts and response size caps.
// Local-network targets can be allowed for self-hosted setups with BIZMERK_INTEGRATIONS_ALLOW_PRIVATE=1.
const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const crypto = require('crypto');

const blocked = new net.BlockList();
for (const [a, p] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(a, p, 'ipv4');
for (const [a, p] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8], ['2001:db8::', 32], ['100::', 64],
  ['2001::', 32], ['2002::', 16],
]) blocked.addSubnet(a, p, 'ipv6');

let allowPrivate = process.env.BIZMERK_INTEGRATIONS_ALLOW_PRIVATE === '1';
const setAllowPrivate = (v) => { allowPrivate = !!v; };
const privateAllowed = () => allowPrivate;

// Is this literal IP address one we must never connect to?
function isBlockedIp(ip) {
  const fam = net.isIP(ip);
  if (!fam) return true;
  if (fam === 4) return blocked.check(ip, 'ipv4');
  const lower = ip.toLowerCase();
  // IPv4-mapped / NAT64 / IPv4-compatible forms: check the embedded IPv4 address
  const m = /^(?:::ffff:|64:ff9b::|::)(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (m) return blocked.check(m[1], 'ipv4');
  const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex) {
    const n = (parseInt(hex[1], 16) << 16) + parseInt(hex[2], 16);
    return blocked.check([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.'), 'ipv4');
  }
  if (/^(::ffff:|64:ff9b::)/.test(lower)) return true;
  return blocked.check(ip, 'ipv6');
}

class OutboundError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

// Validate a URL an admin types in (sync checks only; DNS is checked at request time).
function checkUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { throw new OutboundError('bad_url', 'La URL no es válida'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new OutboundError('bad_url', 'La URL debe empezar con https://');
  if (u.username || u.password) throw new OutboundError('bad_url', 'La URL no puede incluir usuario ni contraseña');
  if (String(raw).length > 2000) throw new OutboundError('bad_url', 'La URL es demasiado larga');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!allowPrivate) {
    if (/^(localhost|.*\.localhost|.*\.local|.*\.internal|metadata\.google\.internal)$/i.test(host)) throw new OutboundError('blocked_host', 'Esa dirección no está permitida (red local)');
    if (net.isIP(host) && isBlockedIp(host)) throw new OutboundError('blocked_host', 'Esa dirección no está permitida (red local)');
  }
  return u;
}

// dns.lookup replacement that rejects blocked addresses and pins the connection to the checked one.
function safeLookup(hostname, options, cb) {
  if (typeof options === 'function') { cb = options; options = {}; }
  dns.lookup(hostname, { all: true, verbatim: true }, (err, addrs) => {
    if (err) return cb(err);
    const list = Array.isArray(addrs) ? addrs : [{ address: addrs, family: net.isIP(addrs) }];
    if (!list.length) return cb(new OutboundError('dns_failed', 'No se pudo resolver el dominio'));
    if (!allowPrivate && list.some((a) => isBlockedIp(a.address))) {
      return cb(new OutboundError('blocked_host', 'Esa dirección no está permitida (red local)'));
    }
    const pick = list[0];
    if (options && options.all) return cb(null, [pick]);
    return cb(null, pick.address, pick.family);
  });
}

/**
 * request(url, {method, headers, body, timeoutMs, maxBytes}) -> {status, headers, body: Buffer, text}
 * Throws OutboundError('timeout' | 'blocked_host' | 'bad_url' | 'too_large' | 'network_error').
 */
function request(rawUrl, { method = 'POST', headers = {}, body = null, timeoutMs = 5000, maxBytes = 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = checkUrl(rawUrl); } catch (e) { reject(e); return; }
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (!allowPrivate && net.isIP(host) && isBlockedIp(host)) { reject(new OutboundError('blocked_host', 'Esa dirección no está permitida (red local)')); return; }
    const lib = u.protocol === 'https:' ? https : http;
    const payload = body === null || body === undefined ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body)));
    const h = { 'User-Agent': 'Bizmerk-Integrations/1.0 (+https://bizmerk.com)', ...headers };
    if (payload) h['Content-Length'] = payload.length;
    let done = false;
    const finish = (fn, v) => { if (!done) { done = true; clearTimeout(timer); fn(v); } };
    const req = lib.request({
      protocol: u.protocol, hostname: host, port: u.port || undefined, path: `${u.pathname}${u.search}`, method, headers: h,
      lookup: net.isIP(host) ? undefined : safeLookup, agent: false,
    }, (res) => {
      const chunks = []; let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) { req.destroy(); finish(reject, new OutboundError('too_large', 'La respuesta es demasiado grande')); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        finish(resolve, { status: res.statusCode, headers: res.headers, body: buf, text: buf.toString('utf8') });
      });
      res.on('error', (e) => finish(reject, new OutboundError('network_error', e.message)));
    });
    const timer = setTimeout(() => { req.destroy(); finish(reject, new OutboundError('timeout', 'La app no respondió a tiempo')); }, timeoutMs);
    req.on('error', (e) => finish(reject, e instanceof OutboundError ? e : new OutboundError(e.code === 'ENOTFOUND' ? 'dns_failed' : 'network_error', e.message)));
    if (payload) req.write(payload);
    req.end();
  });
}

// Slack request signing: v0=HMAC_SHA256(secret, `v0:${ts}:${body}`)
function sign(secret, body, ts = Math.floor(Date.now() / 1000)) {
  const sig = `v0=${crypto.createHmac('sha256', String(secret)).update(`v0:${ts}:${body}`).digest('hex')}`;
  return { 'X-Slack-Request-Timestamp': String(ts), 'X-Slack-Signature': sig };
}

// Signed POST to an app (JSON or form body).
function postSigned(url, secret, body, { contentType = 'application/json', headers = {}, timeoutMs = 5000 } = {}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return request(url, {
    method: 'POST', timeoutMs, maxBytes: 512 * 1024,
    headers: { 'Content-Type': contentType, ...sign(secret, raw), ...headers },
    body: raw,
  });
}

module.exports = { request, postSigned, sign, checkUrl, isBlockedIp, setAllowPrivate, privateAllowed, OutboundError };
