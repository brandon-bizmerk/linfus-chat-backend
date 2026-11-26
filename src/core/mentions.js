// Slack-style tokens stored in message text:
//   <@usr_x>  user    <#cnv_x>  channel    <!here>  <!channel>  <!everyone>    <!subteam^grp_x>  user group
// Optional labels are allowed (<@usr_x|Ana>) and ignored when parsing.
const TOKEN_RE = /<([@#!])([^<>|\s]{1,120})(?:\|[^<>]{0,200})?>/g;

const groupResolvers = [];

function parse(text) {
  const out = { users: [], channels: [], here: false, channel: false, everyone: false, groups: [] };
  const s = String(text || '');
  let m;
  TOKEN_RE.lastIndex = 0;
  while ((m = TOKEN_RE.exec(s))) {
    const [, sigil, id] = m;
    if (sigil === '@') {
      if (/^(usr|bot)_[a-z0-9]+$/i.test(id)) out.users.push(id);
    } else if (sigil === '#') {
      if (/^cnv_[a-z0-9]+$/i.test(id)) out.channels.push(id);
    } else if (id === 'here') out.here = true;
    else if (id === 'channel') out.channel = true;
    else if (id === 'everyone') out.everyone = true;
    else if (id.startsWith('subteam^')) { const g = id.slice(8); if (/^[a-z]+_[a-z0-9]+$/i.test(g)) out.groups.push(g); }
  }
  out.users = [...new Set(out.users)];
  out.channels = [...new Set(out.channels)];
  out.groups = [...new Set(out.groups)];
  return out;
}

// Features (e.g. user groups) register a resolver: fn(groupId) -> [userIds] (or a Promise of it; it is awaited).
function registerGroupResolver(fn) { groupResolvers.push(fn); }
async function resolveGroup(groupId) {
  const ids = new Set();
  for (const fn of groupResolvers) {
    try { ((await fn(groupId)) || []).forEach((id) => ids.add(id)); } catch (e) { console.error('[mentions] resolver', e); }
  }
  return [...ids];
}

// Every user id a message directly targets (users + resolved groups), without broadcasts. (async: groups are resolved)
async function targetUserIds(parsed) {
  const ids = new Set(parsed.users);
  for (const g of parsed.groups) (await resolveGroup(g)).forEach((id) => ids.add(id));
  return [...ids];
}

const user = (id) => `<@${id}>`;
const channel = (id) => `<#${id}>`;
const special = (k) => `<!${k}>`;
const group = (id) => `<!subteam^${id}>`;

// Replace tokens with plain text using lookups (for notifications, emails, AI context…).
function toPlain(text, { userName = (id) => id, channelName = (id) => id, groupName = (id) => id } = {}) {
  return String(text || '').replace(TOKEN_RE, (all, sigil, id) => {
    if (sigil === '@') return `@${userName(id) || 'usuario'}`;
    if (sigil === '#') return `#${channelName(id) || 'canal'}`;
    if (id.startsWith('subteam^')) return `@${groupName(id.slice(8)) || 'grupo'}`;
    return `@${id}`;
  });
}

module.exports = { parse, registerGroupResolver, resolveGroup, targetUserIds, user, channel, special, group, toPlain, TOKEN_RE };
