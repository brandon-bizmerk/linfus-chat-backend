// Model access for Bizmerk IA: Anthropic client (lazy-loaded SDK, injectable for tests) or any OpenAI-compatible
// provider (providers.js), one streaming tool-use loop for both,
// timeouts, usage accounting, per-person limits and Spanish error messages.
const db = require('../../db');
const { AppError } = require('../../core/util');
const settings = require('./settings');
const providers = require('./providers');

let factoryOverride = null; // tests: setClientFactory((apiKey) => mockClient)
let sdk = null;
const clients = new Map(); // apiKey -> Anthropic client

function setClientFactory(fn) { factoryOverride = typeof fn === 'function' ? fn : null; clients.clear(); }

async function loadSdk() {
  if (!sdk) sdk = await import('@anthropic-ai/sdk'); // the SDK ships ESM + CJS; dynamic import keeps startup lean
  return sdk;
}

async function getClient(apiKey) {
  if (factoryOverride) return factoryOverride(apiKey);
  let c = clients.get(apiKey);
  if (!c) {
    const { default: Anthropic } = await loadSdk();
    c = new Anthropic({ apiKey, maxRetries: 2, timeout: 120_000 });
    clients.clear(); // only keep the current key's client
    clients.set(apiKey, c);
  }
  return c;
}

// Which model a call uses: an explicit ref, else the feature's override, else main / fast.
function pickRef(cfg, o = {}) {
  if (o.ref) return o.ref;
  const f = o.guardFeature;
  if (f && cfg.featureModels && cfg.featureModels[f]) return cfg.featureModels[f];
  return o.fast ? cfg.fastModel : cfg.model;
}

// Can a call to `ref` be made? Anthropic: a key (or a test client). Others: a base URL and a key unless optional.
async function canCall(ref, cfg) {
  const p = providers.parseRef(ref);
  if (!p) return false;
  if (p.provider === 'anthropic') return !!(factoryOverride || (await settings.apiKey('anthropic')));
  if (!settings.baseUrlOf(p.provider, cfg)) return false;
  return !!(providers.PROVIDERS[p.provider].keyOptional || (await settings.apiKey(p.provider)));
}

const isConfigured = async () => { const cfg = await settings.get(); return canCall(cfg.model, cfg); };

const E = {
  notConfigured: () => new AppError('La IA no está configurada — pide a un admin que agregue la clave.', { status: 503, code: 'ai_not_configured' }),
  disabled: () => new AppError('Un admin desactivó esta función de IA en el espacio de trabajo.', { status: 403, code: 'ai_disabled' }),
  guests: () => new AppError('La IA no está disponible para invitados en este espacio de trabajo.', { status: 403, code: 'ai_guests_disabled' }),
  limit: () => new AppError('Alcanzaste el límite diario de uso de la IA. Vuelve a intentarlo mañana.', { status: 429, code: 'ai_daily_limit' }),
  busy: () => new AppError('Ya tienes solicitudes de IA en curso. Espera a que terminen.', { status: 429, code: 'ai_busy' }),
  timeout: () => new AppError('La IA tardó demasiado en responder. Intenta de nuevo.', { status: 504, code: 'ai_timeout' }),
  badKey: () => new AppError('La clave de la IA no es válida o fue revocada — pide a un admin que la revise.', { status: 502, code: 'ai_bad_key' }),
  rate: () => new AppError('La IA está recibiendo demasiadas solicitudes. Intenta en un momento.', { status: 429, code: 'ai_rate_limited' }),
  overloaded: () => new AppError('El servicio de IA está saturado. Intenta en un momento.', { status: 503, code: 'ai_overloaded' }),
  refusal: () => new AppError('La IA no puede ayudar con esa solicitud.', { status: 422, code: 'ai_refusal' }),
  modelNotFound: () => new AppError('El modelo configurado no existe o no está disponible con esa clave — pide a un admin que revise la configuración de IA.', { status: 502, code: 'ai_model_not_found' }),
  unreachable: () => new AppError('No se pudo conectar con el proveedor de IA (¿está encendido Ollama o el servidor configurado?).', { status: 502, code: 'ai_unreachable' }),
  failed: () => new AppError('No se pudo completar la solicitud de IA. Intenta de nuevo.', { status: 502, code: 'ai_failed' }),
  cancelled: () => new AppError('La solicitud de IA se canceló.', { status: 499, code: 'ai_cancelled' }),
};

