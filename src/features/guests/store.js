// Data access + privacy helpers for guests, client organizations and shared channels (feature #09).
// Everything here is async PostgreSQL with parameterized queries only: always `await` (boolean helpers included).
const db = require('../../db');
const access = require('../../core/access');
const { newId } = require('../../core/util');

const DAY = 864e5;
const SETTINGS_KEY = 'guests.settings';
// Who may invite people and use @channel/@here/@everyone is a workspace policy owned by the admin feature
// (settings 'policies': invites.who, mentions.broadcast); guests only adds its own knobs here.
const DEFAULT_SETTINGS = Object.freeze({
  membersCanAddGuests: true, // may full members add existing guests to channels / share channels with clients?
  warnDays: 3, // days before expiry when the guest and the inviter get a heads-up
});
const inList = (ids) => JSON.stringify([...ids]);
const cleanText = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const isShareable = (ch) => !!ch && (ch.type === 'public' || ch.type === 'private');

// ---------- settings ----------
async function settings() {
  const s = (await db.getSetting(SETTINGS_KEY, {})) || {};
  return {
    membersCanAddGuests: typeof s.membersCanAddGuests === 'boolean' ? s.membersCanAddGuests : DEFAULT_SETTINGS.membersCanAddGuests,
    warnDays: Number.isInteger(s.warnDays) && s.warnDays >= 0 && s.warnDays <= 30 ? s.warnDays : DEFAULT_SETTINGS.warnDays,
  };
}
async function saveSettings(patch) {
  const next = { ...(await settings()) };
  for (const k of ['membersCanAddGuests']) if (typeof patch[k] === 'boolean') next[k] = patch[k];
  if (patch.warnDays !== undefined) {
    const n = Number(patch.warnDays);
    if (Number.isInteger(n) && n >= 0 && n <= 30) next.warnDays = n;
  }
  await db.setSetting(SETTINGS_KEY, next);
  return next;
}

// Workspace policies (admin feature). threshold: 'everyone' (incl. guests) | 'members' | 'admins'.
async function policy() {
  const p = (await db.getSetting('policies', {})) || {};
  const pick = (v, allowed, dflt) => (allowed.includes(v) ? v : dflt);
  return {
    broadcast: pick(p.mentions && p.mentions.broadcast, ['everyone', 'members', 'admins'], 'members'),
    invite: pick(p.invites && p.invites.who, ['members', 'admins'], 'members'),
  };
}
function allows(threshold, user) {
  if (!user) return false;
  if (user.is_bot || threshold === 'everyone') return true;
  if (threshold === 'members') return user.role !== 'guest';
  return user.role === 'owner' || user.role === 'admin';
}

// ---------- organizations ----------
const getOrg = async (id) => (id ? (await db.get('SELECT * FROM external_orgs WHERE id = ?', [String(id)])) || null : null);
const orgByName = (name) => db.get('SELECT * FROM external_orgs WHERE lower(name) = lower(?) ORDER BY created_at LIMIT 1', [cleanText(name, 80)]);
const PALETTE = ['#e01e5a', '#2eb67d', '#ecb22e', '#36c5f0', '#9c4dcc', '#e8912d', '#1264a3', '#0b8a6f'];
function colorFor(name) {
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}
const validColor = (c) => /^#[0-9a-f]{6}$/i.test(String(c || ''));

