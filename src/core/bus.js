// In-process domain event bus. Listener failures are logged and never break the emitter (e.g. a message send).
// Events: 'message.created' {message, channel, mentions, user, parent, silent}, 'message.updated' {message, channel, previous, user},
// 'message.deleted' {message, channel, user}, 'reaction.added' / 'reaction.removed' {message, channel, user, emoji},
// 'member.joined' / 'member.left' {channel, userId, actorId}, 'channel.created' / 'channel.updated' {channel, actorId, changes},
// 'user.created' {user, invite}, 'user.updated' {user, changes}, 'file.shared' {file, message, channel, user},
// 'message.pinned' {message, channel, user, pinned}, 'channel.read' {user, channel, at} (markRead),
// 'prefs.changed' {user, prefs, keys} (Preferencias saved).
//
// emit() is async: `await bus.emit(event, payload)` runs the listeners one after another, in registration order, and
// resolves when all of them finished — the same "everything happened before we reply" guarantee the synchronous bus
// gave. Listeners may be async; their errors are logged, never thrown to the emitter.
const listeners = new Map(); // event -> [{ fn }]

function on(event, fn) {
  const entry = { fn };
  if (!listeners.has(event)) listeners.set(event, []);
  listeners.get(event).push(entry);
  return () => off(event, fn);
}
function once(event, fn) {
  const un = on(event, (p) => { un(); return fn(p); });
  return un;
}
function off(event, fn) {
  const list = listeners.get(event);
  if (!list) return;
  const i = list.findIndex((e) => e.fn === fn || e.fn.__orig === fn);
  if (i >= 0) list.splice(i, 1);
}
async function emit(event, payload) {
  const list = listeners.get(event);
  if (!list || !list.length) return;
  for (const { fn } of [...list]) {
    try { await fn(payload); } catch (e) { console.error(`[bus] ${event}:`, e); }
  }
}

module.exports = { on, once, off, emit, removeAll: () => listeners.clear() };
