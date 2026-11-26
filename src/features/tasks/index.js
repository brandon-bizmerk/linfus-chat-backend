// Feature 16 "tasks" — Tareas: native tasks (Mis tareas: Hoy / Atrasadas / Próximas / Sin fecha, per-channel lists,
// "Guardar como tarea" from a message), the ClickUp connector (Administración › ClickUp) and the Pendientes bot
// (/pendientes, DM, mentions, daily digest at 8:00 local time, optional AI layer).
// Privacy rules: src/core/access.js (visibleTasksSql / canSeeTask / canAssignTask).
//
// Socket events (ack {error} on failure):
//   tasks:list {view:'mine'|'channel'|'all', channelId?, done?} -> {items, tz}
//   tasks:search {q, limit?} -> {items}
//   task:get {id} -> {task}
//   task:create {title, description?, assigneeIds?, dueDate?, dueTime?, dueAt?, priority?, status?, channelId?, messageId?} -> {task}
//   task:update {id, ...same fields} -> {task}         (ClickUp tasks: status only, written back to ClickUp)
//   task:delete {id} -> {ok}
//   tasks:prefs {digest?} -> {digest}
//   tasks:pending {channelId, parentId?, text} -> {ok, text}    (/pendientes, answered ephemerally by Pendientes)
//   tasks:clickup:get | :save | :teams | :lists | :setLists | :sync   (owner / admin)
// Server -> client: task:updated (task view), task:removed {id}, tasks:refresh {} (visibility changed: reload)
const { createStore } = require('./store');
const { createBot } = require('./bot');
const { createClickUp } = require('./clickup');

async function register(ctx) {
  const { on, bus, rt, views, db } = ctx;
  const store = createStore(ctx);
  const clickup = createClickUp(ctx, store);
  const bot = createBot(ctx, store);
  const RL = (max) => ({ rateLimit: { max, windowMs: 10e3 } });

  on('tasks:list', (user, d) => store.list(user, d), RL(30));
  on('tasks:search', (user, d) => store.search(user, d), RL(30));
  on('task:get', (user, d) => store.get(user, d), RL(60));
  on('task:create', async (user, d) => ({ task: await store.create(user, d) }), RL(20));
  on('task:update', async (user, d) => ({ task: await store.update(user, d) }), RL(40));
  on('task:delete', (user, d) => store.remove(user, d), RL(20));

  // Visibility of channel tasks changed for someone: their client reloads its task lists.
  bus.on('member.left', ({ userId }) => { if (userId) rt.toUser(userId, 'tasks:refresh', {}); });
  bus.on('member.joined', ({ userId }) => { if (userId) rt.toUser(userId, 'tasks:refresh', {}); });
  bus.on('channel.updated', ({ changes }) => { if (changes && (changes.type || changes.archived !== undefined)) rt.toAll('tasks:refresh', {}); });
  bus.on('channel.deleted', ({ channel }) => {
    if (channel && channel.id) rt.toAll('tasks:refresh', {}); // its tasks were deleted with it (ON DELETE CASCADE)
  });
  bus.on('user.updated', async ({ user, changes }) => {
    // role changes (member <-> guest) change what someone may see
    if (user && changes && (changes.role || changes.deactivated !== undefined)) {
      if (changes.deactivated === true) await db.run('DELETE FROM task_assignees WHERE user_id = ?', [user.id]);
      rt.toUser(user.id, 'tasks:refresh', {});
    }
  });

  views.extendBootstrap(async (user, payload) => {
    payload.tasks = { botId: bot.BOT_ID, tz: await store.tzOf(user.id), clickup: await clickup.publicInfo(user), digest: await bot.digestOf(user.id) };
  });

  await bot.register();
  await clickup.register();
  ctx.tasks = { store, bot, clickup };
}

module.exports = { register };
