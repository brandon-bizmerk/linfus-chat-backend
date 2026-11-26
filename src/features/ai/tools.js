// Server-side tools @Claude can call. Every tool runs with the requester's permissions and the audience filter of
// the conversation where the answer is posted. Results number their sources ([1], [2]…) so the answer can cite them.
const access = require('../../core/access');
const messages = require('../../core/messages');
const cx = require('./context');

// AI bots' own answers are never used as sources (no citing itself / search listings).
const BOT_IDS = new Set(['usr_claude', 'usr_buscador']);

const str = (v, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const int = (v, def, min, max) => { const n = Number(v); return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), min), max) : def; };

// Tool definitions (deterministic order and text: part of the cached prompt prefix).
const DEFS = [
  {
    name: 'search_workspace',
    description: 'Busca mensajes, archivos, canales y personas del espacio de trabajo que la persona que pregunta puede ver. '
      + 'Úsala para responder preguntas sobre conversaciones, decisiones, fechas o documentos. Devuelve fuentes numeradas [n].',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Palabras clave (sin relleno). Ej.: "entrega acme factura"' },
        channel: { type: 'string', description: 'Opcional: nombre del canal (sin #) para limitar la búsqueda' },
        from: { type: 'string', description: 'Opcional: nombre de la persona autora de los mensajes' },
        days: { type: 'integer', description: 'Opcional: solo los últimos N días' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_thread',
    description: 'Lee un hilo completo (mensaje original y respuestas) a partir del id de cualquiera de sus mensajes (msg_…).',
    input_schema: {
      type: 'object',
      properties: { message_id: { type: 'string', description: 'Id del mensaje, p. ej. msg_abc123' } },
      required: ['message_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_channel_recent',
    description: 'Lee los mensajes más recientes de un canal o conversación que la persona puede ver.',
    input_schema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Nombre del canal (sin #) o id (cnv_…)' },
        limit: { type: 'integer', description: 'Cuántos mensajes (1–80, por defecto 30)' },
        since_hours: { type: 'integer', description: 'Opcional: solo las últimas N horas' },
      },
      required: ['channel'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_user',
    description: 'Obtiene el perfil de una persona del espacio de trabajo (nombre, cargo, empresa, zona horaria, estado).',
    input_schema: {
      type: 'object',
      properties: { user: { type: 'string', description: 'Nombre, correo o id (usr_…)' } },
      required: ['user'],
      additionalProperties: false,
    },
  },
  {
    name: 'summarize',
    description: 'Devuelve el contenido de un hilo o de los mensajes recientes de un canal, listo para resumir con citas.',
    input_schema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Nombre del canal (sin #) o id (cnv_…)' },
        message_id: { type: 'string', description: 'Id de un mensaje del hilo a resumir (en lugar de canal)' },
        days: { type: 'integer', description: 'Días hacia atrás para un canal (1–30, por defecto 7)' },
      },
      additionalProperties: false,
    },
  },
].map((t) => ({ ...t, eager_input_streaming: true }));

/**
 * createToolbox({requester, dest}) -> Promise<{defs, run(name, input), sources, addSource, allow, allowUser, plainOpts, canRead}>
 * dest: the conversation the answer will be posted in (null = only the requester reads it).
 * allow / allowUser / canRead / addSource are async.
 */
async function createToolbox({ requester, dest, exclude = [] }) {
  const db = require('../../db');
  const skip = new Set(exclude); // e.g. the question itself: never cite it back as a source
  const allow = await cx.audienceFilter(requester, dest);
  const allowUser = await cx.userFilter(requester, dest);
  const sources = []; // [{n, kind, channelId, messageId, parentId, label}]
  const byKey = new Map();
  const labels = new Map(); // channelId -> label for the requester

  const canRead = async (ch) => !!ch && !!(await access.canSeeChannel(requester, ch)) && !!(await allow(ch.id));
  const labelOf = async (channelId) => {
    if (!labels.has(channelId)) labels.set(channelId, await cx.channelLabel(await access.getChannel(channelId), requester));
    return labels.get(channelId);
  };

  async function addSource(m) {
    const key = m.id;
    if (byKey.has(key)) return byKey.get(key).n;
    const label = `${await labelOf(m.channelId)} · ${await cx.userName(m.userId)}`;
    if (byKey.has(key)) return byKey.get(key).n;
    const src = {
      n: sources.length + 1, kind: 'message', channelId: m.channelId, messageId: m.id, parentId: m.parentId || null, label, at: m.at,
    };
    sources.push(src); byKey.set(key, src);
    return src.n;
  }
  // Mentions inside message text are rendered for the requester AND the audience (no private names leak).
  const plainOpts = { allow, allowUser };
  const line = async (m) => {
    const n = await addSource(m);
    return `[${n}] ${await labelOf(m.channelId)} — ${await cx.messageLine(m, requester, plainOpts)}`;
  };
  const lines = async (list) => {
    const out = [];
    for (const m of list) out.push(await line(m)); // in order: source numbers follow the listing
    return out;
  };

  async function findChannel(ref) {
    const r = str(ref, 120).replace(/^#/, '');
    if (!r) return null;
    let ch = /^cnv_/.test(r) ? await access.getChannel(r) : null;
    if (!ch) {
      const vis = access.visibleChannelsSql(requester, 'id');
      ch = await db.get(`SELECT * FROM channels WHERE lower(name) = lower(?) AND type IN ('public','private') AND ${vis.sql} ORDER BY created_at, id LIMIT 1`, [r, ...vis.params]);
    }
    return (await canRead(ch)) ? ch : null;
  }
  async function findUser(ref) {
    const r = str(ref, 200).replace(/^@/, '');
    if (!r) return null;
    let u = /^usr_/.test(r) ? await access.getUser(r) : null;
    if (!u && r.includes('@')) u = await access.getUserByEmail(r);
    if (!u) {
      const like = `%${r.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const rows = await db.all(`SELECT ${access.USER_COLS} FROM users WHERE deactivated = 0 AND (name ILIKE ? ESCAPE '\\' OR display_name ILIKE ? ESCAPE '\\') ORDER BY created_at, id LIMIT 20`, [like, like]);
      u = null;
      for (const x of rows) if (await allowUser(x.id)) { u = x; break; }
    }
    if (u && u.email && r.includes('@') && access.isGuest(requester) && u.id !== requester.id) u = null; // guests can't look people up by email
    return u && (await allowUser(u.id)) ? u : null;
  }

  async function threadText(messageId) {
    const m = await messages.getMessage(str(messageId, 80));
    const ch = m && (await access.getChannel(m.channel_id));
    if (!m || !(await canRead(ch))) return null;
    const t = await messages.thread(m.parent_id || m.id, { limit: 300 });
    if (!t) return null;
    return (await lines([t.parent, ...t.replies].filter((x) => !x.deleted))).join('\n');
  }
  async function channelText(ch, { limit = 30, sinceMs = null } = {}) {
    const h = await messages.history(ch.id, { limit });
    let msgs = h.messages.filter((m) => !m.deleted && !m.system);
    if (sinceMs) msgs = msgs.filter((m) => m.at >= sinceMs);
    return (await lines(msgs)).join('\n');
  }

  async function run(name, input) {
    switch (name) {
      case 'search_workspace': {
        const q = str(input.query);
        if (!q) return 'Falta la consulta.';
        const ch = input.channel ? await findChannel(input.channel) : null;
        if (input.channel && !ch) return `No encontré un canal llamado "${str(input.channel, 80)}" que se pueda consultar aquí.`;
        const from = input.from ? await findUser(input.from) : null;
        const days = input.days ? int(input.days, 0, 1, 3650) : 0;
        const opts = { limit: 12, allow, channelId: ch ? ch.id : null, from: from ? from.id : null, after: days ? Date.now() - days * 86400e3 : null };
        const msgs = (await cx.searchMessages(requester, q, { ...opts, limit: opts.limit + skip.size + 6 })).filter((m) => !skip.has(m.id) && !BOT_IDS.has(m.userId)).slice(0, opts.limit);
        const files = ch || from ? [] : await cx.searchFiles(requester, q, { limit: 5, allow });
        const chans = ch || from ? [] : await cx.searchChannels(requester, q, { limit: 4, allow });
        const people = ch || from ? [] : await cx.searchPeople(requester, q, { limit: 4, allowUser });
        const out = [];
        if (msgs.length) out.push('Mensajes:', ...(await lines(msgs)));
        if (files.length) {
          out.push('Archivos:');
          for (const f of files) {
            const parent = await messages.getMessage(f.messageId);
            const n = await addSource({ id: f.messageId, channelId: f.channelId, userId: f.userId, at: f.at, parentId: (parent && parent.parent_id) || null });
            out.push(`[${n}] ${f.name} (compartido por ${await cx.userName(f.userId)} en ${await labelOf(f.channelId)}, ${cx.stamp(f.at)})`);
          }
        }
        if (chans.length) out.push('Canales:', ...chans.map((c) => `#${c.name}${c.topic ? ` — ${c.topic}` : ''} (${c.memberCount} miembros)`));
        if (people.length) out.push('Personas:', ...people.map((p) => `${p.displayName || p.name}${p.title ? `, ${p.title}` : ''}${p.company ? ` (${p.company})` : ''}`));
        return out.length ? out.join('\n') : 'Sin resultados para esa búsqueda.';
      }
      case 'read_thread': {
        const t = await threadText(input.message_id);
        return t || 'No encontré ese hilo o no se puede consultar aquí.';
      }
      case 'read_channel_recent': {
        const ch = await findChannel(input.channel);
        if (!ch) return 'No encontré ese canal o no se puede consultar aquí.';
        const limit = int(input.limit, 30, 1, 80);
        const hours = input.since_hours ? int(input.since_hours, 0, 1, 24 * 365) : 0;
        const t = await channelText(ch, { limit, sinceMs: hours ? Date.now() - hours * 3600e3 : null });
        return t || 'No hay mensajes recientes en ese canal.';
      }
      case 'get_user': {
        const u = await findUser(input.user);
        if (!u) return 'No encontré a esa persona.';
        const tzNow = (() => { try { return u.tz ? new Date().toLocaleTimeString('es', { timeZone: u.tz, hour: '2-digit', minute: '2-digit' }) : ''; } catch { return ''; } })();
        const status = u.status_text && !(u.status_expires_at && u.status_expires_at <= Date.now()) ? `${u.status_emoji || ''} ${u.status_text}`.trim() : '';
        return [
          `Nombre: ${u.name}${u.display_name ? ` (${u.display_name})` : ''}`,
          u.title && `Cargo: ${u.title}`,
          u.company && `Empresa: ${u.company}`,
          `Rol: ${{ owner: 'propietario', admin: 'administrador', member: 'miembro', guest: 'invitado' }[u.role] || u.role}${u.is_bot ? ' (app)' : ''}`,
          u.pronouns && `Pronombres: ${u.pronouns}`,
          u.tz && `Zona horaria: ${u.tz}${tzNow ? ` (hora local ${tzNow})` : ''}`,
          status && `Estado: ${status}`,
          u.deactivated ? 'Cuenta desactivada' : '',
        ].filter(Boolean).join('\n');
      }
      case 'summarize': {
        if (input.message_id) return (await threadText(input.message_id)) || 'No encontré ese hilo o no se puede consultar aquí.';
        const ch = await findChannel(input.channel);
        if (!ch) return 'Indica un canal o un hilo que se pueda consultar aquí.';
        const days = int(input.days, 7, 1, 30);
        return (await channelText(ch, { limit: 150, sinceMs: Date.now() - days * 86400e3 })) || 'No hubo mensajes en ese periodo.';
      }
      default:
        return 'Herramienta desconocida.';
    }
  }

  return { defs: DEFS, run, sources, addSource, allow, allowUser, plainOpts, canRead };
}

module.exports = { DEFS, createToolbox };
