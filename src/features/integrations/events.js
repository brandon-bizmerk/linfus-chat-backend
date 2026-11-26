// Events API: per-app subscriptions delivered to the app's Request URL as Slack "event_callback" envelopes, signed
// with X-Slack-Signature / X-Slack-Request-Timestamp. Delivery runs through the jobs scheduler (retries with backoff,
// X-Slack-Retry-Num / X-Slack-Retry-Reason). An app only receives events from conversations its bot belongs to
// (channel_created: public channels only) — so private channels, DMs and guest conversations never leak.
const crypto = require('crypto');
const db = require('../../db');
const access = require('../../core/access');
const { parseJson } = require('../../core/util');
const store = require('./store');
const scopes = require('./scopes');
const outbound = require('./outbound');
const fmt = require('./slackfmt');
const emoji = require('./emoji');

// scope: what the app needs to receive the event (by conversation type when it varies) — like Slack, an event never
// carries data the app could not read through the Web API.
const EVENTS = [
  { id: 'message.channels', label: 'Mensajes en canales públicos donde está la app', scope: 'channels:history' },
  { id: 'message.groups', label: 'Mensajes en canales privados donde está la app', scope: 'groups:history' },
  { id: 'message.im', label: 'Mensajes directos con la app', scope: 'im:history' },
  { id: 'message.mpim', label: 'Mensajes en grupos donde está la app', scope: 'mpim:history' },
  { id: 'app_mention', label: 'Cuando alguien menciona a la app', scope: 'channels:history', byType: 'history' },
  { id: 'reaction_added', label: 'Reacción agregada', scope: 'reactions:read' },
  { id: 'reaction_removed', label: 'Reacción quitada', scope: 'reactions:read' },
  { id: 'member_joined_channel', label: 'Alguien se unió a un canal donde está la app', scope: 'channels:read', byType: 'read' },
  { id: 'member_left_channel', label: 'Alguien salió de un canal donde está la app', scope: 'channels:read', byType: 'read' },
  { id: 'channel_created', label: 'Se creó un canal público', scope: 'channels:read' },
];
const EVENT_IDS = new Set(EVENTS.map((e) => e.id));
const MSG_EVENT = { public: 'message.channels', private: 'message.groups', dm: 'message.im', group: 'message.mpim' };
const CH_TYPE = { public: 'channel', private: 'group', dm: 'im', group: 'mpim' };

const cleanEvents = (list) => [...new Set((Array.isArray(list) ? list : []).map(String).filter((e) => EVENT_IDS.has(e)))];

// Scope an app needs to receive `type` from a conversation of `chType` (null = the event's base scope).
function scopeFor(type, chType = null) {
  const ev = EVENTS.find((e) => e.id === type);
  if (!ev) return null;
  if (chType && ev.byType === 'history') return scopes.historyScope(chType);
  if (chType && ev.byType === 'read') return scopes.readScope(chType);
  return ev.scope;
}
// Scopes to add when subscribing (Slack adds them for you). Events that depend on the conversation type need all.
function requiredScopes(list) {
  const out = new Set();
  for (const type of cleanEvents(list)) {
    const ev = EVENTS.find((e) => e.id === type);
    if (ev.byType === 'history') ['public', 'private', 'dm', 'group'].forEach((t) => out.add(scopes.historyScope(t)));
    else if (ev.byType === 'read') ['public', 'private'].forEach((t) => out.add(scopes.readScope(t)));
    else out.add(ev.scope);
  }
  return [...out];
}
const hasScope = (app, scope) => parseJson(app.scopes, []).includes(scope);

// Apps listening for `type` (verified URL, enabled, not disabled) that hold the scope it needs for `chType`.
async function subscribers(type, chType = null) {
  const need = scopeFor(type, chType);
  return (await db.all("SELECT * FROM int_apps WHERE deleted_at IS NULL AND disabled = 0 AND events_enabled = 1 AND events_url IS NOT NULL AND events_verified_at IS NOT NULL AND bot_events LIKE ? ORDER BY created_at, id", [`%"${type}"%`]))
    .filter((a) => parseJson(a.bot_events, []).includes(type) && (!need || hasScope(a, need)));
}

