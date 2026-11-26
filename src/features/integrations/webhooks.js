// Incoming webhooks: POST /hooks/<secret> with a Slack webhook payload (text, blocks, attachments, username, icon_emoji,
// icon_url, thread_ts; JSON body or form field "payload") posts into the webhook's conversation. Works with any tool
// that supports a "Slack incoming webhook URL" (Make, n8n, Zapier, GitHub, Jira, Grafana, Uptime Kuma…).
// Responses mirror Slack: 200 "ok", 400 invalid_payload / no_text, 404 no_service, 410 channel_is_archived, 429.
const express = require('express');
const db = require('../../db');
const access = require('../../core/access');
const messages = require('../../core/messages');
const { limiter, AppError } = require('../../core/util');
const store = require('./store');
const svc = require('./service');
const blocksLib = require('./blocks');
const { linkNames } = require('./linknames');

const perHook = limiter({ max: 60, windowMs: 60e3 });
const badSecret = limiter({ max: 60, windowMs: 60e3 });

function parsePayload(req) {
  let b = req.body;
  if (b && typeof b.payload === 'string') { try { b = JSON.parse(b.payload); } catch { return null; } }
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { return null; } }
  return b && typeof b === 'object' && !Array.isArray(b) ? b : null;
}

// A user webhook only works while its creator is an active, non-guest member of the conversation (Slack disables it
// when that person leaves or is deactivated). Failing closed here also covers any missed revoke event.
async function creatorCanPost(hook, ch) {
  const by = hook.created_by ? await access.getUser(hook.created_by) : null;
  return !!by && access.isActive(by) && !access.isGuest(by) && (await access.isMember(by, ch));
}

/** Post a Slack webhook payload into the webhook's conversation. Returns the msgView. Throws {status, error}. */
async function deliver(hook, p) {
  const ch = await access.getChannel(hook.channel_id);
  if (!ch) throw Object.assign(new Error('no_service'), { status: 404, error: 'no_service' });
  if (ch.archived) throw Object.assign(new Error('archived'), { status: 410, error: 'channel_is_archived' });
  const app = hook.app_id ? await store.appRow(hook.app_id) : null;
  if (hook.app_id && (!app || app.disabled)) throw Object.assign(new Error('no_service'), { status: 404, error: 'no_service' });
  if (!hook.app_id && !(await creatorCanPost(hook, ch))) throw Object.assign(new Error('no_service'), { status: 404, error: 'no_service' });
  const bot = app ? await access.getUser(app.bot_user_id) : await svc.webhookBot();
  let stored;
  try {
    stored = blocksLib.combine(blocksLib.sanitizeBlocks(p.blocks), blocksLib.sanitizeAttachments(p.attachments));
  } catch { throw Object.assign(new Error('invalid'), { status: 400, error: 'invalid_blocks' }); }
  let text = blocksLib.decodeEntities(typeof p.text === 'string' ? p.text : '');
  if (p.link_names && p.link_names !== '0' && p.link_names !== 'false') text = await linkNames(await access.getUser(app ? app.bot_user_id : hook.created_by), ch, text);
  if (!text.trim() && !stored) throw Object.assign(new Error('no_text'), { status: 400, error: 'no_text' });
  let parentId = null;
  if (p.thread_ts) {
    const parent = await db.get('SELECT id FROM messages WHERE id = ? AND channel_id = ?', [String(p.thread_ts), ch.id]);
    if (parent) parentId = parent.id;
  }
  const meta = {
    appId: app ? app.id : null, webhookId: hook.id,
    username: String(p.username || hook.name || '').trim().slice(0, 80),
    iconEmoji: String(p.icon_emoji || hook.icon_emoji || '').trim().slice(0, 64),
    iconUrl: blocksLib.safeUrl(p.icon_url, 2000),
  };
  try {
    const v = await svc.withIdentity(bot.id, meta, () => messages.createMessage({ trusted: true }, {
      channelId: ch.id, userId: bot.id, text, blocks: stored, parentId, alsoInChannel: !!p.reply_broadcast,
    }));
    await db.run('UPDATE int_webhooks SET last_used_at = ?, uses = uses + 1 WHERE id = ?', [Date.now(), hook.id]);
    return v;
  } catch (e) {
    if (e instanceof AppError) throw Object.assign(new Error(e.message), { status: 400, error: e.code === 'too_large' ? 'msg_too_long' : 'invalid_payload' });
    throw e;
  }
}

function register(ctx) {
  const { app } = ctx;
  const form = express.urlencoded({ extended: false, limit: '1mb' });
  const text = express.text({ type: ['text/plain'], limit: '1mb' });

  app.post('/hooks/:secret', form, text, async (req, res) => {
    res.type('text/plain');
    const secret = String(req.params.secret || '');
    const hook = await store.webhookBySecret(secret);
    if (badSecret(`ip:${req.ip}`) && !hook) return res.status(429).send('rate_limited');
    if (!hook) return res.status(404).send('no_service');
    badSecret.reset(`ip:${req.ip}`);
    if (perHook(hook.id)) { res.setHeader('Retry-After', '30'); return res.status(429).send('rate_limited'); }
    const p = parsePayload(req);
    if (!p) return res.status(400).send('invalid_payload');
    try {
      await deliver(hook, p);
      return res.status(200).send('ok');
    } catch (e) {
      if (e.status) return res.status(e.status).send(e.error);
      console.error('[webhook]', e);
      return res.status(500).send('internal_error');
    }
  });
}

module.exports = { register, deliver, parsePayload };
