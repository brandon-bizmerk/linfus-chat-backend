// Workflow execution engine. Runs are persisted (workflow_runs) and advanced step by step; every executed step is
// logged (workflow_run_steps). Waits use core jobs; forms pause the run until the person submits them.
// Idempotency: runs are deduplicated by dedupe_key; a step already logged as done is never executed again.
// PostgreSQL: a run is never advanced inside a db.tx (outgoing web requests / slow posts must not hold the write
// lock); advance() called from inside a transaction defers itself until the transaction is over.
const { AsyncLocalStorage } = require('node:async_hooks');
const schema = require('./schema');
const safeHttp = require('./safe-http');
const { makeListsAdapter } = require('./lists-adapter');

const MAX_OPS_PER_ADVANCE = 200;
const MAX_RUNS_KEPT = 500;
const ERROR_NOTICE_EVERY = 3600e3;

function createEngine(ctx) {
  const { db, access, bots, rt, jobs, conversations, views, util, config, bus } = ctx;
  const { newId, parseJson } = util;
  const advancing = new Set();
  let botCache = null;

  const bot = async () => {
    if (botCache && (await access.getUser(botCache.id))) return botCache;
    botCache = await bots.ensure('workflows', { name: 'Flujos de trabajo', title: 'Automatizaciones de Bizmerk' });
    return botCache;
  };
  // Synchronous best effort (cached id) — used where only the id is needed and the bot may not exist yet.
  const cachedBotId = () => (botCache ? botCache.id : null);
  const botIdIfExists = async () => {
    if (botCache) return botCache.id;
    const b = await bots.byKey('workflows');
    if (b) botCache = b;
    return b ? b.id : null;
  };
  const listsAdapter = makeListsAdapter(ctx);
  const listsApi = () => (listsAdapter.available() ? listsAdapter : null);
  const baseUrl = () => config.baseUrl(null);
  const displayName = (u) => (u && (u.display_name || u.name)) || 'Alguien';

  // ---------- variables ----------
  async function tzOf(userId) {
    const u = userId ? await access.getUser(userId) : null;
    return (u && u.tz) || 'America/Bogota';
  }
  function fmtDateTime(ms, tz) {
    try {
      return new Intl.DateTimeFormat('es-CO', { dateStyle: 'long', timeStyle: 'short', timeZone: tz }).format(new Date(ms));
    } catch { return new Date(ms).toISOString(); }
  }
  function fmtDate(ymd) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
    if (!m) return String(ymd || '');
    return new Intl.DateTimeFormat('es-CO', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])));
  }
  // Neutralize Slack tokens in user-provided text (<!channel>, <@usr_x>…) so form answers can't ping people, and
  // show disguised links (<https://evil|Factura>) with their real address: the bot never posts a masked link.
  const neutralize = (s) => String(s ?? '').replace(/<([^<>|]+)\|([^<>]*)>/g, (all, url, label) => (label.trim() ? `${label} (${url})` : url))
    .replace(/<(?=[@#!])/g, '<​');

  // mode: 'message' (mrkdwn for posting), 'plain' (names, for external systems), 'raw' (ids, for comparisons), 'url'
  async function renderValue(entry, mode) {
    if (!entry) return '';
    const { t, v } = entry;
    if (t === 'user') {
      if (mode === 'message') return v ? `<@${v}>` : '';
      if (mode === 'raw') return String(v || '');
      const u = await access.getUser(v);
      const s = u ? displayName(u) : '';
      return mode === 'url' ? encodeURIComponent(s) : s;
    }
    if (t === 'channel') {
      if (mode === 'message') return v ? `<#${v}>` : '';
      if (mode === 'raw') return String(v || '');
      const c = await access.getChannel(v);
      const s = c ? (c.name ? `#${c.name}` : 'mensaje directo') : '';
      return mode === 'url' ? encodeURIComponent(s) : s;
    }
    if (t === 'date') {
      if (mode === 'message') return fmtDate(v);
      return mode === 'url' ? encodeURIComponent(String(v || '')) : String(v || '');
    }
    const s = typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v);
    if (mode === 'message') return neutralize(s);
    if (mode === 'url') return encodeURIComponent(s);
    return s;
  }
  // Resolves every referenced variable first (names may need the database), then substitutes synchronously.
  async function render(template, vars, mode = 'message') {
    const tpl = String(template || '');
    const values = new Map();
    for (const m of tpl.matchAll(schema.VAR_REF_RE)) {
      if (!values.has(m[1])) values.set(m[1], await renderValue(vars[m[1]], mode));
    }
    return tpl.replace(schema.VAR_REF_RE, (all, key) => values.get(key) ?? '');
  }
  const oneVar = (s) => { const m = schema.ONE_VAR_RE.exec(String(s || '')); return m ? m[1] : null; };

  async function evalCondition(step, vars) {
    const key = oneVar(step.left);
    const left = key ? (await renderValue(vars[key], 'raw')).trim() : '';
    const right = (await render(step.right, vars, 'raw')).trim();
    const l = left.toLowerCase(); const r = right.toLowerCase();
    switch (step.op) {
      case 'equals': return l === r;
      case 'not_equals': return l !== r;
      case 'contains': return r !== '' && l.includes(r);
      case 'not_contains': return r === '' || !l.includes(r);
      case 'is_empty': return l === '';
      case 'is_not_empty': return l !== '';
      case 'greater_than': case 'less_than': {
        const a = parseFloat(left.replace(',', '.')); const b = parseFloat(right.replace(',', '.'));
        if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
        return step.op === 'greater_than' ? a > b : a < b;
      }
      default: return false;
    }
  }

  // ---------- runs ----------
  const getRun = async (id) => db.get('SELECT * FROM workflow_runs WHERE id = ?', [String(id || '')]);
  const getWf = async (id) => db.get('SELECT * FROM workflows WHERE id = ?', [String(id || '')]);

  async function editorIds(wf) {
    const ids = new Set((await db.all('SELECT user_id FROM workflow_collaborators WHERE workflow_id = ?', [wf.id])).map((r) => r.user_id));
    if (wf.created_by) ids.add(wf.created_by);
    return [...ids];
  }
  async function notifyEditors(wf, ev, payload) { rt.toUsers(await editorIds(wf), ev, payload); }

  /**
   * startRun(wf, {triggerType, actorId, channelId, vars, dedupeKey}) -> {runId, duplicate}
   * Starts a run on the currently published version. Execution continues asynchronously (advance()).
   */
  async function startRun(wf, { triggerType, actorId = null, channelId = null, vars = {}, dedupeKey = null }) {
    if (!wf || wf.status !== 'published' || !wf.pub_steps) return null;
    if (dedupeKey) {
      const ex = await db.get('SELECT id FROM workflow_runs WHERE dedupe_key = ?', [dedupeKey]);
      if (ex) return { runId: ex.id, duplicate: true };
    }
    const steps = parseJson(wf.pub_steps, []);
    const program = schema.compile(steps);
    const now = Date.now();
    const id = newId('wfr');
    const allVars = {
      'trigger.timestamp': { t: 'text', v: fmtDateTime(now, await tzOf(actorId || wf.created_by)) },
      ...(actorId ? { 'trigger.user': { t: 'user', v: actorId } } : {}),
      ...(channelId ? { 'trigger.channel': { t: 'channel', v: channelId } } : {}),
      ...vars,
    };
    // ON CONFLICT: two simultaneous triggers with the same dedupe key create a single run.
    const ins = await db.run(`INSERT INTO workflow_runs (id, workflow_id, version, program, trigger_type, trigger_data, actor_id, channel_id, status, pc, vars,
      dedupe_key, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', 0, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id`,
    [id, wf.id, wf.pub_version, JSON.stringify(program), triggerType, '{}', actorId, channelId, JSON.stringify(allVars), dedupeKey, now, now]);
    if (!ins.rows || !ins.rows.length) {
      const ex = dedupeKey ? await db.get('SELECT id FROM workflow_runs WHERE dedupe_key = ?', [dedupeKey]) : null;
      if (ex) return { runId: ex.id, duplicate: true };
      throw new Error('No se pudo iniciar la ejecución del flujo de trabajo');
    }
    // keep history bounded
    const old = await db.all(`SELECT id FROM workflow_runs WHERE workflow_id = ? AND status IN ('completed','failed','canceled')
      ORDER BY started_at DESC OFFSET ?`, [wf.id, MAX_RUNS_KEPT]);
    if (old.length) await db.run('DELETE FROM workflow_runs WHERE id IN (SELECT value FROM bz_each(?))', [JSON.stringify(old.map((r) => r.id))]);
    await notifyEditors(wf, 'workflow:run', { workflowId: wf.id, runId: id, status: 'running' });
    return { runId: id, duplicate: false };
  }

  async function logStep(runId, pc, step, fields) {
    const now = Date.now();
    const finished = fields.status === 'running' || fields.status === 'waiting' ? null : now;
    const output = fields.output ? JSON.stringify(fields.output) : null;
    // one row per (run, pc): insert or update atomically
    await db.run(`INSERT INTO workflow_run_steps (run_id, pc, step_id, step_type, status, detail, output, error, started_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (run_id, pc) DO UPDATE SET status = excluded.status,
        detail = COALESCE(?, workflow_run_steps.detail), output = COALESCE(excluded.output, workflow_run_steps.output),
        error = excluded.error, finished_at = excluded.finished_at`,
    [runId, pc, step.id, step.type, fields.status, fields.detail || '', output, fields.error || null, now, finished, fields.detail ?? null]);
  }

  async function saveRun(run, sets) {
    const cols = Object.keys(sets);
    await db.run(`UPDATE workflow_runs SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`,
      [...cols.map((c) => sets[c]), Date.now(), run.id]);
  }

  async function finish(run, status, error = null) {
    await saveRun(run, { status, error, finished_at: Date.now(), waiting_for: null, waiting_user: null });
    const wf = await getWf(run.workflow_id);
    if (!wf) return;
    await notifyEditors(wf, 'workflow:run', { workflowId: wf.id, runId: run.id, status });
    if (status === 'failed') await notifyFailure(wf, run, error);
  }

  async function notifyFailure(wf, run, error) {
    const now = Date.now();
    if (wf.last_error_notice_at && wf.last_error_notice_at > now - ERROR_NOTICE_EVERY) return;
    const owner = wf.created_by && (await access.getUser(wf.created_by));
    if (!owner || !access.isActive(owner) || owner.is_bot) return;
    // claim the notice slot atomically (two failing runs at once send a single DM)
    const claimed = await db.run('UPDATE workflows SET last_error_notice_at = ? WHERE id = ? AND (last_error_notice_at IS NULL OR last_error_notice_at <= ?)',
      [now, wf.id, now - ERROR_NOTICE_EVERY]);
    if (!claimed.changes) return;
    try {
      const b = await access.getUser((await bot()).id);
      const { channel } = await conversations.openDm(b, [owner.id]);
      const link = `${baseUrl()}/workflows/${wf.id}`;
      await bots.post(b.id, channel.id, {
        text: `:warning: Tu flujo de trabajo *${neutralize(wf.name)}* no pudo completarse.\n> ${neutralize(String(error || 'Error desconocido')).slice(0, 500)}\n<${link}|Ver la actividad del flujo de trabajo>`,
      });
    } catch (e) { console.error('[workflows] notify failure', e.message); }
  }

  class StepError extends Error {}
  const fail = (m) => { throw new StepError(m); };

  // Messages posted by the bot are tagged with their workflow (for attribution in the UI).
  // The current posting is kept in an AsyncLocalStorage (concurrent runs/requests never see each other's) and read
  // by the message view extension (index.js) so the very first 'message:new' already carries the attribution.
  const postingStore = new AsyncLocalStorage();
  async function postAsBot(run, channelId, payload) {
    const b = await bot();
    const msg = await postingStore.run({ workflowId: run.workflow_id, runId: run.id }, () => bots.post(b.id, channelId, payload));
    await db.run('INSERT INTO workflow_messages (message_id, workflow_id, run_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', [msg.id, run.workflow_id, run.id]);
    return msg;
  }
  const currentPosting = () => postingStore.getStore() || null;
  const messageLink = (m) => `${baseUrl()}/c/${m.channelId}/p/${m.id}`;

  async function dmChannelWith(userId) {
    const u = await access.getUser(userId);
    if (!u || !access.isActive(u) || u.is_bot) fail('La persona destinataria ya no está disponible');
    const b = await access.getUser((await bot()).id);
    return (await conversations.openDm(b, [u.id])).channel;
  }

  // Resolve a channel reference (literal id or variable). Variable targets must be reachable by the run's actor
  // (or, without actor, by the workflow's creator) — a guest can never make the bot post where they don't belong.
  async function resolveChannel(run, wf, refStr, vars) {
    const key = oneVar(refStr);
    let id = refStr;
    if (key) {
      const e = vars[key];
      if (!e || e.t !== 'channel' || !e.v) fail('No se encontró el canal indicado por la variable');
      id = e.v;
      const who = await access.getUser(run.actor_id || wf.created_by);
      const target = await access.getChannel(id);
      if (!who || !(await access.isMember(who, id)) || (target && !target.archived && !(await access.canPost(who, target)))) {
        fail('No hay permiso para publicar en ese canal');
      }
    }
    const ch = await access.getChannel(id);
    if (!ch) fail('El canal ya no existe');
    if (ch.archived) fail(`El canal #${ch.name} está archivado`);
    return ch;
  }
  async function resolveUser(run, refStr, vars) {
    const key = oneVar(refStr);
    let id = refStr;
    if (key) {
      const e = vars[key];
      if (!e || e.t !== 'user' || !e.v) fail('No se encontró la persona indicada por la variable');
      id = e.v;
      const actor = run.actor_id && (await access.getUser(run.actor_id));
      if (actor && access.isGuest(actor) && !(await access.canSeeUser(actor, id))) fail('No hay permiso para enviar un mensaje a esa persona');
    }
    return id;
  }

  function formPayload(run, wf, step) {
    return {
      runId: run.id,
      workflowId: wf.id,
      workflowName: wf.name,
      workflowIcon: wf.icon,
      stepId: step.id,
      title: step.title,
      description: step.description || '',
      submitLabel: step.submitLabel || 'Enviar',
      fields: step.fields,
    };
  }

  async function addBotReaction(messageRef, emoji) {
    const m = await db.get('SELECT id, channel_id, deleted FROM messages WHERE id = ?', [messageRef.id]);
    if (!m || m.deleted) fail('El mensaje ya no existe');
    const ch = await access.getChannel(m.channel_id);
    if (!ch) fail('El canal ya no existe');
    const b = await bot();
    const r = await db.run('INSERT INTO reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
      [m.id, b.id, emoji, Date.now()]);
    if (r.changes) {
      const view = await views.msgView(await views.getMessage(m.id));
      rt.toChannel(ch, 'message:updated', view);
      await bus.emit('reaction.added', { message: view, channel: ch, user: await access.getUser(b.id), emoji });
    }
  }

  // Executes one step. Returns {detail, output, vars} to continue, or {wait: 'form'|'delay', detail}.
  async function execStep(run, wf, step, vars) {
    switch (step.type) {
      case 'message': {
        let ch; let where;
        if (step.target === 'channel') { ch = await resolveChannel(run, wf, step.channel, vars); where = ch.name ? `#${ch.name}` : 'una conversación'; }
        else if (step.target === 'user') {
          const uid = await resolveUser(run, step.user, vars);
          ch = await dmChannelWith(uid); where = displayName(await access.getUser(uid));
        } else {
          if (!run.actor_id) fail('Este flujo de trabajo no tiene una persona que lo ejecutó');
          ch = await dmChannelWith(run.actor_id); where = displayName(await access.getUser(run.actor_id));
        }
        const text = (await render(step.text, vars, 'message')).trim();
        if (!text) fail('El mensaje quedó vacío');
        const msg = await postAsBot(run, ch.id, { text });
        return {
          detail: `Mensaje enviado a ${where}`,
          output: { messageId: msg.id, channelId: ch.id },
          vars: { [`${step.id}.message_link`]: { t: 'text', v: messageLink(msg) }, [`${step.id}.__msg`]: { t: 'message', v: { id: msg.id, channelId: ch.id } } },
        };
      }
      case 'form': {
        if (!run.actor_id) fail('Este flujo de trabajo no tiene una persona que complete el formulario');
        const actor = await access.getUser(run.actor_id);
        if (!actor || !access.isActive(actor)) fail('La persona que debía completar el formulario ya no está disponible');
        await saveRun(run, { status: 'waiting', waiting_for: 'form', waiting_user: actor.id });
        if (run.trigger_type === 'shortcut') {
          rt.toUser(actor.id, 'workflow:form', formPayload({ ...run }, wf, step));
        } else {
          const ch = await dmChannelWith(actor.id);
          await postAsBot(run, ch.id, {
            text: `*${neutralize(wf.name)}* necesita que completes un formulario: *${neutralize(step.title)}*`,
            blocks: [{ type: 'workflow_form', runId: run.id, workflowId: wf.id, title: step.title, label: 'Completar formulario' }],
          });
        }
        return { wait: 'form', detail: `Esperando a que ${displayName(actor)} complete «${step.title}»` };
      }
      case 'wait': {
        const ms = step.amount * schema.WAIT_UNITS[step.unit];
        const at = Date.now() + ms;
        await saveRun(run, { status: 'waiting', waiting_for: 'delay', waiting_user: null });
        await jobs.schedule('workflow.resume', at, { runId: run.id }, { dedupeKey: `wfrun:${run.id}` });
        const unit = { minutes: step.amount === 1 ? 'minuto' : 'minutos', hours: step.amount === 1 ? 'hora' : 'horas', days: step.amount === 1 ? 'día' : 'días' }[step.unit];
        return { wait: 'delay', detail: `Esperando ${step.amount} ${unit}`, output: { until: at } };
      }
      case 'reaction': {
        const key = step.target === 'trigger' ? 'trigger.__msg' : `${step.target}.__msg`;
        const e = vars[key];
        if (!e || !e.v) fail('No hay un mensaje al que reaccionar');
        await addBotReaction(e.v, step.emoji);
        return { detail: `Reacción :${step.emoji.replace(/:/g, '')}: agregada` };
      }
      case 'list_item': {
        const api = listsApi();
        if (!api) return { skipped: true, detail: 'Las listas no están disponibles; se omitió este paso' };
        const values = {};
        for (const v of step.values) values[v.column] = { plain: await render(v.value, vars, 'plain'), raw: await render(v.value, vars, 'raw') };
        const item = await api.addItem({ listId: step.listId, values, ownerId: wf.created_by, botId: (await bot()).id, source: { workflowId: wf.id, runId: run.id } });
        if (!item) return { skipped: true, detail: 'Las listas no están disponibles; se omitió este paso' };
        const itemId = item.id || item.itemId;
        return { detail: 'Elemento agregado a la lista', output: { itemId }, vars: { [`${step.id}.item_id`]: { t: 'text', v: String(itemId || '') } } };
      }
      case 'webhook': {
        // Outgoing request: never while holding a transaction (advance() guarantees it; this is the last guard).
        if (db.inTransaction) throw new Error('workflow webhook step inside a transaction');
        let url = await render(step.url, vars, 'url');
        const headers = {};
        for (const h of step.headers) headers[h.key] = await render(h.value, vars, 'plain');
        const body = {};
        for (const f of step.fields) body[f.key] = await render(f.value, vars, 'plain');
        if (step.method === 'GET' && step.fields.length) {
          const u = new URL(url);
          for (const [k, v] of Object.entries(body)) u.searchParams.set(k, v);
          url = u.toString();
        }
        let res;
        try {
          res = await safeHttp.request({ url, method: step.method, headers, body: step.method === 'GET' ? null : body });
        } catch (e) { fail(e.message || 'No se pudo enviar la solicitud'); }
        // PostgreSQL rejects NUL in TEXT: strip it from what the remote server sent before storing it in vars
        const resBody = String(res.body || '').replace(/\u0000/g, '').slice(0, 3000);
        const out = { [`${step.id}.status`]: { t: 'text', v: String(res.status) }, [`${step.id}.body`]: { t: 'text', v: resBody } };
        if (res.status < 200 || res.status >= 300) {
          const err = new StepError(`El servidor respondió con el código ${res.status}`);
          err.vars = out;
          throw err;
        }
        let host = '';
        try { host = new URL(url).host; } catch { /* ignore */ }
        return { detail: `Solicitud ${step.method} a ${host} (código ${res.status})`, output: { status: res.status }, vars: out };
      }
      default:
        fail('Tipo de paso desconocido');
    }
    return {};
  }

  // Fire-and-forget advance, detached from the caller (its posting attribution) and run only after the caller's
  // transaction committed (db.whenCommitted); nothing runs when that transaction was rolled back.
  function kick(runId) {
    postingStore.exit(() => setImmediate(() => {
      db.whenCommitted().then((ok) => (ok ? advance(runId) : null)).catch((e) => console.error('[workflows] advance', e));
    }));
  }

  // Advance a run until it finishes, waits or fails. Safe to call repeatedly (serialized per run).
  async function advance(runId) {
    if (db.inTransaction) { kick(runId); return; } // never run steps (web requests, posts) under the write lock
    if (advancing.has(runId)) return;
    advancing.add(runId);
    try {
      for (let i = 0; i < MAX_OPS_PER_ADVANCE; i++) {
        const run = await getRun(runId);
        if (!run || run.status !== 'running') return;
        const wf = await getWf(run.workflow_id);
        if (!wf) return;
        const program = parseJson(run.program, []);
        if (run.pc >= program.length) { await finish(run, 'completed'); return; }
        const op = program[run.pc];
        if (op.kind === 'jump') { await saveRun(run, { pc: op.to }); continue; }
        const step = op.step;
        const vars = parseJson(run.vars, {});
        const prev = await db.get('SELECT status FROM workflow_run_steps WHERE run_id = ? AND pc = ?', [run.id, run.pc]);
        if (prev && (prev.status === 'done' || prev.status === 'skipped')) { await saveRun(run, { pc: run.pc + 1 }); continue; } // idempotent resume

        if (op.kind === 'cond') {
          const ok = await evalCondition(step, vars);
          await logStep(run.id, run.pc, step, { status: 'done', detail: ok ? 'La condición se cumplió' : 'La condición no se cumplió' });
          await saveRun(run, { pc: ok ? run.pc + 1 : op.elseTo });
          continue;
        }

        await logStep(run.id, run.pc, step, { status: 'running' });
        let res;
        try {
          res = await execStep(run, wf, step, vars);
        } catch (e) {
          const msg = e instanceof StepError || e instanceof safeHttp.RequestError || (e && e.expose) ? e.message : 'Error inesperado al ejecutar el paso';
          if (!(e instanceof StepError) && !(e && e.expose)) console.error('[workflows] step', e);
          if (e && e.vars) await saveRun(run, { vars: JSON.stringify({ ...vars, ...e.vars }) });
          await logStep(run.id, run.pc, step, { status: 'failed', error: msg });
          await finish((await getRun(run.id)) || run, 'failed', msg);
          return;
        }
        if (res.wait) {
          await logStep(run.id, run.pc, step, { status: 'waiting', detail: res.detail, output: res.output });
          const wfNow = await getWf(run.workflow_id);
          if (wfNow) await notifyEditors(wfNow, 'workflow:run', { workflowId: wfNow.id, runId: run.id, status: 'waiting' });
          return;
        }
        await logStep(run.id, run.pc, step, { status: res.skipped ? 'skipped' : 'done', detail: res.detail, output: res.output });
        const fresh = await getRun(run.id);
        if (!fresh || fresh.status !== 'running') return;
        await saveRun(fresh, { pc: fresh.pc + 1, ...(res.vars ? { vars: JSON.stringify({ ...parseJson(fresh.vars, {}), ...res.vars }) } : {}) });
      }
      const run = await getRun(runId);
      if (run && run.status === 'running') await finish(run, 'failed', 'El flujo de trabajo tiene demasiados pasos');
    } finally {
      advancing.delete(runId);
    }
  }

  // Delay finished (jobs) or restart recovery.
  async function resume(runId) {
    const run = await getRun(runId);
    if (!run) return;
    if (run.status === 'waiting' && run.waiting_for === 'delay') {
      const program = parseJson(run.program, []);
      const op = program[run.pc];
      // claim the wake-up: only one resume moves the run forward
      const claimed = await db.run("UPDATE workflow_runs SET status = 'running', waiting_for = NULL, pc = pc + 1, updated_at = ? WHERE id = ? AND status = 'waiting' AND waiting_for = 'delay' AND pc = ?",
        [Date.now(), run.id, run.pc]);
      if (claimed.changes && op && op.step) await logStep(run.id, run.pc, op.step, { status: 'done' });
    }
    await advance(runId);
  }

  // Pending form for this user (or null).
  async function pendingForm(user, runId) {
    const run = await getRun(String(runId || ''));
    if (!run || run.status !== 'waiting' || run.waiting_for !== 'form' || run.waiting_user !== user.id) return null;
    const wf = await getWf(run.workflow_id);
    const op = parseJson(run.program, [])[run.pc];
    if (!wf || !op || !op.step || op.step.type !== 'form') return null;
    return { run, wf, step: op.step, payload: formPayload(run, wf, op.step) };
  }

  const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
  async function validateAnswers(user, step, values) {
    const v = values && typeof values === 'object' ? values : {};
    const out = {};
    const errors = {};
    for (const f of step.fields) {
      let val = v[f.id];
      if (val === undefined || val === null) val = '';
      val = String(val).replace(/\u0000/g, '').trim();
      if (!val) { if (f.required) errors[f.id] = 'Este campo es obligatorio'; out[`${step.id}.${f.id}`] = { t: f.type === 'user' ? 'user' : f.type === 'date' ? 'date' : 'text', v: '' }; continue; }
      if (f.type === 'text' && val.length > 2000) errors[f.id] = 'Máximo 2000 caracteres';
      if (f.type === 'paragraph' && val.length > 4000) errors[f.id] = 'Máximo 4000 caracteres';
      if (f.type === 'select' && !(f.options || []).includes(val)) errors[f.id] = 'Elige una de las opciones';
      if (f.type === 'date') {
        const m = YMD_RE.exec(val);
        const d = m && new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
        if (!m || !d || d.getUTCDate() !== +m[3]) errors[f.id] = 'Fecha inválida';
      }
      if (f.type === 'user') {
        const t = await access.getUser(val);
        if (!t || t.is_bot || !access.isActive(t) || !(await access.canSeeUser(user, t.id))) errors[f.id] = 'Elige una persona válida';
      }
      out[`${step.id}.${f.id}`] = { t: f.type === 'user' ? 'user' : f.type === 'date' ? 'date' : 'text', v: val };
    }
    out[`${step.id}.submitter`] = { t: 'user', v: user.id };
    return { vars: out, errors };
  }

  async function submitForm(user, runId, values) {
    const p = await pendingForm(user, runId);
    if (!p) throw util.userError('Este formulario ya no está disponible', 404, 'not_found');
    const { vars: answers, errors } = await validateAnswers(user, p.step, values);
    if (Object.keys(errors).length) {
      const e = util.userError('Revisa los campos marcados', 400, 'invalid_form');
      e.fields = errors;
      throw e;
    }
    // claim: only one submission wins
    const claimed = (await db.run(`UPDATE workflow_runs SET status = 'running', waiting_for = NULL, waiting_user = NULL, vars = ?, pc = pc + 1, updated_at = ?
      WHERE id = ? AND status = 'waiting' AND waiting_for = 'form' AND pc = ?`,
    [JSON.stringify({ ...parseJson(p.run.vars, {}), ...answers }), Date.now(), p.run.id, p.run.pc])).changes;
    if (!claimed) throw util.userError('Este formulario ya fue enviado', 409, 'already_submitted');
    await logStep(p.run.id, p.run.pc, p.step, { status: 'done', detail: `${displayName(user)} envió el formulario` });
    await advance(p.run.id);
    return getRun(p.run.id);
  }

  async function cancelForm(user, runId) {
    const p = await pendingForm(user, runId);
    if (!p) return false;
    const ok = (await db.run("UPDATE workflow_runs SET status = 'canceled', waiting_for = NULL, waiting_user = NULL, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'waiting'",
      [Date.now(), Date.now(), p.run.id])).changes;
    if (ok) {
      await logStep(p.run.id, p.run.pc, p.step, { status: 'failed', error: `${displayName(user)} cerró el formulario sin enviarlo` });
      await notifyEditors(p.wf, 'workflow:run', { workflowId: p.wf.id, runId: p.run.id, status: 'canceled' });
    }
    return !!ok;
  }

  async function cancelRunsOf(workflowId) {
    const waiting = await db.all("SELECT id FROM workflow_runs WHERE workflow_id = ? AND status IN ('running','waiting')", [workflowId]);
    for (const r of waiting) {
      await jobs.cancel(`wfrun:${r.id}`);
      await db.run("UPDATE workflow_runs SET status = 'canceled', waiting_for = NULL, waiting_user = NULL, error = ?, finished_at = ?, updated_at = ? WHERE id = ?",
        ['El flujo de trabajo se despublicó', Date.now(), Date.now(), r.id]);
    }
    return waiting.length;
  }

  return {
    bot, botIdIfExists, cachedBotId, listsApi, render, renderValue, evalCondition, startRun, advance, kick, resume, pendingForm, submitForm, cancelForm,
    cancelRunsOf, formPayload, editorIds, currentPosting, notifyEditors, neutralize, getRun, getWf,
  };
}

module.exports = { createEngine };
