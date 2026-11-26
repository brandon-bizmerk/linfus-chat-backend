// DB-backed scheduler. jobs.define(type, async handler(payload, job)); await jobs.schedule(type, runAt, payload, {dedupeKey}).
// A tick every 2 s runs due jobs; failures retry with backoff (max 5 attempts). Scheduling with an existing
// dedupeKey replaces the pending job (handy for reminders / snoozes that get rescheduled).
// schedule / cancel / get / tick / start / stop are async.
const db = require('../db');
const { newId } = require('./util');

const defs = new Map();
let timer = null;
let running = null; // the tick in progress (a Promise) or null
const MAX_ATTEMPTS = 5;

function define(type, handler, { maxAttempts = MAX_ATTEMPTS } = {}) { defs.set(type, { handler, maxAttempts }); }

async function schedule(type, runAt, payload = {}, { dedupeKey = null } = {}) {
  const when = runAt instanceof Date ? runAt.getTime() : Number(runAt) || Date.now();
  const id = newId('job');
  if (dedupeKey) {
    const r = await db.run(`INSERT INTO jobs (id, type, run_at, payload, dedupe_key, status, attempts, created_at) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?)
      ON CONFLICT (dedupe_key) DO UPDATE SET type = excluded.type, run_at = excluded.run_at, payload = excluded.payload, status = 'pending',
      attempts = 0, last_error = NULL RETURNING id`, [id, type, when, JSON.stringify(payload), String(dedupeKey), Date.now()]);
    return r.rows[0].id;
  }
  await db.run(`INSERT INTO jobs (id, type, run_at, payload, status, attempts, created_at) VALUES (?, ?, ?, ?, 'pending', 0, ?)`,
    [id, type, when, JSON.stringify(payload), Date.now()]);
  return id;
}

const cancel = async (idOrKey) => (await db.run('DELETE FROM jobs WHERE (id = ? OR dedupe_key = ?) AND status <> \'running\'', [String(idOrKey), String(idOrKey)])).changes > 0;
const get = (idOrKey) => db.get('SELECT * FROM jobs WHERE id = ? OR dedupe_key = ?', [String(idOrKey), String(idOrKey)]);

async function runTick() {
  try {
    const due = await db.all("SELECT * FROM jobs WHERE status = 'pending' AND run_at <= ? ORDER BY run_at, created_at LIMIT 25", [Date.now()]);
    for (const job of due) {
      if (!db.isOpen || !timerActive()) break;
      const def = defs.get(job.type);
      if (!def) continue; // feature not loaded (yet): leave it pending
      const claimed = (await db.run("UPDATE jobs SET status = 'running', attempts = attempts + 1 WHERE id = ? AND status = 'pending'", [job.id])).changes;
      if (!claimed) continue;
      let payload = {};
      try { payload = JSON.parse(job.payload || '{}'); } catch { /* keep empty */ }
      try {
        await def.handler(payload, job);
        if (db.isOpen) await db.run("DELETE FROM jobs WHERE id = ? AND status = 'running'", [job.id]);
      } catch (e) {
        console.error(`[jobs] ${job.type} ${job.id}:`, e && e.message);
        if (!db.isOpen) break;
        const attempts = job.attempts + 1;
        if (attempts >= def.maxAttempts) await db.run("UPDATE jobs SET status = 'failed', last_error = ? WHERE id = ?", [String(e && e.message).slice(0, 500), job.id]);
        else await db.run("UPDATE jobs SET status = 'pending', run_at = ?, last_error = ? WHERE id = ?", [Date.now() + 2 ** attempts * 5000, String(e && e.message).slice(0, 500), job.id]);
      }
    }
  } catch (e) {
    if (db.isOpen) console.error('[jobs] tick', e);
  }
}
let manual = false; // tick() called directly (tests) while the timer is off
const timerActive = () => !!timer || manual;

// Run the due jobs now. Concurrent calls share the tick in progress.
async function tick() {
  if (running) return running;
  if (!db.isOpen) return undefined;
  const wasManual = !timer;
  if (wasManual) manual = true;
  running = runTick().finally(() => { running = null; if (wasManual) manual = false; });
  return running;
}

async function start() {
  if (timer) return;
  await db.run("UPDATE jobs SET status = 'pending' WHERE status = 'running'"); // jobs interrupted by a restart
  timer = setInterval(() => { tick().catch(() => {}); }, 2000);
  timer.unref?.();
}
// Stops the timer and waits for the tick in progress (so nothing touches the database after close).
async function stop() {
  clearInterval(timer); timer = null;
  // (bounded: a handler stuck on the network must not block shutdown; the loop stops after the current job)
  if (running) {
    let t;
    await Promise.race([running.catch(() => {}), new Promise((r) => { t = setTimeout(r, 5000); t.unref?.(); })]);
    clearTimeout(t);
  }
}

module.exports = { define, schedule, cancel, get, tick, start, stop };