async function envelope(app, event) {
  const now = Math.floor(Date.now() / 1000);
  const team = await store.teamId();
  return {
    token: app.verification_token,
    team_id: team,
    api_app_id: app.id,
    event: { ...event, event_ts: event.event_ts || `${now}.000000` },
    type: 'event_callback',
    event_id: `Ev${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
    event_time: now,
    authorizations: [{ team_id: team, user_id: app.bot_user_id, is_bot: true, is_enterprise_install: false }],
    is_ext_shared_channel: false,
  };
}

// Only database work here (delivery row + job): the HTTP call to the app runs later in the jobs scheduler, never
// inside the emitter's request or transaction.
async function enqueue(jobs, app, eventType, event) {
  const body = await envelope(app, event);
  const deliveryId = await store.logDelivery({ appId: app.id, kind: 'event', eventType });
  await jobs.schedule('integrations.event', Date.now(), { appId: app.id, deliveryId, body });
}

// ---- verification (url_verification challenge)
async function verifyUrl(app, url) {
  const challenge = crypto.randomBytes(24).toString('base64url');
  const body = { token: app.verification_token, challenge, type: 'url_verification' };
  const id = await store.logDelivery({ appId: app.id, kind: 'verify', eventType: 'url_verification' });
  try {
    const r = await outbound.postSigned(url, app.signing_secret, body, { timeoutMs: 5000 });
    let got = r.text.trim();
    try { const j = JSON.parse(got); if (j && typeof j === 'object') got = String(j.challenge || ''); } catch { /* plain text */ }
    const ok = r.status >= 200 && r.status < 300 && got === challenge;
    await store.updateDelivery(id, { status: ok ? 'ok' : 'failed', httpStatus: r.status, attempts: 1, error: ok ? null : 'La respuesta no incluyó el challenge' });
    return ok ? { ok: true } : { ok: false, error: r.status >= 300 ? `La URL respondió con el código ${r.status}` : 'La URL respondió, pero no devolvió el valor "challenge"' };
  } catch (e) {
    await store.updateDelivery(id, { status: 'failed', attempts: 1, error: e.message });
    return { ok: false, error: e.message || 'No se pudo conectar con la URL' };
  }
}

function register(ctx) {
  const { bus, jobs } = ctx;

  jobs.define('integrations.event', async ({ appId, deliveryId, body }, job) => {
    const app = await store.appRow(appId);
    if (!app || app.disabled || !app.events_url || !app.events_enabled) { await store.updateDelivery(deliveryId, { status: 'failed', error: 'App desactivada' }); return; }
    const attempt = (job && job.attempts) || 0;
    const headers = attempt ? { 'X-Slack-Retry-Num': String(attempt), 'X-Slack-Retry-Reason': 'http_error' } : {};
    try {
      const r = await outbound.postSigned(app.events_url, app.signing_secret, body, { headers, timeoutMs: 3000 });
      if (r.status >= 200 && r.status < 300) { await store.updateDelivery(deliveryId, { status: 'ok', httpStatus: r.status, attempts: attempt + 1 }); return; }
      if (String(r.headers['x-slack-no-retry'] || '') === '1') { await store.updateDelivery(deliveryId, { status: 'failed', httpStatus: r.status, attempts: attempt + 1, error: `HTTP ${r.status}` }); return; }
      await store.updateDelivery(deliveryId, { status: attempt + 1 >= 4 ? 'failed' : 'retrying', httpStatus: r.status, attempts: attempt + 1, error: `HTTP ${r.status}` });
      throw new Error(`HTTP ${r.status}`);
    } catch (e) {
      if (e.code === 'blocked_host' || e.code === 'bad_url') { await store.updateDelivery(deliveryId, { status: 'failed', attempts: attempt + 1, error: e.message }); return; }
      if (!/^HTTP /.test(e.message)) await store.updateDelivery(deliveryId, { status: attempt + 1 >= 4 ? 'failed' : 'retrying', attempts: attempt + 1, error: e.message });
      throw e;
    }
  }, { maxAttempts: 4 });

  const isMember = async (app, chId) => !!(await db.get('SELECT 1 AS x FROM channel_members WHERE channel_id = ? AND user_id = ?', [chId, app.bot_user_id]));

  async function messageEvent(message, channel, extra = {}) {
    const [m] = await fmt.slackMessages([message]);
    const ev = { ...m, type: 'message', channel: channel.id, channel_type: CH_TYPE[channel.type], ...extra };
    return ev;
  }

  bus.on('message.created', async ({ message, channel, mentions }) => {
    if (!message || message.system || !channel) return;
    const type = MSG_EVENT[channel.type];
    const sent = new Set();
    for (const app of await subscribers(type)) {
      if (app.bot_user_id === message.userId || !(await isMember(app, channel.id))) continue;
      await enqueue(jobs, app, type, await messageEvent(message, channel));
      sent.add(app.id);
    }
    const mentioned = new Set((mentions && mentions.users) || []);
    if (!mentioned.size) return;
    for (const app of await subscribers('app_mention', channel.type)) {
      if (!mentioned.has(app.bot_user_id) || app.bot_user_id === message.userId || !(await isMember(app, channel.id))) continue;
      const [m] = await fmt.slackMessages([message]);
      await enqueue(jobs, app, 'app_mention', {
        type: 'app_mention', user: m.user, text: m.text, ts: m.ts, channel: channel.id, ...(m.thread_ts ? { thread_ts: m.thread_ts } : {}),
        ...(m.blocks ? { blocks: m.blocks } : {}), ...(m.files ? { files: m.files } : {}),
      });
    }
  });

  bus.on('message.updated', async ({ message, channel, previous }) => {
    if (!message || !channel || message.system) return;
    const type = MSG_EVENT[channel.type];
    for (const app of await subscribers(type)) {
      if (app.bot_user_id === message.userId || !(await isMember(app, channel.id))) continue;
      const [m] = await fmt.slackMessages([message]);
      await enqueue(jobs, app, type, {
        type: 'message', subtype: 'message_changed', channel: channel.id, channel_type: CH_TYPE[channel.type], hidden: true, ts: m.ts,
        message: m, previous_message: { type: 'message', ts: m.ts, user: m.user, text: previous ? previous.text : '' },
      });
    }
  });

  bus.on('message.deleted', async ({ message, channel }) => {
    if (!message || !channel) return;
    const type = MSG_EVENT[channel.type];
    for (const app of await subscribers(type)) {
      if (!(await isMember(app, channel.id))) continue;
      await enqueue(jobs, app, type, { type: 'message', subtype: 'message_deleted', channel: channel.id, channel_type: CH_TYPE[channel.type], hidden: true, deleted_ts: message.id, ts: message.id });
    }
  });

  const reaction = (kind) => async ({ message, channel, user, emoji: e }) => {
    if (!message || !channel || !user) return;
    for (const app of await subscribers(kind, channel.type)) {
      if (app.bot_user_id === user.id || !(await isMember(app, channel.id))) continue;
      await enqueue(jobs, app, kind, {
        type: kind, user: user.id, reaction: emoji.toName(e), item_user: message.userId || undefined,
        item: { type: 'message', channel: channel.id, ts: message.id },
      });
    }
  };
  bus.on('reaction.added', reaction('reaction_added'));
  bus.on('reaction.removed', reaction('reaction_removed'));

  const membership = (kind) => async ({ channel, userId, actorId }) => {
    if (!channel || channel.type === 'dm' || channel.type === 'group') return;
    for (const app of await subscribers(kind, channel.type)) {
      // the bot itself leaving still gets member_left_channel; otherwise the bot must be in the channel
      if (!(await isMember(app, channel.id)) && !(kind === 'member_left_channel' && userId === app.bot_user_id)) continue;
      await enqueue(jobs, app, kind, { type: kind, user: userId, channel: channel.id, channel_type: channel.type === 'private' ? 'G' : 'C', team: await store.teamId(), ...(actorId && actorId !== userId ? { inviter: actorId } : {}) });
    }
  };
  bus.on('member.joined', membership('member_joined_channel'));
  bus.on('member.left', membership('member_left_channel'));

  bus.on('channel.created', async ({ channel }) => {
    if (!channel || channel.type !== 'public') return;
    for (const app of await subscribers('channel_created')) {
      await enqueue(jobs, app, 'channel_created', { type: 'channel_created', channel: { id: channel.id, name: channel.name, created: Math.floor(channel.created_at / 1000), creator: channel.created_by } });
    }
  });

  void access;
}

module.exports = { register, EVENTS, cleanEvents, requiredScopes, scopeFor, verifyUrl };
