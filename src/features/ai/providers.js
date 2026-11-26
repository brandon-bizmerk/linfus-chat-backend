// AI providers for Bizmerk IA. Anthropic goes through its SDK (llm.js); every other provider speaks the
// OpenAI-compatible Chat Completions API, adapted here so llm.js keeps one Anthropic-shaped tool loop.
// A model reference ("ref") is "provider:model" (e.g. "openai:gpt-5-mini", "ollama:llama3.1:8b");
// bare Claude ids ("claude-sonnet-5") mean Anthropic, for compatibility with settings saved before providers.

const PROVIDERS = {
  anthropic: { label: 'Anthropic (Claude)', kind: 'anthropic', env: 'ANTHROPIC_API_KEY', keyHint: 'sk-ant-…',
    models: ['claude-sonnet-5', 'claude-opus-5', 'claude-haiku-4-5-20251001', 'claude-sonnet-4-6'] },
  openai: { label: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', env: 'OPENAI_API_KEY', keyHint: 'sk-…',
    models: ['gpt-5', 'gpt-5-mini', 'gpt-4.1', 'gpt-4.1-mini'] },
  gemini: { label: 'Google Gemini', kind: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', env: 'GEMINI_API_KEY', keyHint: 'AIza…',
    models: ['gemini-2.5-pro', 'gemini-2.5-flash'] },
  deepseek: { label: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com/v1', env: 'DEEPSEEK_API_KEY', keyHint: 'sk-…',
    models: ['deepseek-chat', 'deepseek-reasoner'] },
  xai: { label: 'xAI (Grok)', kind: 'openai', baseUrl: 'https://api.x.ai/v1', env: 'XAI_API_KEY', keyHint: 'xai-…',
    models: ['grok-4', 'grok-3-mini'] },
  mistral: { label: 'Mistral', kind: 'openai', baseUrl: 'https://api.mistral.ai/v1', env: 'MISTRAL_API_KEY', keyHint: '',
    models: ['mistral-large-latest', 'mistral-small-latest'] },
  groq: { label: 'Groq', kind: 'openai', baseUrl: 'https://api.groq.com/openai/v1', env: 'GROQ_API_KEY', keyHint: 'gsk_…',
    models: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'] },
  openrouter: { label: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', env: 'OPENROUTER_API_KEY', keyHint: 'sk-or-…',
    models: ['anthropic/claude-sonnet-5', 'openai/gpt-5-mini', 'google/gemini-2.5-flash'] },
  ollama: { label: 'Ollama (local)', kind: 'openai', baseUrl: 'http://localhost:11434/v1', env: null, keyHint: '',
    keyOptional: true, editableUrl: true, models: ['llama3.1:8b', 'qwen2.5:7b', 'mistral'] },
  custom: { label: 'Compatible con OpenAI (personalizado)', kind: 'openai', baseUrl: '', env: null, keyHint: '',
    keyOptional: true, editableUrl: true, models: [] },
};
const IDS = Object.keys(PROVIDERS);

const MAX_LINE = 1024 * 1024; // one SSE line; a sane provider sends small events
const MAX_TEXT = 1024 * 1024; // answer text / tool arguments / non-streamed body from a provider
const tooBig = () => Object.assign(new Error('respuesta del proveedor demasiado grande'), { status: 502 });
const MODEL_RE = /^[\w.\-:/@]{1,120}$/;

// "provider:model" | bare "claude-…" -> {provider, model}; anything else -> null.
function parseRef(ref) {
  const s = String(ref || '').trim();
  if (!s) return null;
  const i = s.indexOf(':');
  if (i > 0 && PROVIDERS[s.slice(0, i)]) {
    const provider = s.slice(0, i);
    const model = s.slice(i + 1);
    return MODEL_RE.test(model) ? { provider, model } : null;
  }
  return /^claude-[\w.\-]{1,100}$/.test(s) ? { provider: 'anthropic', model: s } : null;
}
// Canonical form: Anthropic refs stay bare (what older settings stored), the rest carry their provider.
const toRef = ({ provider, model }) => (provider === 'anthropic' ? model : `${provider}:${model}`);
const normalizeRef = (ref) => { const p = parseRef(ref); return p ? toRef(p) : null; };

// Hosts where plain http is acceptable: this machine and private LAN addresses (e.g. Ollama on another PC).
const LOCAL_HOST = /^(localhost|[\w-]+\.local|127(\.\d{1,3}){3}|10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}|\[::1\]|\[f[cd][0-9a-f:]*\])$/i;
// Never: link-local / cloud metadata endpoints.
const BLOCKED_HOST = /^(169\.254(\.\d{1,3}){2}|\[fe80:[0-9a-f:]*\]|metadata(\.google\.internal)?|0\.0\.0\.0)$/i;

