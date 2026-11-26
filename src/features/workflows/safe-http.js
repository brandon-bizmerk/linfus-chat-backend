// SSRF-safe outgoing HTTP for the "Enviar una solicitud web" step.
// - only http/https, no credentials in the URL, no redirects followed
// - every resolved address must be public (no loopback, private, link-local, CGNAT, multicast, reserved, metadata…)
// - the connection is pinned to the validated address (defeats DNS rebinding)
// - 10 s timeout, response body capped at 64 KB
const http = require('http');
const https = require('https');
const dns = require('dns').promises;
const net = require('net');

const blocked = new net.BlockList();
for (const [addr, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(addr, prefix, 'ipv4');
for (const [addr, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8], ['2001:db8::', 32], ['100::', 64],
  ['2001::', 23], ['2002::', 16],
]) blocked.addSubnet(addr, prefix, 'ipv6');

// Test hook: hosts allowed even if private (only settable in-process, never from config/env).
const testAllowHosts = new Set();

function embeddedV4(ip) {
  const s = ip.toLowerCase();
  let m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s) || /^64:ff9b::(\d+\.\d+\.\d+\.\d+)$/.exec(s) || /^::(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (m) return m[1];
  m = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s);
  if (m) { const a = parseInt(m[1], 16); const b = parseInt(m[2], 16); return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`; }
  return null;
}

function isPublicIp(ip) {
  const fam = net.isIP(ip);
  if (!fam) return false;
  if (fam === 4) return !blocked.check(ip, 'ipv4');
  const v4 = embeddedV4(ip);
  if (v4) return !blocked.check(v4, 'ipv4');
  return !blocked.check(ip, 'ipv6');
}

class RequestError extends Error {}

function checkUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { throw new RequestError('La URL no es válida'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new RequestError('Solo se permiten URL http:// o https://');
  if (u.username || u.password) throw new RequestError('La URL no puede incluir usuario ni contraseña');
  if (!u.hostname) throw new RequestError('La URL no es válida');
  return u;
}

async function resolvePublic(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (testAllowHosts.has(host)) return { address: net.isIP(host) ? host : '127.0.0.1', family: net.isIP(host) === 6 ? 6 : 4 };
  if (net.isIP(host)) {
    if (!isPublicIp(host)) throw new RequestError('Por seguridad no se permiten direcciones internas o privadas');
    return { address: host, family: net.isIP(host) };
  }
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host)) throw new RequestError('Por seguridad no se permiten direcciones internas o privadas');
  let addrs;
  try { addrs = await dns.lookup(host, { all: true, verbatim: true }); } catch { throw new RequestError(`No se pudo resolver el dominio ${host}`); }
  if (!addrs.length) throw new RequestError(`No se pudo resolver el dominio ${host}`);
  if (addrs.some((a) => !isPublicIp(a.address))) throw new RequestError('Por seguridad no se permiten direcciones internas o privadas');
  return addrs[0];
}

const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'upgrade', 'keep-alive', 'proxy-authorization', 'te', 'trailer', 'expect']);
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;

/**
 * request({url, method, headers: {k: v}, body, timeoutMs, maxBytes}) -> {status, body (text, ≤64 KB), contentType, headers, truncated}
 * Throws RequestError with a Spanish message on blocked/failed requests.
 */
async function request({ url, method = 'POST', headers = {}, body = null, timeoutMs = 10000, maxBytes = 65536 }) {
  const u = checkUrl(url);
  const target = await resolvePublic(u.hostname);
  const lib = u.protocol === 'https:' ? https : http;
  const h = { 'User-Agent': 'Bizmerk-Workflows/1.0', Accept: 'application/json, text/plain, */*' };
  for (const [k, v] of Object.entries(headers || {})) {
    if (!HEADER_NAME_RE.test(k) || FORBIDDEN_HEADERS.has(k.toLowerCase())) continue;
    h[k] = String(v).replace(/[\r\n]/g, ' ').slice(0, 2000);
  }
  let payload = null;
  if (body !== null && body !== undefined && method !== 'GET') {
    payload = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    if (!Object.keys(h).some((k) => k.toLowerCase() === 'content-type')) h['Content-Type'] = 'application/json';
    h['Content-Length'] = String(payload.length);
  }
  return new Promise((resolve, reject) => {
    const req = lib.request({ // await-ok: node http(s).request (callback API, returns a ClientRequest), not the async safeHttp.request
      protocol: u.protocol,
      hostname: u.hostname.replace(/^\[|\]$/g, ''),
      port: u.port || undefined,
      path: `${u.pathname}${u.search}`,
      method,
      headers: h,
      timeout: timeoutMs,
      lookup: (hostname, opts, cb) => {
        if (opts && opts.all) cb(null, [{ address: target.address, family: target.family }]);
        else cb(null, target.address, target.family);
      },
      agent: false,
    }, (res) => {
      const chunks = []; let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size <= maxBytes) chunks.push(c);
        else { res.destroy(); }
      });
      const done = () => resolve({ status: res.statusCode, contentType: String(res.headers['content-type'] || ''), headers: res.headers, truncated: size > maxBytes, body: Buffer.concat(chunks).toString('utf8').slice(0, maxBytes) });
      res.on('end', done);
      res.on('close', done);
      res.on('error', () => done());
    });
    req.on('socket', (s) => {
      // Belt and braces: verify the actual peer address once connected.
      s.once('connect', () => {
        const peer = s.remoteAddress;
        if (peer && !testAllowHosts.has(u.hostname) && !isPublicIp(peer)) req.destroy(new RequestError('Por seguridad no se permiten direcciones internas o privadas'));
      });
    });
    req.on('timeout', () => req.destroy(new RequestError(`El servidor externo no respondió a tiempo (${Math.max(1, Math.round(timeoutMs / 1000))} s)`)));
    req.on('error', (e) => reject(e instanceof RequestError ? e : new RequestError(`No se pudo conectar: ${e.code || e.message}`)));
    if (payload) req.write(payload);
    req.end();
  });
}

module.exports = { request, isPublicIp, checkUrl, RequestError, testAllowHosts };