// Map SDK errors (typed classes; plain objects with a status for injected clients) to Spanish AppErrors.
function mapError(e) {
  if (e && e.expose) return e;
  if (e && e.__aiCancelled) return E.cancelled(); // caller's signal (e.g. the question was deleted)
  const S = sdk || {};
  const is = (name) => S[name] && e instanceof S[name];
  if (is('APIUserAbortError') || (e && e.name === 'AbortError') || (e && e.__aiTimeout)) return E.timeout();
  if (is('APIConnectionTimeoutError')) return E.timeout();
  if (is('AuthenticationError') || is('PermissionDeniedError')) return E.badKey();
  if (is('RateLimitError')) return E.rate();
  if (is('NotFoundError')) return E.modelNotFound();
  const code = e && ((e.cause && e.cause.code) || e.code);
  if (is('APIConnectionError') || ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'EHOSTUNREACH'].includes(code)
    || (e && e.name === 'TypeError' && /fetch failed/i.test(e.message || ''))) return E.unreachable();
  const status = e && Number(e.status);
  if (status === 401 || status === 403) return E.badKey();
  if (status === 404) return E.modelNotFound();
  if (status === 429) return E.rate();
  if (status === 529 || status === 503) return E.overloaded();
  console.error('[ai] model call failed:', e && (e.message || e));
  return E.failed();
}

// ---------- usage & limits ----------
const pad = (n) => String(n).padStart(2, '0');
const dayOf = (t = Date.now()) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

