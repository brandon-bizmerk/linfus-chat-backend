// Bizmerk server bootstrap: config -> PostgreSQL (+ migrations, legacy import) -> Express + Socket.IO -> features.
const http = require('http');
const path = require('path');
const express = require('express');
const fs = require('fs');
const config = require('./config');
const db = require('./db');
const { importLegacy } = require('./db/import-legacy');

const core = {
  auth: require('./core/auth'),
  access: require('./core/access'),
  rt: require('./core/realtime'),
  bus: require('./core/bus'),
  jobs: require('./core/jobs'),
  storage: require('./core/storage'),
  search: require('./core/search'),
  bots: require('./core/bots'),
  messages: require('./core/messages'),
  mentions: require('./core/mentions'),
  audit: require('./core/audit'),
  util: require('./core/util'),
  http: require('./core/http'),
  views: require('./core/views'),
  conversations: require('./core/conversations'),
};

let running = null;

/**
 * start({ port, dataDir, databaseUrl, publicUrl, quiet }) -> Promise<{ app, io, server, ctx, port, url, close }>
 * databaseUrl / DATABASE_URL: PostgreSQL server; empty = embedded PostgreSQL in DATA_DIR/pg.
 */
async function start(opts = {}) {
  if (running) return running;
  config.apply(opts);
  const log = opts.quiet ? () => {} : console.log;

  await db.open({ url: config.DATABASE_URL, dataDir: config.DATA_DIR, log });
  await db.migrate({ log });
  await importLegacy(config.DATA_DIR, { log });
  core.storage.ensureDir();

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.TRUST_PROXY); // real client IPs behind the HTTPS proxy (see config.js)
  app.use(core.http.securityHeaders);
  app.use(core.http.sameOrigin);
  app.use(express.json({ limit: '1mb' }));

  const server = http.createServer(app);
  const io = core.rt.init(server);

  // Shared endpoint: who am I / does the workspace need setup?
  app.get('/api/state', core.http.handler(async (req, res) => {
    const u = await core.auth.userFromReq(req);
    if (u) await core.auth.refreshCookie(req, res);
    res.setHeader('Cache-Control', 'no-store');
    return {
      needsSetup: !(await db.get('SELECT 1 AS x FROM users WHERE is_bot = 0 LIMIT 1')),
      me: u ? await core.views.publicUser(u, u) : null,
      workspace: await db.getSetting('workspace', null),
      appName: config.APP_NAME,
    };
  }));

  const ctx = {
    app, io, db, config, ...core,
    on: core.rt.on,
    util: core.util,
  };

  await require('./features')(ctx);

  // Static client + history-API fallback for client routes (/c/…, /threads, /search…).
  app.use(express.static(config.PUBLIC_DIR, { index: 'index.html', extensions: false }));
  app.use('/api', (req, res) => res.status(404).json({ error: 'Ruta no encontrada', code: 'not_found' }));
  const hasClient = fs.existsSync(path.join(config.PUBLIC_DIR, 'index.html'));
  app.get(/^\/(?!api\/|files\/|socket\.io\/)[^.]*$/, (req, res) => {
    if (!hasClient) return res.status(404).type('text/plain').send('API de Linfus Chat. La interfaz está en el frontend.');
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(config.PUBLIC_DIR, 'index.html'));
  });
  app.use(core.http.errorHandler);

  await core.jobs.start();

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.PORT, opts.host || '0.0.0.0', resolve);
  });
  const port = server.address().port;
  config.PORT = port;
  log(`${config.APP_NAME} listo en http://localhost:${port}`);
  log(`Para tu equipo en la misma red: http://${config.lanIp()}:${port}`);
  if (config.PUBLIC_URL) log(`URL pública (cualquier lugar): ${config.PUBLIC_URL}`);

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await core.jobs.stop();
    core.rt.close();
    const done = new Promise((r) => server.close(() => r()));
    server.closeAllConnections?.();
    await done;
    await db.close();
    running = null;
  }
  running = { app, io, server, ctx, port, url: `http://127.0.0.1:${port}`, close };
  return running;
}

module.exports = { start };
