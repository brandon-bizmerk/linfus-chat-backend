// Loads every server feature module in a fixed order. Each src/features/<id>/index.js exports register(ctx).
// ctx = { app, io, db, config, auth, access, rt, bus, jobs, storage, search, bots, messages, mentions, audit, util,
//         http, views, conversations, on(event, handler(user, data, ack, socket), {rateLimit}) }
const ORDER = [
  'messages', 'threads', 'channels', 'search', 'notifications', 'files', 'huddles',
  'admin', 'guests', 'canvases', 'integrations', 'workflows', 'ai', 'shell',
  'polls', 'tasks',
];

// register(ctx) may be async (database setup such as bots.ensure): features are registered one after another.
module.exports = async function registerFeatures(ctx) {
  const loaded = [];
  for (const id of ORDER) {
    try {
      const mod = require(`./${id}`);
      if (typeof mod.register === 'function') await mod.register(ctx);
      loaded.push(id);
    } catch (e) {
      console.error(`[features] No se pudo cargar "${id}":`, e);
    }
  }
  return loaded;
};
module.exports.ORDER = ORDER;