async function recordUsage(userId, feature, model, usage) {
  const u = usage || {};
  try {
    await db.run(`INSERT INTO ai_usage (day, user_id, feature, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [dayOf(), userId || null, feature, model, u.input_tokens || 0, u.output_tokens || 0, u.cache_read_input_tokens || 0, u.cache_creation_input_tokens || 0, Date.now()]);
  } catch (e) { console.error('[ai] usage', e.message); }
}

async function usedToday(userId) {
  return (await db.get('SELECT COUNT(*) AS n FROM ai_usage WHERE user_id = ? AND day = ?', [userId, dayOf()])).n;
}

const inflight = new Map(); // userId -> running requests
const MAX_INFLIGHT = 3;

// Throws the right Spanish error if `user` may not use `feature` right now.
async function guard(user, feature, o = {}) {
  const cfg = await settings.get();
  if (feature && cfg.features[feature] === false) throw E.disabled();
  if (user && user.role === 'guest' && !cfg.allowGuests) throw E.guests();
  if (!(await canCall(pickRef(cfg, { ...o, guardFeature: feature }), cfg))) throw E.notConfigured();
  if (user && cfg.dailyLimit && (await usedToday(user.id)) >= cfg.dailyLimit) throw E.limit();
  if (user && (inflight.get(user.id) || 0) >= MAX_INFLIGHT) throw E.busy();
  return cfg;
}

/**
 * run({user, feature, fast, system, messages, tools, runTool, onText, onTool, maxTokens, timeoutMs, maxTurns, signal})
 * Streams one model turn at a time; executes client tools (runTool(name, input) -> string) until the model answers.
 * onText(textOfCurrentTurn) receives the growing answer; text written before a tool call is dropped (status is
 * shown instead). o.ref forces a model ref (admin test). Returns {text, model (ref), provider, stopReason}.
 */
async function run(o) {
  const cfg = await guard(o.user, o.guardFeature === undefined ? null : o.guardFeature, { fast: o.fast, ref: o.ref });
  const ref = pickRef(cfg, o);
  const parsed = providers.parseRef(ref);
  if (!parsed) throw E.notConfigured();
  const model = parsed.model;
  const kind = providers.PROVIDERS[parsed.provider].kind;
  const uid = o.user ? o.user.id : null;
  if (uid) inflight.set(uid, (inflight.get(uid) || 0) + 1); // counted right after the checks
  // turn(params, signal, onText) -> Anthropic-shaped {content, stop_reason, usage}
  let turnFn;
  try {
    if (kind === 'anthropic') {
      const client = await getClient(await settings.apiKey('anthropic'));
      turnFn = async (params, signal, onText) => {
        const stream = client.messages.stream(params, { signal });
        let text = '';
        for await (const ev of stream) {
          if (ev && ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') {
            text += ev.delta.text;
            if (onText) onText(text);
          }
        }
        return stream.finalMessage();
      };
    } else {
      const baseUrl = settings.baseUrlOf(parsed.provider, cfg);
      const apiKey = await settings.apiKey(parsed.provider);
      turnFn = (params, signal, onText) => providers.openaiTurn({
        baseUrl, apiKey, signal, onText,
        params: { ...params, tools: params.tools && params.tools.map(({ eager_input_streaming, cache_control, ...t }) => t) },
      });
    }
  } catch (e) {
    if (uid) { const n = (inflight.get(uid) || 1) - 1; if (n <= 0) inflight.delete(uid); else inflight.set(uid, n); }
    throw mapError(e);
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, o.timeoutMs || 90_000);
  timer.unref?.();
  // o.signal: the caller can stop the model (and its billing) early, e.g. when the question is deleted.
  const external = o.signal || null;
  const onExternalAbort = () => controller.abort();
  if (external) { if (external.aborted) controller.abort(); else external.addEventListener('abort', onExternalAbort, { once: true }); }
  const cancelled = () => !!(external && external.aborted && !timedOut);
  const convo = [...o.messages];
  const maxTurns = o.maxTurns || 6;
  try {
    for (let turn = 1; ; turn++) {
      if (cancelled()) throw Object.assign(new Error('cancelled'), { __aiCancelled: true });
      const last = turn >= maxTurns;
      const params = {
        model,
        max_tokens: o.maxTokens || 4096,
        system: [{ type: 'text', text: o.system, cache_control: { type: 'ephemeral' } }], // tools + system are a stable, cacheable prefix
        messages: convo,
      };
      if (o.tools && o.tools.length) {
        params.tools = o.tools;
        if (last) params.tool_choice = { type: 'none' }; // last turn: answer with what was gathered
      }
      let text = '';
      let final;
      try {
        final = await turnFn(params, controller.signal, (t) => { text = t; if (o.onText) o.onText(t); });
      } catch (e) {
        if (cancelled()) e.__aiCancelled = true;
        else if (controller.signal.aborted) e.__aiTimeout = true;
        throw e;
      }
      await recordUsage(uid, o.feature, ref, final.usage);
      const content = Array.isArray(final.content) ? final.content : [];
      if (final.stop_reason === 'refusal') throw E.refusal();
      const toolUses = content.filter((b) => b.type === 'tool_use');
      if (final.stop_reason === 'tool_use' && toolUses.length && o.runTool && !last) {
        if (o.onTool) o.onTool(toolUses);
        const results = [];
        for (const tu of toolUses) {
          let out; let isError = false;
          try {
            out = await o.runTool(tu.name, tu.input && typeof tu.input === 'object' ? tu.input : {});
          } catch (e) {
            isError = true;
            out = e && e.expose ? e.message : 'La herramienta falló.';
            if (!(e && e.expose)) console.error('[ai] tool', tu.name, e);
          }
          results.push({ type: 'tool_result', tool_use_id: tu.id, content: String(out ?? ''), ...(isError ? { is_error: true } : {}) });
        }
        convo.push({ role: 'assistant', content }); // pass content back unchanged (incl. any thinking blocks)
        convo.push({ role: 'user', content: results }); // all results in one user message
        continue;
      }
      const finalText = content.filter((b) => b.type === 'text').map((b) => b.text).join('') || text;
      return { text: finalText.trim(), model: ref, provider: parsed.provider, stopReason: final.stop_reason };
    }
  } catch (e) {
    throw mapError(e);
  } finally {
    clearTimeout(timer);
    if (external) external.removeEventListener('abort', onExternalAbort);
    if (uid) { const n = (inflight.get(uid) || 1) - 1; if (n <= 0) inflight.delete(uid); else inflight.set(uid, n); }
  }
}

// Admin dashboard numbers.
async function usageStats(days = 30) {
  const d = Math.min(Math.max(Number(days) || 30, 1), 365);
  const since = dayOf(Date.now() - (d - 1) * 86400e3);
  const sum = 'SUM(input_tokens) AS input, SUM(output_tokens) AS output, SUM(cache_read_tokens) AS "cacheRead", COUNT(*) AS requests';
  return {
    since,
    days: d,
    totals: await db.get(`SELECT ${sum} FROM ai_usage WHERE day >= ?`, [since]),
    byDay: await db.all(`SELECT day, ${sum} FROM ai_usage WHERE day >= ? GROUP BY day ORDER BY day`, [since]),
    byUser: await db.all(`SELECT user_id AS "userId", ${sum} FROM ai_usage WHERE day >= ? GROUP BY user_id ORDER BY (SUM(input_tokens) + SUM(output_tokens)) DESC LIMIT 100`, [since]),
    byFeature: await db.all(`SELECT feature, ${sum} FROM ai_usage WHERE day >= ? GROUP BY feature ORDER BY requests DESC`, [since]),
    byModel: await db.all(`SELECT model, ${sum} FROM ai_usage WHERE day >= ? GROUP BY model ORDER BY requests DESC`, [since]),
  };
}

module.exports = { setClientFactory, getClient, isConfigured, canCall, pickRef, guard, run, mapError, recordUsage, usageStats, usedToday, dayOf, E };