async function createOrg({ name, domain = '', color = '' }, actorId) {
  const n = cleanText(name, 80);
  if (!n) return null;
  // find-or-create inside one serialised transaction: two concurrent invites for the same company make one org
  return db.tx(async () => {
    const existing = await orgByName(n);
    if (existing) return existing;
    const now = Date.now();
    const id = newId('org');
    await db.run('INSERT INTO external_orgs (id, name, domain, color, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, n, cleanDomain(domain), validColor(color) ? color.toLowerCase() : colorFor(n), actorId || null, now, now]);
    return getOrg(id);
  });
}
function cleanDomain(d) {
  const s = String(d || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '').slice(0, 120);
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(s) ? s : '';
}

// Orgs a user may know about: full members see all; guests see their own org, the orgs of people they can see and
// the orgs their channels are shared with.
async function visibleOrgIds(user) {
  if (!user) return [];
  if (!access.isGuest(user)) return (await db.all('SELECT id FROM external_orgs')).map((r) => r.id);
  const people = await access.visibleUserIds(user);
  return (await db.all(`SELECT id FROM external_orgs WHERE id = ?
      OR id IN (SELECT org_id FROM users WHERE org_id IS NOT NULL AND id IN (SELECT value FROM bz_each(?)))
      OR id IN (SELECT org_id FROM shared_channel_orgs WHERE channel_id IN (SELECT channel_id FROM channel_members WHERE user_id = ?))`,
  [user.org_id || '', inList(people), user.id])).map((r) => r.id);
}
const canSeeOrg = async (user, orgId) => !!orgId && (await visibleOrgIds(user)).includes(orgId);

async function orgViews(viewer, rows) {
  const full = viewer && !access.isGuest(viewer);
  const counts = new Map();
  const chans = new Map();
  if (full && rows.length) {
    const ids = inList(rows.map((o) => o.id));
    for (const r of await db.all(`SELECT org_id, COUNT(*) AS n FROM users WHERE role = 'guest' AND deactivated = 0 AND org_id IN (SELECT value FROM bz_each(?)) GROUP BY org_id`, [ids])) counts.set(r.org_id, Number(r.n));
    // a channel counts as shared with an org when it was shared explicitly or one of the org's guests is a member
    for (const r of await db.all(`SELECT org_id, COUNT(DISTINCT channel_id) AS n FROM (
        SELECT org_id, channel_id FROM shared_channel_orgs WHERE org_id IN (SELECT value FROM bz_each(?))
        UNION SELECT u.org_id, cm.channel_id FROM channel_members cm JOIN users u ON u.id = cm.user_id JOIN channels c ON c.id = cm.channel_id
          WHERE u.role = 'guest' AND c.type IN ('public','private') AND u.org_id IN (SELECT value FROM bz_each(?))
      ) AS s GROUP BY org_id`, [ids, ids])) chans.set(r.org_id, Number(r.n));
  }
  return rows.map((o) => ({
    id: o.id,
    name: o.name,
    color: o.color || colorFor(o.name),
    logoUrl: o.logo_file_id ? `/files/${o.logo_file_id}` : null,
    ...(full ? { domain: o.domain || '', guestCount: counts.get(o.id) || 0, channelCount: chans.get(o.id) || 0, createdAt: o.created_at } : {}),
  }));
}
async function visibleOrgs(viewer) {
  const ids = await visibleOrgIds(viewer);
  if (!ids.length) return [];
  return orgViews(viewer, await db.all('SELECT * FROM external_orgs WHERE id IN (SELECT value FROM bz_each(?)) ORDER BY lower(name), id', [inList(ids)]));
}

// ---------- guest accounts ----------
async function guestRow(userId) {
  return db.get('SELECT * FROM guest_accounts WHERE user_id = ?', [userId]);
}
async function ensureGuestRow(userId, { type = 'multi', invitedBy = null } = {}) {
  await db.run(`INSERT INTO guest_accounts (user_id, guest_type, invited_by, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id) DO NOTHING`, [userId, type === 'single' ? 'single' : 'multi', invitedBy, Date.now()]);
  return guestRow(userId);
}
const guestType = async (userId) => (await guestRow(userId))?.guest_type || 'multi';

// Channels (not DMs) a user belongs to.
async function memberChannels(userId) {
  return db.all(`SELECT c.* FROM channels c JOIN channel_members cm ON cm.channel_id = c.id
    WHERE cm.user_id = ? AND c.type IN ('public', 'private') ORDER BY c.name, c.id`, [userId]);
}

// Do two people share at least one (non-DM) conversation where both are members?
async function shareChannel(a, b) {
  return !!(await db.get(`SELECT 1 AS x FROM channel_members x JOIN channel_members y ON y.channel_id = x.channel_id
    JOIN channels c ON c.id = x.channel_id WHERE x.user_id = ? AND y.user_id = ? AND c.type IN ('public', 'private') LIMIT 1`, [a, b]));
}

// ---------- shared channels ----------
async function policyOf(channelId) {
  const p = await db.get('SELECT can_post, can_upload FROM channel_guest_policy WHERE channel_id = ?', [channelId]);
  return { canPost: p ? !!p.can_post : true, canUpload: p ? !!p.can_upload : true };
}
async function linkedOrgIds(channelId) {
  return (await db.all('SELECT org_id FROM shared_channel_orgs WHERE channel_id = ? ORDER BY added_at', [channelId])).map((r) => r.org_id);
}
async function guestsOfOrgInChannel(channelId, orgId) {
  return (await db.all(`SELECT u.id FROM channel_members cm JOIN users u ON u.id = cm.user_id
    WHERE cm.channel_id = ? AND u.role = 'guest' AND u.org_id = ?`, [channelId, orgId])).map((r) => r.id);
}

// Shared-channel facts for many channels at once: Map(channelId -> {orgIds, guestCount, policy}).
async function sharingFor(channelIds) {
  const out = new Map(channelIds.map((id) => [id, { orgIds: [], guestIds: [], policy: { canPost: true, canUpload: true } }]));
  if (!channelIds.length) return out;
  const ids = inList(channelIds);
  for (const r of await db.all('SELECT channel_id, org_id FROM shared_channel_orgs WHERE channel_id IN (SELECT value FROM bz_each(?)) ORDER BY added_at', [ids])) {
    const e = out.get(r.channel_id);
    if (e && !e.orgIds.includes(r.org_id)) e.orgIds.push(r.org_id);
  }
  for (const r of await db.all(`SELECT cm.channel_id, u.id, u.org_id FROM channel_members cm JOIN users u ON u.id = cm.user_id
      WHERE u.role = 'guest' AND cm.channel_id IN (SELECT value FROM bz_each(?)) ORDER BY cm.joined_at, u.id`, [ids])) {
    const e = out.get(r.channel_id);
    if (!e) continue;
    e.guestIds.push(r.id);
    if (r.org_id && !e.orgIds.includes(r.org_id)) e.orgIds.push(r.org_id);
  }
  for (const r of await db.all('SELECT channel_id, can_post, can_upload FROM channel_guest_policy WHERE channel_id IN (SELECT value FROM bz_each(?))', [ids])) {
    const e = out.get(r.channel_id);
    if (e) e.policy = { canPost: !!r.can_post, canUpload: !!r.can_upload };
  }
  return out;
}

module.exports = {
  DAY, DEFAULT_SETTINGS, settings, saveSettings, policy, allows, cleanText, isShareable, inList,
  getOrg, orgByName, createOrg, cleanDomain, colorFor, validColor, visibleOrgIds, canSeeOrg, orgViews, visibleOrgs,
  guestRow, ensureGuestRow, guestType, memberChannels, shareChannel,
  policyOf, linkedOrgIds, guestsOfOrgInChannel, sharingFor,
};
