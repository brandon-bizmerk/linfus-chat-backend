// "Responder" with a quote (WhatsApp): message:send {quoteId} shows a snippet of the original above the new message,
// linking back to it. Privacy: only a message of the SAME conversation can be quoted (checked on send, and again when
// building views), so a quote never shows anything its readers couldn't already read.
// Views get `quote: {id, userId, text, at, parentId, edited, deleted, files}` — live: edits / deletion of the
// original refresh every message quoting it.
const SNIPPET = 300;
const MAX_REFRESH = 100;

function registerQuotes(ctx) {
  const { db, messages, rt, views, bus, util } = ctx;
  const bad = () => new util.AppError('No puedes citar ese mensaje', { status: 400, code: 'bad_quote' });
  const inList = (ids) => JSON.stringify([...ids]);

  // The message `quoteId` may be quoted in `channelId` (throws otherwise). Resolves to its id or null.
  async function check(channelId, quoteId) {
    if (quoteId === undefined || quoteId === null || quoteId === '') return null;
    const q = await messages.getMessage(String(quoteId).slice(0, 64));
    if (!q || q.channel_id !== channelId || q.deleted || q.system) throw bad();
    return q.id;
  }
  async function save(messageId, quotedId) {
    await db.run(`INSERT INTO message_quotes (message_id, quoted_id, created_at) VALUES (?, ?, ?)
      ON CONFLICT (message_id) DO UPDATE SET quoted_id = excluded.quoted_id, created_at = excluded.created_at`, [messageId, quotedId, Date.now()]);
  }

  views.extendMessage(async (out) => {
    const live = out.filter((m) => !m.deleted);
    if (!live.length) return;
    // explicit columns: never the generated seq / fts of the quoted row
    const rows = await db.all(`SELECT mq.message_id, q.id, q.channel_id, q.user_id, q.parent_id, q.text, q.blocks, q.files, q.created_at,
        q.edited_at, q.deleted, q.system, q.subtype
      FROM message_quotes mq JOIN messages q ON q.id = mq.quoted_id
      WHERE mq.message_id IN (SELECT value FROM bz_each(?))`, [inList(live.map((m) => m.id))]);
    if (!rows.length) return;
    const byId = new Map(rows.map((r) => [r.message_id, r]));
    for (const m of live) {
      const q = byId.get(m.id);
      if (!q || q.channel_id !== m.channelId) continue; // never content from another conversation
      const files = q.deleted ? [] : util.parseJson(q.files, []);
      const text = q.deleted ? '' : String(messages.displayText(q) || '');
      m.quote = {
        id: q.id, userId: q.user_id, at: q.created_at, parentId: q.parent_id || null, edited: !!q.edited_at, deleted: !!q.deleted,
        text: text.length > SNIPPET ? `${text.slice(0, SNIPPET - 1)}…` : text,
        files: files.slice(0, 3).map((f) => ({ name: f.name, mime: f.mime, clipType: f.clipType || null, durationMs: f.durationMs || null })),
        fileCount: files.length,
      };
    }
  });

  // Edits / deletion of an original: refresh the messages quoting it.
  async function refresh(message) {
    if (!message) return;
    const rows = await db.all(`SELECT m.* FROM message_quotes mq JOIN messages m ON m.id = mq.message_id
      WHERE mq.quoted_id = ? AND m.deleted = 0 ORDER BY m.created_at DESC, m.seq DESC LIMIT ?`, [message.id, MAX_REFRESH]);
    for (const v of await messages.messageViews(rows)) rt.toChannel(v.channelId, 'message:updated', v);
  }
  bus.on('message.updated', ({ message }) => refresh(message));
  bus.on('message.deleted', ({ message }) => refresh(message));

  return { check, save };
}

module.exports = { registerQuotes };
