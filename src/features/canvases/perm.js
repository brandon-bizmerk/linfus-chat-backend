// Access rules shared by canvases and lists (both are "documents" with the same sharing model).
//
//   * Conversation-bound (channel_id set: channel, DM or group canvas / a list created in a channel):
//       visible to whoever can see the conversation; members get `permission` ('edit' | 'view'); people previewing a
//       public channel they are not in only view; archived conversations are read-only. Ownership never bypasses
//       the conversation (someone who left a private channel loses access to its canvas).
//   * Standalone: the owner has full access.
//   * Shares (both kinds): a person (level) or a conversation (members get the level, public previewers view).
//   * Guests are capped by `guest_access` and never see anything outside their conversations.
//   * Managing (access settings, delete) = owner or workspace admin who can already see it.
//
// PostgreSQL: every check here is async — always `if (await perm.canView(...))`.
const RANK = { view: 1, edit: 2 };
const best = (a, b) => ((RANK[b] || 0) > (RANK[a] || 0) ? b : a);

function makePerm({ db, access }, { table, shareTable, fk }) {
  const load = async (id) => (id && typeof id !== 'object' ? (await db.get(`SELECT * FROM ${table} WHERE id = ? AND deleted = 0`, [String(id)])) || null : null);

  // Members write in a conversation's documents only while they could write messages there: a DM / group DM with a
  // guest who no longer shares a channel with everyone is closed (Slack's guest DM rule), and in a shared channel where
  // only the team may post (guests' channel policy) guests only read.
  async function canWrite(user, ch) {
    if (ch.type === 'dm' || ch.type === 'group') {
      const people = (await db.all('SELECT user_id FROM channel_members WHERE channel_id = ?', [ch.id])).map((r) => r.user_id);
      return !!(await access.guestDmAllowed(people));
    }
    if (!access.isGuest(user)) return true;
    const p = await db.get('SELECT can_post FROM channel_guest_policy WHERE channel_id = ?', [ch.id]);
    return !p || !!p.can_post;
  }

  // -> null | {level, muted}: muted = only readable because of a posting rule (no edits, no comments).
  async function viaConversation(user, channelId, memberLevel) {
    const ch = await access.getChannel(channelId);
    if (!ch || !(await access.canSeeChannel(user, ch))) return null;
    if (!(await access.isMember(user, ch)) || ch.archived) return { level: 'view' };
    if (!(await canWrite(user, ch))) return { level: 'view', muted: true };
    return { level: memberLevel };
  }

  // -> null | {level: 'view'|'edit', manage: bool, muted: bool}
  async function resolve(user, row) {
    if (!user || !row || row.deleted || !access.isActive(user) || user.is_bot) return null;
    let level = null;
    let muted = false;
    const grant = (g) => {
      if (!g || !g.level) return;
      if ((RANK[g.level] || 0) > (RANK[level] || 0)) { level = g.level; muted = !!g.muted; } else if (g.level === level && !g.muted) muted = false;
    };
    if (row.channel_id) grant(await viaConversation(user, row.channel_id, row.permission === 'view' ? 'view' : 'edit'));
    else if (row.owner_id === user.id) grant({ level: 'edit' });
    const shares = await db.all(`SELECT target_type, target_id, level FROM ${shareTable} WHERE ${fk} = ? ORDER BY created_at, target_type, target_id`, [row.id]);
    for (const s of shares) {
      if (level === 'edit') break;
      if (s.target_type === 'user' && s.target_id === user.id) grant({ level: s.level });
      else if (s.target_type === 'channel') grant(await viaConversation(user, s.target_id, s.level));
    }
    if (!level) return null;
    const isOwner = row.owner_id === user.id;
    let manage = !access.isGuest(user) && (isOwner || access.isAdmin(user))
      && (!row.channel_id || level === 'edit' || !!(await access.isMember(user, row.channel_id)));
    if (manage) level = 'edit';
    if (muted) level = 'view';
    if (access.isGuest(user) && row.guest_access === 'view') level = 'view';
    // a channel-bound doc in an archived conversation stays read-only for everybody
    if (row.channel_id) {
      const ch = await access.getChannel(row.channel_id);
      if (ch && ch.archived) { level = 'view'; manage = false; }
    }
    return { level, manage, muted };
  }

  const canView = async (user, row) => !!(await resolve(user, row));
  const canEdit = async (user, row) => { const r = await resolve(user, row); return !!r && r.level === 'edit'; };

  // Candidate rows the user might see (then filtered exactly with resolve()). Only conversations the user is a
  // member of are scanned, so browsing lists does not surface every public channel's documents.
  async function candidates(user, { channelId = null, limit = 500 } = {}) {
    if (channelId) {
      return db.all(`SELECT * FROM ${table} WHERE deleted = 0 AND (channel_id = ? OR id IN (
          SELECT ${fk} FROM ${shareTable} WHERE target_type = 'channel' AND target_id = ?)) ORDER BY updated_at DESC, id LIMIT ?`,
      [channelId, channelId, limit]);
    }
    return db.all(`SELECT * FROM ${table} WHERE deleted = 0 AND (
        (channel_id IS NULL AND owner_id = ?)
        OR channel_id IN (SELECT channel_id FROM channel_members WHERE user_id = ?)
        OR id IN (SELECT ${fk} FROM ${shareTable} WHERE (target_type = 'user' AND target_id = ?)
          OR (target_type = 'channel' AND target_id IN (SELECT channel_id FROM channel_members WHERE user_id = ?))))
      ORDER BY updated_at DESC, id LIMIT ?`, [user.id, user.id, user.id, user.id, limit]);
  }

  // Shares as seen by the viewer (guests only see targets they can see).
  async function sharesFor(user, row) {
    const out = [];
    for (const s of await db.all(`SELECT target_type, target_id, level, created_by, created_at FROM ${shareTable} WHERE ${fk} = ? ORDER BY created_at, target_type, target_id`, [row.id])) {
      const visible = s.target_type === 'user' ? await access.canSeeUser(user, s.target_id) : await access.canSeeChannel(user, s.target_id);
      if (visible) out.push({ targetType: s.target_type, targetId: s.target_id, level: s.level, createdBy: s.created_by, createdAt: s.created_at });
    }
    return out;
  }

  return { load, resolve, canView, canEdit, candidates, sharesFor, canWrite };
}

module.exports = { makePerm, best };
