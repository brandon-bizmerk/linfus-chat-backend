// Feature 15 "polls" — Votaciones y encuestas.
// Socket events (ack {error} on failure):
//   poll:create, polls:get, poll:vote, poll:clear, poll:addOption, poll:close, poll:reopen, poll:remind
//   survey:create, surveys:get, survey:form, survey:respond, survey:results, survey:close, survey:reopen,
//   survey:remind, survey:delete, polls:list
// Server -> client: poll:updated (card, broadcast to the conversation), poll:mine {id, mine} (my votes, my devices only),
//   poll:deleted {id}, survey:updated (card data), survey:mine {id, responded, …}, survey:deleted {id}
// HTTP: GET /api/polls/:id/export.csv, GET /api/surveys/:id/export.csv
const { makeHelpers, sendCsv } = require('./common');
const { createPolls } = require('./polls');
const { createSurveys } = require('./surveys');

function register(ctx) {
  const { on, app, auth, access, bus, http } = ctx;
  const h = makeHelpers(ctx);
  const polls = createPolls(ctx, h);
  const surveys = createSurveys(ctx, h);
  const RL = (max) => ({ rateLimit: { max, windowMs: 10e3 } });

  // ---------- votaciones ----------
  on('poll:create', (user, d) => polls.create(user, d), RL(10));
  on('polls:get', (user, d) => polls.getMany(user, d), RL(60));
  on('poll:vote', (user, d) => polls.vote(user, d), RL(40));
  on('poll:clear', (user, d) => polls.clear(user, d), RL(20));
  on('poll:addOption', (user, d) => polls.addOption(user, d), RL(10));
  on('poll:close', (user, d) => polls.close(user, d), RL(10));
  on('poll:reopen', (user, d) => polls.reopen(user, d), RL(10));
  on('poll:remind', (user, d) => polls.remind(user, d), RL(5));

  // ---------- encuestas ----------
  on('survey:create', (user, d) => surveys.create(user, d), RL(5));
  on('surveys:get', (user, d) => surveys.getMany(user, d), RL(60));
  on('survey:form', (user, d) => surveys.form(user, d), RL(30));
  on('survey:respond', (user, d) => surveys.respond(user, d), RL(10));
  on('survey:results', (user, d) => surveys.results(user, d), RL(30));
  on('survey:close', (user, d) => surveys.close(user, d), RL(10));
  on('survey:reopen', (user, d) => surveys.reopen(user, d), RL(10));
  on('survey:remind', (user, d) => surveys.remind(user, d), RL(5));
  on('survey:delete', (user, d) => surveys.remove(user, d), RL(10));

  // ---------- vista "Votaciones y encuestas" ----------
  // polls:list {} -> {items:[poll|survey views]} newest first. The client filters (mías / participo / cerradas).
  on('polls:list', async (user) => {
    const items = [...await polls.listFor(user), ...await surveys.listFor(user)].sort((a, b) => b.createdAt - a.createdAt);
    return { items };
  }, RL(20));

  // ---------- CSV ----------
  const csvRoute = (fn) => http.handler(async (req, res) => {
    const u = req.user;
    if (!access.isActive(u)) throw ctx.util.forbidden();
    const { name, rows } = await fn(u, String(req.params.id || ''));
    sendCsv(res, name, rows);
  });
  app.get('/api/polls/:id/export.csv', auth.requireAuth, csvRoute((u, id) => polls.csv(u, id)));
  app.get('/api/surveys/:id/export.csv', auth.requireAuth, csvRoute((u, id) => surveys.csv(u, id)));

  // A poll / channel survey disappears with its message.
  bus.on('message.deleted', async ({ message }) => {
    if (!message || !message.id) return;
    await polls.onMessageDeleted(message.id);
    await surveys.onMessageDeleted(message.id);
  });

  // Optional Workflow Builder integration: if the workflows feature exposes a step registry on ctx, offer
  // "Crear votación" as a step. Loaded after us, so we also listen for a late registration request.
  const step = {
    id: 'polls.create',
    label: 'Crear votación',
    run: (user, input) => polls.create(user, input),
  };
  if (ctx.workflows && typeof ctx.workflows.registerStep === 'function') ctx.workflows.registerStep(step);
  bus.on('workflows.collectSteps', (list) => { if (Array.isArray(list)) list.push(step); });

  ctx.polls = { polls, surveys };
}

module.exports = { register };
