// Bizmerk IA settings: feature toggles, models, limits (settings table, key 'ai') and the Anthropic API key
// and provider API keys (ai_secrets table, one row per provider id, AES-256-GCM encrypted with a key file in DATA_DIR). The key never leaves the server.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../../db');
const config = require('../../config');
const providers = require('./providers');

const FEATURES = ['assistant', 'searchbot', 'summaries', 'translate', 'compose'];

// Models an admin can choose. `main` = @Claude and summaries; `fast` = translation, writing help, short tasks.
const MODELS = [
  { id: 'claude-sonnet-5', label: 'Claude Sonnet 5', note: 'Recomendado: rápido y muy capaz' },
  { id: 'claude-opus-5', label: 'Claude Opus 5', note: 'Máxima calidad, más costoso' },
  { id: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5', note: 'El más rápido y económico' },
  { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', note: 'Generación anterior' },
];
const MAX_INSTRUCTIONS = 6000;

const DEFAULTS = Object.freeze({
  features: { assistant: true, searchbot: true, summaries: true, translate: true, compose: true },
  allowGuests: true,
  model: 'claude-sonnet-5',
  fastModel: 'claude-haiku-4-5-20251001',
  dailyLimit: 300, // model calls per person per day (0 = unlimited)
  featureModels: {}, // feature -> model ref overriding main/fast for that feature
  providers: {}, // provider id -> {baseUrl} (only providers with an editable URL: ollama, custom)
  instructions: '', // workspace instructions added to @Claude's system prompt
});

const cleanProviders = (p) => {
  const out = {};
  for (const id of providers.IDS) {
    if (!providers.PROVIDERS[id].editableUrl || !p || !p[id] || !p[id].baseUrl) continue;
    try { out[id] = { baseUrl: providers.cleanBaseUrl(p[id].baseUrl) }; } catch { /* drop invalid */ }
  }
  return out;
};

async function get() {
  const s = (await db.getSetting('ai', null)) || {};
  const features = { ...DEFAULTS.features };
  for (const f of FEATURES) if (s.features && typeof s.features[f] === 'boolean') features[f] = s.features[f];
  return {
    features,
    allowGuests: typeof s.allowGuests === 'boolean' ? s.allowGuests : DEFAULTS.allowGuests,
    model: providers.normalizeRef(s.model) || DEFAULTS.model,
    fastModel: providers.normalizeRef(s.fastModel) || DEFAULTS.fastModel,
    dailyLimit: Number.isInteger(s.dailyLimit) && s.dailyLimit >= 0 ? s.dailyLimit : DEFAULTS.dailyLimit,
    featureModels: Object.fromEntries(FEATURES.map((f) => [f, providers.normalizeRef(s.featureModels && s.featureModels[f])]).filter(([, r]) => r)),
    providers: cleanProviders(s.providers),
    instructions: typeof s.instructions === 'string' ? s.instructions.slice(0, MAX_INSTRUCTIONS) : '',
  };
}

// Validated partial update. Returns the new settings.
async function update(patch = {}) {
  const cur = await get();
  const next = { ...cur, features: { ...cur.features }, featureModels: { ...cur.featureModels }, providers: { ...cur.providers } };
  if (patch.features && typeof patch.features === 'object') {
    for (const f of FEATURES) if (typeof patch.features[f] === 'boolean') next.features[f] = patch.features[f];
  }
  if (typeof patch.allowGuests === 'boolean') next.allowGuests = patch.allowGuests;
  for (const k of ['model', 'fastModel']) {
    if (patch[k] === undefined) continue;
    const ref = providers.normalizeRef(patch[k]);
    if (!ref) throw new Error('bad_model');
    next[k] = ref;
  }
  if (patch.featureModels && typeof patch.featureModels === 'object') {
    for (const [f, v] of Object.entries(patch.featureModels)) {
      if (!FEATURES.includes(f)) continue;
      if (v === null || v === '') { delete next.featureModels[f]; continue; }
      const ref = providers.normalizeRef(v);
      if (!ref) throw new Error('bad_model');
      next.featureModels[f] = ref;
    }
  }
  const urlChanged = [];
  if (patch.providers && typeof patch.providers === 'object') {
    for (const [id, v] of Object.entries(patch.providers)) {
      const p = providers.PROVIDERS[id];
      if (!p || !p.editableUrl || !v || typeof v !== 'object' || v.baseUrl === undefined) continue;
      const before = baseUrlOf(id, cur);
      if (v.baseUrl === null || v.baseUrl === '') delete next.providers[id];
      else next.providers[id] = { baseUrl: providers.cleanBaseUrl(v.baseUrl) }; // throws 'bad_url'
      // A key saved for one server is never sent to a different one: changing the URL forgets the key.
      if (baseUrlOf(id, next) !== before) urlChanged.push(id);
    }
  }
  if (patch.instructions !== undefined) {
    if (typeof patch.instructions !== 'string' || patch.instructions.length > MAX_INSTRUCTIONS) throw new Error('bad_instructions');
    next.instructions = patch.instructions.trim();
  }
  if (patch.dailyLimit !== undefined) {
    const n = Number(patch.dailyLimit);
    if (!Number.isInteger(n) || n < 0 || n > 100000) throw new Error('bad_limit');
    next.dailyLimit = n;
  }
  await db.setSetting('ai', next);
  for (const id of urlChanged) await db.run('DELETE FROM ai_secrets WHERE key = ?', [id]);
  return next;
}

// ---------- API key (encrypted at rest) ----------
function secretKey() {
  const file = path.join(config.DATA_DIR, '.ai-secret');
  try {
    const k = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
    if (k.length === 32) return k;
  } catch { /* create below */ }
  const k = crypto.randomBytes(32);
  fs.mkdirSync(config.DATA_DIR, { recursive: true });
  fs.writeFileSync(file, k.toString('hex'), { mode: 0o600 });
  return k;
}
function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', secretKey(), iv);
  const enc = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return `v1:${iv.toString('hex')}:${c.getAuthTag().toString('hex')}:${enc.toString('hex')}`;
}
function decrypt(value) {
  const [v, iv, tag, data] = String(value || '').split(':');
  if (v !== 'v1' || !iv || !tag || !data) return '';
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', secretKey(), Buffer.from(iv, 'hex'));
    d.setAuthTag(Buffer.from(tag, 'hex'));
    return Buffer.concat([d.update(Buffer.from(data, 'hex')), d.final()]).toString('utf8');
  } catch { return ''; }
}