// Admin-entered base URL: https (http only for local / LAN hosts), no credentials, query or fragment; no trailing
// slash. Throws 'bad_url'.
function cleanBaseUrl(u) {
  let url;
  try { url = new URL(String(u || '').trim()); } catch { throw new Error('bad_url'); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('bad_url');
  const host = url.hostname.toLowerCase();
  if (BLOCKED_HOST.test(host)) throw new Error('bad_url');
  if (url.protocol === 'http:' && !LOCAL_HOST.test(host)) throw new Error('bad_url');
  return url.toString().replace(/\/+$/, '');
}

let fetchImpl = (...a) => fetch(...a);
function setFetch(fn) { fetchImpl = typeof fn === 'function' ? fn : (...a) => fetch(...a); }

// Anthropic {system, messages} -> OpenAI chat messages (tool_use -> tool_calls, tool_result -> role 'tool').
function toOpenAIMessages(system, messages) {
  const sys = Array.isArray(system) ? system.map((b) => b.text || '').join('\n\n') : String(system || '');
  const out = sys ? [{ role: 'system', content: sys }] : [];
  for (const m of messages || []) {
    if (!Array.isArray(m.content)) { out.push({ role: m.role, content: String(m.content ?? '') }); continue; }
    const text = m.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    if (m.role === 'assistant') {
      const calls = m.content.filter((b) => b.type === 'tool_use').map((b) => ({
        id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input || {}) },
      }));
      out.push({ role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    for (const b of m.content) {
      if (b.type === 'tool_result') {
        const c = Array.isArray(b.content) ? b.content.map((x) => x.text || '').join('') : String(b.content ?? '');
        out.push({ role: 'tool', tool_call_id: b.tool_use_id, content: b.is_error ? `Error: ${c}` : c });
      }
    }
    if (text) out.push({ role: 'user', content: text });
  }
  return out;
}

const toOpenAITools = (tools) => tools.map((t) => ({
  type: 'function', function: { name: t.name, description: t.description || '', parameters: t.input_schema || { type: 'object', properties: {} } },
}));

const STOP = { stop: 'end_turn', tool_calls: 'tool_use', function_call: 'tool_use', length: 'max_tokens', content_filter: 'refusal' };

async function httpError(res) {
  let msg = `HTTP ${res.status}`;
  try {
    const body = await res.text();
    const j = JSON.parse(body);
    msg = (j.error && (j.error.message || j.error)) || j.message || msg;
  } catch { /* not JSON */ }
  return Object.assign(new Error(String(msg).slice(0, 300)), { status: res.status });
}

/**
 * One streamed turn against an OpenAI-compatible endpoint.
 * params: Anthropic-shaped {model, max_tokens, system, messages, tools?, tool_choice?}.
 * Returns {content, stop_reason, usage} shaped like an Anthropic message. onText(fullTextSoFar).
 */
async function openaiTurn({ baseUrl, apiKey, params, signal, onText }) {
  const body = {
    model: params.model,
    messages: toOpenAIMessages(params.system, params.messages),
    max_tokens: params.max_tokens,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (params.tools && params.tools.length) {
    body.tools = toOpenAITools(params.tools);
    if (params.tool_choice && params.tool_choice.type === 'none') body.tool_choice = 'none';
  }
  const headers = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  // redirect: 'error' — never re-send the key (or the conversation) to another host
  const res = await fetchImpl(`${baseUrl}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body), signal, redirect: 'error' });
  if (!res.ok) throw await httpError(res);

  let text = '';
  let finish = null;
  let usage = null;
  const calls = []; // by index: {id, name, args}
  const handle = (data) => {
    if (data === '[DONE]') return;
    let j;
    try { j = JSON.parse(data); } catch { return; }
    if (j.error) throw Object.assign(new Error(String(j.error.message || 'error')), { status: Number(j.error.code) || 502 });
    if (j.usage) usage = j.usage;
    const ch = j.choices && j.choices[0];
    if (!ch) return;
    const d = ch.delta || ch.message || {};
    if (typeof d.content === 'string' && d.content) {
      text += d.content;
      if (text.length > MAX_TEXT) throw tooBig();
      if (onText) onText(text);
    }
    for (const tc of d.tool_calls || []) {
      const i = Number.isInteger(tc.index) ? tc.index : calls.length;
      const c = calls[i] || (calls[i] = { id: '', name: '', args: '' });
      if (tc.id) c.id = tc.id;
      if (tc.function && tc.function.name) c.name += tc.function.name;
      if (tc.function && tc.function.arguments) c.args += tc.function.arguments;
      if (c.args.length > MAX_TEXT || c.name.length > 200 || calls.length > 32) throw tooBig();
    }
    if (ch.finish_reason) finish = ch.finish_reason;
  };

  const ctype = String(res.headers.get('content-type') || '');
  if (!/event-stream/.test(ctype)) { // server ignored stream:true
    const body = await res.text();
    if (body.length > MAX_TEXT * 2) throw tooBig();
    handle(body);
  } else {
    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      if (buf.length > MAX_LINE) throw tooBig();
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (line.startsWith('data:')) handle(line.slice(5).trim());
      }
    }
    if (buf.startsWith('data:')) handle(buf.slice(5).trim());
  }

  const content = [];
  if (text) content.push({ type: 'text', text });
  calls.forEach((c, i) => {
    if (!c || !c.name) return;
    let input = {};
    try { input = c.args ? JSON.parse(c.args) : {}; } catch { input = {}; }
    content.push({ type: 'tool_use', id: c.id || `call_${i}`, name: c.name, input: input && typeof input === 'object' ? input : {} });
  });
  const hasTools = content.some((b) => b.type === 'tool_use');
  const u = usage || {};
  return {
    content,
    stop_reason: hasTools ? 'tool_use' : (STOP[finish] || 'end_turn'),
    usage: {
      input_tokens: u.prompt_tokens || 0,
      output_tokens: u.completion_tokens || 0,
      cache_read_input_tokens: (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0,
      cache_creation_input_tokens: 0,
    },
  };
}

module.exports = { PROVIDERS, IDS, parseRef, toRef, normalizeRef, cleanBaseUrl, toOpenAIMessages, openaiTurn, setFetch };
