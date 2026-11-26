// Data layer for integrations: apps (bot users), tokens, webhooks, commands, response URLs, delivery log.
// Secrets (tokens, webhook URLs, response URLs) are random and only their sha256 is stored.
const crypto = require('crypto');
const db = require('../../db');
const access = require('../../core/access');
const { newId, sha256, parseJson, AppError } = require('../../core/util');
const scopes = require('./scopes');

const err = (msg, code = 'bad_request', status = 400) => new AppError(msg, { status, code });
const rand = (bytes) => crypto.randomBytes(bytes).toString('base64url');
// PostgreSQL rejects NUL in TEXT columns
const txt = (v, n) => String(v || '').replace(/\u0000/g, '').slice(0, n);

// ---------- team id (stable per workspace, Slack-looking) ----------
async function teamId() {
  const t = await db.getSetting('integrations.teamId', null);
  if (t) return t;
  // read-then-write inside a transaction so two first callers agree on one id
  return db.tx(async () => {
    const cur = await db.getSetting('integrations.teamId', null);
    if (cur) return cur;
    const fresh = `T${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
    await db.setSetting('integrations.teamId', fresh);
    return fresh;
  });
}
const teamName = async () => ((await db.getSetting('workspace', null)) || {}).name || 'Bizmerk';
const teamDomain = async () => (await teamName()).toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'bizmerk';

// ---------- apps ----------
async function appRow(id) { return id ? db.get('SELECT * FROM int_apps WHERE id = ? AND deleted_at IS NULL', [String(id)]) : null; }
async function appByBot(botUserId) { return botUserId ? db.get('SELECT * FROM int_apps WHERE bot_user_id = ? AND deleted_at IS NULL', [String(botUserId)]) : null; }
async function listApps() { return db.all('SELECT * FROM int_apps WHERE deleted_at IS NULL ORDER BY created_at, id'); }

async function appView(a, { secrets = false } = {}) {
  if (!a) return null;
  const bot = await access.getUser(a.bot_user_id);
  const tok = await db.get("SELECT id, hint, created_at, last_used_at, scopes FROM int_tokens WHERE app_id = ? AND kind = 'bot' AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1", [a.id]);
  const channels = await db.all(`SELECT c.id, c.name, c.type FROM channel_members cm JOIN channels c ON c.id = cm.channel_id
    WHERE cm.user_id = ? AND c.type IN ('public','private') ORDER BY c.name`, [a.bot_user_id]);
  const commands = (await db.all('SELECT * FROM int_commands WHERE app_id = ? ORDER BY command', [a.id])).map(commandView);
  return {
    id: a.id,
    name: a.name,
    description: a.description,
    botUserId: a.bot_user_id,
    avatarUrl: bot && bot.avatar_file_id ? `/files/${bot.avatar_file_id}` : null,
    createdBy: a.created_by,
    createdAt: a.created_at,
    scopes: parseJson(a.scopes, []),
    eventsUrl: a.events_url || '',
    eventsEnabled: !!a.events_enabled,
    eventsVerifiedAt: a.events_verified_at || null,
    botEvents: parseJson(a.bot_events, []),
    interactivityUrl: a.interactivity_url || '',
    disabled: !!a.disabled,
    token: tok ? { id: tok.id, hint: tok.hint, createdAt: tok.created_at, lastUsedAt: tok.last_used_at } : null,
    channels,
    commands,
    ...(secrets ? { signingSecret: a.signing_secret, verificationToken: a.verification_token } : {}),
  };
}

// ---------- tokens ----------
/** Create a token. Returns {row, secret}. The secret is only available here. */
async function createToken({ kind, userId, appId = null, name = '', scopes: sc = [], createdBy = null }) {
  const secret = `${kind === 'bot' ? 'xoxb' : 'xoxp'}-${rand(6)}-${rand(24)}`;
  const id = newId('tok');
  await db.run(`INSERT INTO int_tokens (id, token_hash, kind, app_id, user_id, name, hint, scopes, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  [id, sha256(secret), kind, appId, userId, txt(name, 80), secret.slice(-4), JSON.stringify(scopes.clean(sc, kind)), createdBy, Date.now()]);
  return { row: await db.get('SELECT * FROM int_tokens WHERE id = ?', [id]), secret };
}

function tokenView(t) {
  return {
    id: t.id, kind: t.kind, name: t.name, hint: t.hint, scopes: parseJson(t.scopes, []), appId: t.app_id, userId: t.user_id,
    createdAt: t.created_at, lastUsedAt: t.last_used_at, revoked: !!t.revoked_at,
  };
}

/**
 * Resolve a raw bearer token -> {token, user, app, scopes} or null. Revoked tokens, deactivated users, disabled or
 * deleted apps and personal tokens of guests never authenticate.
 */
async function resolveToken(raw) {
  const s = String(raw || '').trim();
  if (!/^xox[bp]-[A-Za-z0-9_-]{4,120}-[A-Za-z0-9_-]{8,200}$/.test(s)) return null;
  const t = await db.get('SELECT * FROM int_tokens WHERE token_hash = ? AND revoked_at IS NULL', [sha256(s)]);
  if (!t) return null;
  const user = await access.getUser(t.user_id);
  if (!user || !access.isActive(user)) return null;
  let app = null;
  if (t.kind === 'bot') {
    app = await appRow(t.app_id);
    if (!app || app.disabled || !user.is_bot) return null;
  } else if (user.is_bot || access.isGuest(user)) return null; // guests (clients) never hold API/MCP credentials
  if (!t.last_used_at || Date.now() - t.last_used_at > 60e3) await db.run('UPDATE int_tokens SET last_used_at = ? WHERE id = ?', [Date.now(), t.id]);
  return { token: t, user, app, scopes: new Set(parseJson(t.scopes, [])) };
}

// ---------- webhooks ----------
async function createWebhook({ channelId, name = '', iconEmoji = '', appId = null, createdBy }) {
  const secret = `${rand(9)}${rand(18)}`;
  const id = newId('whk');
  await db.run(`INSERT INTO int_webhooks (id, token_hash, hint, channel_id, app_id, name, icon_emoji, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  [id, sha256(secret), secret.slice(-4), channelId, appId, txt(name, 80), txt(iconEmoji, 64), createdBy, Date.now()]);
  return { row: await db.get('SELECT * FROM int_webhooks WHERE id = ?', [id]), secret };
}
const webhookBySecret = async (secret) => (/^[A-Za-z0-9_-]{20,80}$/.test(String(secret || ''))
  ? db.get('SELECT * FROM int_webhooks WHERE token_hash = ? AND revoked_at IS NULL', [sha256(secret)]) : null);
async function webhookView(w) {
  const ch = await access.getChannel(w.channel_id);
  const by = w.created_by ? await access.getUser(w.created_by) : null;
  return {
    id: w.id, channelId: w.channel_id, channelName: ch ? ch.name : '', channelType: ch ? ch.type : '', name: w.name, iconEmoji: w.icon_emoji,
    hint: w.hint, createdBy: w.created_by, createdByName: by ? (by.display_name || by.name) : '', createdAt: w.created_at, lastUsedAt: w.last_used_at,
    uses: w.uses, revoked: !!w.revoked_at,
  };
}

// ---------- commands ----------
function commandView(c) {
  return { id: c.id, command: c.command, appId: c.app_id, url: c.url, description: c.description, usageHint: c.usage_hint, createdAt: c.created_at };
}
const commandByName = async (name) => db.get('SELECT * FROM int_commands WHERE command = ?', [String(name || '').toLowerCase()]);

// ---------- response URLs ----------
async function createResponseUrl({ appId, userId, channelId, parentId = null, messageId = null, ephemeralId = null, command = null }) {
  const secret = rand(24);
  const now = Date.now();
  await db.run(`INSERT INTO int_response_urls (token_hash, app_id, user_id, channel_id, parent_id, message_id, ephemeral_id, command, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [sha256(secret), appId, userId, channelId, parentId, messageId, ephemeralId, command, now + 30 * 60e3, now]);
  if (Math.random() < 0.05) await db.run('DELETE FROM int_response_urls WHERE expires_at < ?', [now]);
  return secret;
}
// Consume one use (max 5). Returns the row or null. The conditional UPDATE is atomic: never more than 5 uses.
async function useResponseUrl(secret) {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(String(secret || ''))) return null;
  const h = sha256(secret);
  const r = await db.run('UPDATE int_response_urls SET uses = uses + 1 WHERE token_hash = ? AND uses < 5 AND expires_at > ? RETURNING *', [h, Date.now()]);
  return r.changes ? r.rows[0] : null;
}

// ---------- deliveries ----------
async function logDelivery({ appId, kind, eventType = '', status = 'pending', httpStatus = null, error = null, attempts = 0 }) {
  const id = newId('dlv');
  const now = Date.now();
  await db.run(`INSERT INTO int_deliveries (id, app_id, kind, event_type, status, http_status, attempts, error, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id, appId, kind, eventType, status, httpStatus, attempts, error ? txt(error, 300) : null, now, now]);
  if (Math.random() < 0.05) {
    await db.run(`DELETE FROM int_deliveries WHERE app_id = ? AND id NOT IN (SELECT id FROM int_deliveries WHERE app_id = ? ORDER BY created_at DESC LIMIT 200)`, [appId, appId]);
  }
  return id;
}
async function updateDelivery(id, { status, httpStatus = null, error = null, attempts }) {
  await db.run('UPDATE int_deliveries SET status = ?, http_status = ?, error = ?, attempts = COALESCE(?::bigint, attempts), updated_at = ? WHERE id = ?',
    [status, httpStatus, error ? txt(error, 300) : null, attempts ?? null, Date.now(), id]);
}
const listDeliveries = async (appId, limit = 50) => (await db.all('SELECT * FROM int_deliveries WHERE app_id = ? ORDER BY created_at DESC, id DESC LIMIT ?', [appId, limit]))
  .map((d) => ({ id: d.id, kind: d.kind, eventType: d.event_type, status: d.status, httpStatus: d.http_status, attempts: d.attempts, error: d.error, at: d.created_at, updatedAt: d.updated_at }));

// ---------- message meta (bot identity per message) ----------
async function setMessageMeta(messageId, { appId = null, webhookId = null, username = '', iconEmoji = '', iconUrl = '' }) {
  await db.run(`INSERT INTO int_message_meta (message_id, app_id, webhook_id, username, icon_emoji, icon_url) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(message_id) DO UPDATE SET app_id = excluded.app_id, webhook_id = excluded.webhook_id, username = excluded.username,
    icon_emoji = excluded.icon_emoji, icon_url = excluded.icon_url`,
  [messageId, appId, webhookId, txt(username, 80), txt(iconEmoji, 64), txt(iconUrl, 2000)]);
}

module.exports = {
  err, rand, txt, teamId, teamName, teamDomain, appRow, appByBot, listApps, appView, createToken, tokenView, resolveToken, createWebhook,
  webhookBySecret, webhookView, commandView, commandByName, createResponseUrl, useResponseUrl, logDelivery, updateDelivery, listDeliveries,
  setMessageMeta,
};
