// Block Kit interactivity: a click on a button / select in a message (or an ephemeral message) is validated against
// the stored blocks and delivered to the owning app's Interactivity URL as a Slack "block_actions" payload
// (form field payload=<json>, signed), with a response_url that can replace / delete the original or post new ones.
// Bots without an app (built-in features) receive the click on the bus: 'block.action' {user, message, channel, action}.
// Socket: block:action {messageId | ephemeralId, blockId, actionId, value?, selectedOption?} -> {ok}
const crypto = require('crypto');
const db = require('../../db');
const access = require('../../core/access');
const views = require('../../core/views');
const bus = require('../../core/bus');
const { AppError, parseJson } = require('../../core/util');
const store = require('./store');
const svc = require('./service');
const outbound = require('./outbound');
const blocksLib = require('./blocks');
const fmt = require('./slackfmt');

const err = (msg, code = 'bad_request', status = 400) => new AppError(msg, { status, code });

function register(ctx) {
  const { on, config } = ctx;

  on('block:action', async (user, d, ack, socket) => {
    const blockId = String(d.blockId || '').slice(0, 255);
    const actionId = String(d.actionId || '').slice(0, 255);
    let stored; let channel; let message = null; let ephemeral = null; let botUserId;
    if (d.ephemeralId) {
      ephemeral = svc.getEphemeral(d.ephemeralId);
      if (!ephemeral || ephemeral.userId !== user.id) throw err('Este mensaje ya no está disponible', 'expired');
      stored = ephemeral.blocks; channel = await access.getChannel(ephemeral.channelId); botUserId = ephemeral.botUserId;
    } else {
      const m = await db.get('SELECT * FROM messages WHERE id = ?', [String(d.messageId || '')]);
      channel = m ? await access.getChannel(m.channel_id) : null;
      if (!m || !channel || !(await access.canSeeChannel(user, channel)) || m.deleted) throw err('Ese mensaje no existe', 'not_found', 404);
      stored = parseJson(m.blocks, []); message = m; botUserId = m.user_id;
    }
    if (!channel || !(await access.canSeeChannel(user, channel))) throw err('No tienes acceso a esta conversación', 'forbidden', 403);
    const found = blocksLib.findAction(stored, blockId, actionId);
    if (!found) throw err('Esa acción ya no está disponible', 'invalid_action');
    const el = found.element;
    const action = { action_id: el.action_id, block_id: found.block.block_id, type: el.type, action_ts: `${(Date.now() / 1000).toFixed(6)}` };
    if (el.type === 'button') {
      action.text = el.text;
      if (el.value !== undefined) {
        if (d.value !== undefined && String(d.value) !== el.value) throw err('Acción inválida', 'invalid_action');
        action.value = el.value;
      }
      if (el.style) action.style = el.style;
    } else if (el.type === 'static_select') {
      const want = d.selectedOption && typeof d.selectedOption === 'object' ? String(d.selectedOption.value) : String(d.value || '');
      const opt = blocksLib.optionsOf(el).find((o) => o.value === want);
      if (!opt) throw err('Esa opción no existe', 'invalid_action');
      action.selected_option = opt;
    } else throw err('Acción inválida', 'invalid_action');

    const bot = botUserId ? await access.getUser(botUserId) : null;
    const app = bot && bot.is_bot ? await store.appByBot(bot.id) : null;
    const msgView = message ? await views.msgView(message) : null;
    await bus.emit('block.action', { user, message: msgView, ephemeralId: ephemeral ? d.ephemeralId : null, channel, action, botUserId });
    if (!app) return { ok: true };
    if (app.disabled) throw err('Esta app está desactivada', 'app_disabled');
    if (!app.interactivity_url) return { ok: true, noop: true };

    const secret = await store.createResponseUrl({
      appId: app.id, userId: user.id, channelId: channel.id, parentId: message ? message.parent_id : (ephemeral && ephemeral.parentId),
      messageId: message ? message.id : null, ephemeralId: ephemeral ? String(d.ephemeralId) : null,
    });
    const headers = socket && socket.handshake ? socket.handshake.headers : {};
    const base = config.baseUrl({ headers, protocol: headers['x-forwarded-proto'] === 'https' || socket?.handshake?.secure ? 'https' : 'http' });
    const slackMsg = msgView
      ? await fmt.withBase(base, () => fmt.slackMessage(msgView))
      : { type: 'message', ts: d.ephemeralId, blocks: blocksLib.split(stored).blocks };
    const team = await store.teamId();
    const payload = {
      type: 'block_actions',
      user: { id: user.id, username: String(user.email || '').split('@')[0], name: String(user.email || '').split('@')[0], team_id: team },
      api_app_id: app.id,
      token: app.verification_token,
      container: { type: 'message', message_ts: message ? message.id : String(d.ephemeralId), channel_id: channel.id, is_ephemeral: !!ephemeral },
      trigger_id: `${Date.now()}.${crypto.randomBytes(8).toString('hex')}`,
      team: { id: team, domain: await store.teamDomain() },
      is_enterprise_install: false,
      channel: { id: channel.id, name: channel.type === 'dm' ? 'directmessage' : channel.name },
      message: slackMsg,
      response_url: `${base}/hooks/respond/${secret}`,
      actions: [action],
    };
    const deliveryId = await store.logDelivery({ appId: app.id, kind: 'interaction', eventType: 'block_actions' });
    // outgoing HTTP outside any db.tx (socket handler): no write lock held while the app answers
    try {
      const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
      const r = await outbound.postSigned(app.interactivity_url, app.signing_secret, body, { contentType: 'application/x-www-form-urlencoded', timeoutMs: 3000 });
      const ok = r.status >= 200 && r.status < 300;
      await store.updateDelivery(deliveryId, { status: ok ? 'ok' : 'failed', httpStatus: r.status, attempts: 1, error: ok ? null : `HTTP ${r.status}` });
      if (!ok) throw err('La app no respondió. Intenta de nuevo más tarde.', 'app_unreachable', 502);
      return { ok: true };
    } catch (e) {
      if (e instanceof AppError) throw e;
      await store.updateDelivery(deliveryId, { status: 'failed', attempts: 1, error: e.message });
      throw err('La app no respondió. Intenta de nuevo más tarde.', 'app_unreachable', 502);
    }
  }, { rateLimit: { max: 20, windowMs: 10e3 } });
}

module.exports = { register };
