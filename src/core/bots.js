// Bot users (users.is_bot = 1). They never log in; they post through the same message pipeline as people.
//   const bot = await bots.ensure('search', { name: 'Buscador', title: 'Encuentra mensajes y archivos' });
//   await bots.post(bot.id, channelId, { text, parentId, blocks });
// ensure / byKey / list / post are async.
const db = require('../db');
const access = require('./access');
const messages = require('./messages');
const rt = require('./realtime');
const bus = require('./bus');
const { newId } = require('./util');

async function ensure(key, { name, title = '', avatarFileId = null, avatar = null, ownerId = null } = {}) {
  avatarFileId = avatarFileId || avatar; // eslint-disable-line no-param-reassign
  const k = String(key || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40);
  if (!k) throw new Error('bots.ensure: clave inválida');
  const existing = await db.get(`SELECT ${access.USER_COLS} FROM users WHERE bot_key = ?`, [k]);
  if (existing) {
    const changes = [];
    if (name && existing.name !== name) changes.push(['name', name]);
    if (title && existing.title !== title) changes.push(['title', title]);
    if (avatarFileId && existing.avatar_file_id !== avatarFileId) changes.push(['avatar_file_id', avatarFileId]);
    if (changes.length) {
      for (const [col, v] of changes) await db.run(`UPDATE users SET ${col} = ? WHERE id = ?`, [v, existing.id]);
      await rt.userChanged(existing.id);
    }
    return access.getUser(existing.id);
  }
  const id = newId('usr');
  // two features (or two processes) may ensure the same bot at once: the unique bot_key keeps a single row
  const r = await db.run(`INSERT INTO users (id, email, name, title, role, is_bot, bot_key, bot_owner_id, avatar_file_id, created_at)
    VALUES (?, ?, ?, ?, 'member', 1, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
  [id, `${k}@bots.bizmerk.invalid`, String(name || k).slice(0, 80), String(title).slice(0, 100), k, ownerId, avatarFileId, Date.now()]);
  if (!r.changes) return byKey(k);
  const u = await access.getUser(id);
  await bus.emit('user.created', { user: u, bot: true });
  await rt.userChanged(id);
  return u;
}

const byKey = (key) => db.get(`SELECT ${access.USER_COLS} FROM users WHERE bot_key = ?`, [String(key || '').toLowerCase()]);
const list = () => db.all(`SELECT ${access.USER_COLS} FROM users WHERE is_bot = 1 ORDER BY name, id`);

// Post as a bot. Bots may post in any existing conversation (callers decide where it makes sense).
async function post(botId, channelId, { text = '', parentId = null, blocks = null, files = [], alsoInChannel = false, subtype = 'bot_message' } = {}) {
  const bot = await access.getUser(botId);
  if (!bot || !bot.is_bot) throw new Error('bots.post: no es un bot');
  return messages.createMessage({ trusted: true }, { channelId, userId: bot.id, text, parentId, blocks, files, alsoInChannel, subtype });
}

module.exports = { ensure, byKey, list, post };
