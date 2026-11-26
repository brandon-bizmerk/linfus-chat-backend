// Runtime configuration. Values are read from the environment (and config.json) when the module loads and can be
// overridden by src/app.start(opts) — modules must read config.X at call time, never cache it at require time.
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const CONFIG_FILE = path.join(ROOT, 'config.json');

function readConfigFile() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) || {}; } catch { return {}; }
}

const config = {
  APP_NAME: 'Bizmerk',
  ROOT,
  PUBLIC_DIR: path.join(ROOT, 'public'),
  PORT: Number(process.env.PORT) || 3000,
  DATA_DIR: path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data')),
  // PostgreSQL: DATABASE_URL (env) or config.json { "databaseUrl": "postgres://…" }. Empty = embedded PostgreSQL in DATA_DIR/pg.
  DATABASE_URL: process.env.DATABASE_URL || readConfigFile().databaseUrl || '',
  PUBLIC_URL: '',
  PUBLIC_HOST: '',
  NODE_ENV: process.env.NODE_ENV || 'development',
  // Express 'trust proxy': loopback for Tailscale Funnel / Cloudflare tunnel on this PC, 'uniquelocal' behind Coolify's Traefik.
  TRUST_PROXY: process.env.TRUST_PROXY || readConfigFile().trustProxy || 'loopback',
  SESSION_DAYS: 30,
  MAX_UPLOAD_BYTES: 50 * 1024 * 1024,
};

function setPublicUrl(url) {
  config.PUBLIC_URL = String(url || '').trim().replace(/\/+$/, '');
  try { config.PUBLIC_HOST = config.PUBLIC_URL ? new URL(config.PUBLIC_URL).host : ''; } catch { config.PUBLIC_URL = ''; config.PUBLIC_HOST = ''; }
}
setPublicUrl(process.env.PUBLIC_URL !== undefined ? process.env.PUBLIC_URL : readConfigFile().publicUrl);

// This PC's LAN address (links shared with other people must never point to "localhost").
function lanIp() {
  const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  return ips.find((a) => a.startsWith('192.168.')) || ips.find((a) => /^172\.(1[6-9]|2\d|3[01])\./.test(a)) || ips.find((a) => a.startsWith('10.')) || 'localhost';
}

// Base URL for links that are sent to other people (invites, password resets…).
function baseUrl(req) {
  if (config.PUBLIC_URL) return config.PUBLIC_URL;
  const host = (req && req.headers && req.headers.host) || '';
  if (!host || /^(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(host)) return `http://${lanIp()}:${config.PORT}`;
  return `${req.protocol}://${host}`;
}

// Apply overrides from start(opts): { port, dataDir, databaseUrl, publicUrl, trustProxy }
function apply(opts = {}) {
  if (opts.port !== undefined) config.PORT = Number(opts.port);
  if (opts.trustProxy) config.TRUST_PROXY = opts.trustProxy;
  if (opts.dataDir) config.DATA_DIR = path.resolve(opts.dataDir);
  if (opts.databaseUrl !== undefined) config.DATABASE_URL = opts.databaseUrl || '';
  if (opts.publicUrl !== undefined) setPublicUrl(opts.publicUrl);
  if (opts.nodeEnv) config.NODE_ENV = opts.nodeEnv;
  return config;
}

module.exports = config;
Object.defineProperties(module.exports, {
  lanIp: { value: lanIp },
  baseUrl: { value: baseUrl },
  apply: { value: apply },
  setPublicUrl: { value: setPublicUrl },
});
