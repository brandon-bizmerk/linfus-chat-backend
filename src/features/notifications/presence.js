// Presence: a person shows as active (green dot) when connected, not set to "ausente" manually and at least one of
// their tabs / devices reported activity in the last 10 minutes. Clients report activity with presence:activity.
// Core realtime.js does the batched fan-out; this module plugs a (async) filter into it.

function createPresence({ ctx, prefs }) {
  const { io, rt } = ctx;

  const socketActive = (s) => s.data.nfActive !== false;
  const anyActive = (userId) => rt.socketsOf(userId).some(socketActive);
  // Is some tab / device of the person currently visible on screen? (drives Web Push: no push while looking at the app)
  const anyVisible = (userId) => rt.socketsOf(userId).some((s) => s.data.nfVisible !== false && socketActive(s));
  const manualAway = async (userId) => (await prefs.get(userId)).away;
  const activeNow = async (userId) => rt.isOnline(userId) && anyActive(userId) && !(await manualAway(userId));

  if (typeof rt.setPresenceFilter === 'function') rt.setPresenceFilter(async (userId) => anyActive(userId) && !(await manualAway(userId)));
  const queue = (userId) => { if (typeof rt.queuePresence === 'function') rt.queuePresence(userId, rt.isOnline(userId)); };

  if (io) {
    io.on('connection', (socket) => {
      const userId = socket.data.userId;
      if (!userId) return;
      socket.data.nfActive = true;
      socket.data.nfVisible = true;
      queue(userId); // a fresh active tab brings an auto-away person back
      socket.on('disconnect', () => queue(userId));
    });
  }

  // presence:activity {active, visible} — sent by the client on idle (10 min) / visibility changes.
  ctx.on('presence:activity', async (user, { active, visible }, ack, socket) => {
    const before = await activeNow(user.id);
    if (active !== undefined) socket.data.nfActive = !!active;
    if (visible !== undefined) socket.data.nfVisible = !!visible;
    const now = await activeNow(user.id);
    if (before !== now) queue(user.id);
    return { ok: true, active: now };
  }, { rateLimit: { max: 60, windowMs: 60e3 } });

  // presence:set {away} — "Cambiar tu estado a ausente / activo" (persists across sessions, like Slack).
  async function setAway(userId, away) {
    await prefs.update(userId, { away: !!away });
    queue(userId);
    if (rt.flushPresence) await rt.flushPresence();
  }

  return { activeNow, anyActive, anyVisible, manualAway, setAway, queue };
}

module.exports = { createPresence };
