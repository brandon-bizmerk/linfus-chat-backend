// Feature #11 — Integraciones: apps/bots with bot tokens, personal API tokens, Slack-compatible Web API
// (/api/slack/<method>), incoming webhooks (/hooks/<secret>), Events API, custom slash commands + response_url,
// Block Kit interactivity, ephemeral messages, /away /active /dnd /remove built-ins and an MCP server (/mcp).
//
// Wire additions:
//   msgView.botProfile {appId?, webhookId?, name?, iconEmoji?, iconUrl?}   per-message bot identity
//   publicUser.away / publicUser.dndUntil                                  (views.extendUser)
// Socket (client -> server): commands:list, command:run, block:action
// Socket (server -> client): message:ephemeral {id, channelId, parentId, userId, text, blocks, at, replace, botProfile},
//   message:ephemeral:delete {id, channelId}, user:presence {userId, away, dndUntil}, commands:changed {}
// Bus: 'block.action' {user, message, ephemeralId, channel, action, botUserId}, 'user.dnd' {userId, until}
const service = require('./service');

async function register(ctx) {
  ctx.views.extendMessage(service.extendMessages);
  // block/attachment text for search, notifications and MCP; backfill messages stored before blocks_text existed
  ctx.messages.registerBlockText(require('./blocks').plainText);
  if (!(await ctx.db.getSetting('integrations.blocksTextBackfill', null))) {
    for (const r of await ctx.db.all("SELECT id, blocks FROM messages WHERE blocks IS NOT NULL AND blocks_text = '' AND deleted = 0")) {
      await ctx.db.run('UPDATE messages SET blocks_text = ? WHERE id = ?', [ctx.messages.blocksText(r.blocks), r.id]);
    }
    await ctx.db.setSetting('integrations.blocksTextBackfill', { at: Date.now() });
  }
  await require('./presence').register(ctx);
  await require('./webapi').register(ctx);
  await require('./webhooks').register(ctx);
  await require('./events').register(ctx);
  await require('./commands').register(ctx);
  await require('./interactivity').register(ctx);
  await require('./manage').register(ctx);
  await require('./mcp').register(ctx);
  await require('./lifecycle').register(ctx);
  // url_private / url_private_download with the token (needs files:read)
  require('../../core/auth').registerBearerResolver(async (raw) => {
    const a = await require('./store').resolveToken(raw);
    return a && a.scopes.has('files:read') ? a.user : null;
  });
}

module.exports = { register };
