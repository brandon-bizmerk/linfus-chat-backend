// Feature 01 — "Mencionaste a @X, pero no está en #canal." (Slack's not-in-channel prompt).
// After a message (or an edit) mentions people who are not in the conversation, the sender — and only the sender — gets
// an ephemeral notice from the Bizmerk identity with [Invitarlo] [Enviarle un mensaje directo] [No hacer nada].
// Mentions are re-validated by the pipeline first (core/messages insertMentions → access.mentionableUserIds), so a
// notice never names anyone the sender cannot see. The buttons are Block Kit actions on an ephemeral message
// (integrations feature: stored per person, validated on click) and are re-checked here when clicked:
//   bz_mention_invite   add them (public / private channels; non-guest members; same rules as channel:add)
//   bz_mention_dm       open the DM / group DM with them -> 'mention:openDm' {channelId} to the sender's devices
//   bz_mention_dismiss  remove the notice
const BLOCK_ID = 'bz_mention';
const MAX_PEOPLE = 10;

function register(ctx) {
  const { db, access, bus, rt, conversations, mentions, audit } = ctx;
  // Loaded lazily: the integrations feature owns ephemeral messages and the system identity.
  const svc = () => require('../integrations/service');
  const bots = require('../../core/bots');
  const systemBot = async () => {
    const bot = await bots.byKey('bizmerk');
    return bot || await svc().systemBot();
  };

  const memberSet = async (ch, ids) => new Set((await db.all(`SELECT user_id FROM channel_members WHERE channel_id = ? AND user_id IN (SELECT value FROM bz_each(?))`,
    [ch.id, JSON.stringify(ids)])).map((r) => r.user_id));

  // People this sender named who are not in the conversation (active humans only).
  async function outsiders(sender, ch, ids) {
    const want = [...new Set(ids)].filter((id) => id !== sender.id);
    if (!want.length) return [];
    const inside = await memberSet(ch, want);
    const out = [];
    for (const id of want) {
      if (inside.has(id)) continue;
      const u = await access.getUser(id);
      if (u && !u.is_bot && access.isActive(u) && (await access.canSeeUser(sender, u.id))) out.push(u);
      if (out.length >= MAX_PEOPLE) break;
    }
    return out;
  }

  // Same rules as channel:add for public / private channels.
  const canInvite = async (user, ch, ids) => !!(user && ch && (ch.type === 'public' || ch.type === 'private') && !ch.archived
    && !access.isGuest(user) && (await access.isMember(user, ch)) && (await access.canDM(user, ids)));

  const listEs = (parts) => (parts.length <= 1 ? parts.join('') : `${parts.slice(0, -1).join(', ')} y ${parts[parts.length - 1]}`);
  const where = (ch) => (ch.type === 'group' ? 'esta conversación' : `<#${ch.id}>`);

  async function notify(sender, ch, people, parentId) {
    const ids = people.map((u) => u.id);
    const many = ids.length > 1;
    const text = `Mencionaste a ${listEs(ids.map((id) => mentions.user(id)))}, pero ${many ? 'no están' : 'no está'} en ${where(ch)}.`;
    const elements = [];
    const value = ids.join(',');
    if (await canInvite(sender, ch, ids)) elements.push({ type: 'button', action_id: 'bz_mention_invite', style: 'primary', value, text: { type: 'plain_text', text: many ? 'Invitarlos' : 'Invitarlo' } });
    if ((await access.canDM(sender, ids)) && ids.length < conversations.MAX_GROUP) {
      elements.push({ type: 'button', action_id: 'bz_mention_dm', value, text: { type: 'plain_text', text: many ? 'Enviarles un mensaje directo' : 'Enviarle un mensaje directo' } });
    }
    elements.push({ type: 'button', action_id: 'bz_mention_dismiss', text: { type: 'plain_text', text: 'No hacer nada' } });
    try {
      const bot = await systemBot();
      await svc().ephemeral({ userId: sender.id, channelId: ch.id, parentId: parentId || null, fromUserId: bot.id, text, blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }, { type: 'actions', block_id: BLOCK_ID, elements }] });
    } catch (e) { console.error('[messages] mention notice', e); }
  }

  async function check({ message, channel, mentions: info, user, previous }) {
    if (!message || !channel || message.system || !user || user.is_bot || !info || !Array.isArray(info.direct)) return;
    if (channel.type === 'dm' || channel.archived || user.id !== message.userId) return;
    let ids = info.direct;
    if (previous) { const before = new Set(mentions.parse(previous.text).users); ids = ids.filter((id) => !before.has(id)); }
    const people = await outsiders(user, channel, ids);
    if (people.length) await notify(user, channel, people, message.parentId);
  }
  bus.on('message.created', (p) => check(p));
  bus.on('message.updated', (p) => check({ ...p, previous: p.previous || { text: '' } }));

  // ---------------------------------------------------------------- the buttons
  bus.on('block.action', async ({ user, ephemeralId, channel, action, botUserId }) => {
    if (!ephemeralId || !action || !String(action.action_id || '').startsWith('bz_mention_') || action.block_id !== BLOCK_ID) return;
    const bot = await systemBot();
    if (!bot || botUserId !== bot.id) return;
    const ch = channel && await access.getChannel(channel.id);
    const eph = await svc().getEphemeral(ephemeralId);
    if (!ch || !eph || eph.userId !== user.id) return;
    const reply = async (text) => { await svc().ephemeral({ userId: user.id, channelId: ch.id, parentId: eph.parentId, fromUserId: bot.id, text, replaceId: ephemeralId }); };
    const ids = String(action.value || '').split(',').filter((id) => /^usr_[A-Za-z0-9]+$/.test(id)).slice(0, MAX_PEOPLE);
    const people = [];
    for (const id of ids) {
      const u = await access.getUser(id);
      if (u && access.isActive(u) && (await access.canSeeUser(user, u.id))) people.push(u);
    }

    if (action.action_id === 'bz_mention_dismiss') { await svc().deleteEphemeral(ephemeralId); return; }
    if (!people.length) { await reply('Esas personas ya no están disponibles.'); return; }
    const pids = people.map((u) => u.id);

    if (action.action_id === 'bz_mention_invite') {
      const fresh = await access.getChannel(ch.id);
      if (!(await canInvite(user, fresh, pids))) { await reply('Ya no puedes agregar personas a esta conversación.'); return; }
      let added = [];
      try { added = await conversations.addMembers(fresh, pids, { actorId: user.id }); } catch (e) {
        if (!e.expose) throw e;
        await reply(e.message);
        return;
      }
      if (added.length) await audit(user.id, 'channel.add', { channelId: fresh.id, userIds: added, via: 'mention' });
      const shown = (added.length ? added : pids).map((id) => mentions.user(id));
      await reply(added.length ? `Agregaste a ${listEs(shown)} a ${where(fresh)}.` : `${listEs(shown)} ya ${pids.length > 1 ? 'están' : 'está'} en ${where(fresh)}.`);
      return;
    }
    if (action.action_id === 'bz_mention_dm') {
      if (!(await access.canDM(user, pids))) { await reply('No puedes enviarles mensajes directos.'); return; }
      let dm;
      try { dm = (await conversations.openDm(user, pids)).channel; } catch (e) {
        if (!e.expose) throw e;
        await reply(e.message);
        return;
      }
      await svc().deleteEphemeral(ephemeralId);
      rt.toUser(user.id, 'mention:openDm', { channelId: dm.id, userIds: pids });
    }
  });
}

module.exports = { register };
