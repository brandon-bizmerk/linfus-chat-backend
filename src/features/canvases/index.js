// Feature #10 — Canvases y Listas.
//   Canvases: channel/DM/group canvas (one per conversation, created on first open) + standalone canvases, realtime
//   block collaboration, presence, history, comments, sharing, templates, Markdown export.
//   Lists: typed columns, table + board, item comments, filters/sort/group per person, due-date reminders.
const { makeShared } = require('./shared');
const { registerCanvases } = require('./canvases');
const { registerLists } = require('./lists');

function register(ctx) {
  const shared = makeShared(ctx);
  const canvases = registerCanvases(ctx, shared);
  const lists = registerLists(ctx, shared);
  ctx.canvases = { canvases, lists };
  return { canvases, lists };
}

module.exports = { register };