// Anthropic keys have a known shape; other providers vary (printable, no spaces).
const KEY_RE = { anthropic: /^[A-Za-z0-9_\-]{20,300}$/, other: /^[\x21-\x7e]{8,500}$/ };
const checkProvider = (provider) => { if (!providers.PROVIDERS[provider]) throw new Error('bad_provider'); return provider; };

async function setApiKey(key, actorId, provider = 'anthropic') {
  checkProvider(provider);
  const k = String(key || '').trim();
  if (!(KEY_RE[provider] || KEY_RE.other).test(k)) throw new Error('bad_key');
  await db.run(`INSERT INTO ai_secrets (key, value, last4, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value, last4 = excluded.last4, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  [provider, encrypt(k), k.slice(-4), actorId || null, Date.now()]);
}
async function clearApiKey(provider = 'anthropic') { await db.run('DELETE FROM ai_secrets WHERE key = ?', [checkProvider(provider)]); }

// Providers whose URL an admin can edit (ollama, custom) have no env key: it could be sent to any server.
const envKey = (provider) => { const v = providers.PROVIDERS[provider].env; return v ? String(process.env[v] || '').trim() : ''; };

// The key to use: the one saved by an admin, else the provider's environment variable (e.g. ANTHROPIC_API_KEY).
async function apiKey(provider = 'anthropic') {
  checkProvider(provider);
  const row = await db.get('SELECT value FROM ai_secrets WHERE key = ?', [provider]);
  const saved = row ? decrypt(row.value) : '';
  return saved || envKey(provider);
}
// What admins may see about a key: its source and last 4 characters — never the key itself.
async function keyInfo(provider = 'anthropic') {
  checkProvider(provider);
  const row = await db.get('SELECT last4, updated_at, updated_by FROM ai_secrets WHERE key = ?', [provider]);
  if (row) return { source: 'saved', last4: row.last4, updatedAt: row.updated_at, updatedBy: row.updated_by };
  const env = envKey(provider);
  if (env) return { source: 'env', last4: env.slice(-4), updatedAt: null, updatedBy: null };
  return { source: null, last4: '', updatedAt: null, updatedBy: null };
}

// Base URL for an OpenAI-compatible provider ('' when none, e.g. 'custom' not set up yet).
const baseUrlOf = (provider, cfg) => (cfg && cfg.providers && cfg.providers[provider] && cfg.providers[provider].baseUrl) || providers.PROVIDERS[provider].baseUrl || '';

// Admin view of every provider (no secrets).
async function providersInfo(cfg) {
  const out = [];
  for (const id of providers.IDS) {
    const p = providers.PROVIDERS[id];
    out.push({
      id, label: p.label, kind: p.kind, keyOptional: !!p.keyOptional, editableUrl: !!p.editableUrl, keyHint: p.keyHint || '',
      baseUrl: p.kind === 'openai' ? baseUrlOf(id, cfg) : '', defaultBaseUrl: p.baseUrl || '', models: p.models, key: await keyInfo(id),
    });
  }
  return out;
}

module.exports = { FEATURES, MODELS, DEFAULTS, MAX_INSTRUCTIONS, get, update, setApiKey, clearApiKey, apiKey, keyInfo, baseUrlOf, providersInfo };
