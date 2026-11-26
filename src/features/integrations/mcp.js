// MCP server (Model Context Protocol, Streamable HTTP, stateless) at /mcp so Claude — or any MCP client — can work
// with Bizmerk. Auth: "Authorization: Bearer xoxp-…" (personal API token; app tokens also work). Every tool runs with
// exactly that person's permissions (guests stay inside their channels) and the token's scopes.
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');
const db = require('../../db');
const config = require('../../config');
const access = require('../../core/access');
const messages = require('../../core/messages');
const search = require('../../core/search');
const views = require('../../core/views');
const mentions = require('../../core/mentions');
const { limiter } = require('../../core/util');
const store = require('./store');
const svc = require('./service');
const emoji = require('./emoji');

const mcpLimiter = limiter({ max: 120, windowMs: 60e3 });
const MAX_CHARS = 60000;

const name = (u) => (u ? (u.display_name || u.name) : 'Desconocido');
const when = (ms, tz) => new Date(ms).toLocaleString('es', { dateStyle: 'medium', timeStyle: 'short', timeZone: tz || undefined });

async function channelLabel(ch, viewer) {
  if (ch.type === 'dm' || ch.type === 'group') {
    const rows = await db.all('SELECT user_id FROM channel_members WHERE channel_id = ? AND user_id <> ? ORDER BY user_id', [ch.id, viewer.id]);
    const others = [];
    for (const r of rows) others.push(name(await access.getUser(r.user_id)));
    return `${ch.type === 'dm' ? 'DM' : 'Grupo'} con ${others.join(', ') || 'ti'}`;
  }
  return `#${ch.name}`;
}

// "#ventas", "ventas", "cnv_…", or a person ("@Ana") for DMs.
async function findChannel(auth, ref, mode) {
  const s = String(ref || '').trim();
  let id = s;
  if (!/^cnv_[a-z0-9]+$/i.test(s)) {
    const nm = s.replace(/^#/, '').toLowerCase();
    const f = access.visibleChannelsSql(auth.user, 'id');
    const row = await db.get(`SELECT id FROM channels WHERE ${f.sql} AND name = ? AND type IN ('public','private') LIMIT 1`, [...f.params, nm]);
    if (!row) svc.fail('channel_not_found', `No encontré el canal "${s}" (o no tienes acceso)`);
    id = row.id;
  }
  return svc.channelFor(auth, id, mode);
}

// mentions.toPlain needs sync name lookups: preload every author / mentioned person and channel first.
async function renderMessages(list, viewer) {
  const shown = list.filter((m) => !m.deleted);
  const users = new Map();
  const chans = new Map();
  for (const m of shown) {
    const p = mentions.parse(`${m.text || ''} ${messages.blocksText(m.blocks) || ''}`);
    for (const id of [m.userId, ...p.users]) if (id && !users.has(id)) users.set(id, await access.getUser(id));
    for (const id of p.channels) if (!chans.has(id)) chans.set(id, await access.getChannel(id));
  }
  const u = (id) => users.get(id);
  const plain = (t) => mentions.toPlain(t, { userName: (id) => name(u(id)), channelName: (id) => (chans.get(id) || {}).name });
  return shown.map((m) => {
    const bits = [`[${when(m.at, viewer.tz)}] ${name(u(m.userId))} (message_id: ${m.id})`];
    bits.push(plain(m.text) || plain(messages.blocksText(m.blocks)));
    if (m.files && m.files.length) bits.push(`Archivos: ${m.files.map((f) => f.name).join(', ')}`);
    const r = Object.entries(m.reactions || {}).map(([e, us]) => `${e} ${us.length}`).join('  ');
    if (r) bits.push(`Reacciones: ${r}`);
    if (m.replyCount) bits.push(`Hilo: ${m.replyCount} respuesta(s)`);
    return bits.filter(Boolean).join('\n');
    }).join('\n\n').slice(0, MAX_CHARS);
}

const text = (s) => ({ content: [{ type: 'text', text: String(s) }] });
const safe = (fn) => async (args) => {
  try { return await fn(args || {}); } catch (e) {
    return { isError: true, content: [{ type: 'text', text: e instanceof svc.ApiError ? `Error: ${e.message}` : (e && e.expose ? `Error: ${e.message}` : 'Error interno') }] };
  }
};

async function buildServer(auth) {
  const team = await store.teamName();
  const server = new McpServer({ name: 'bizmerk', version: '1.0.0' }, {
    instructions: `Bizmerk (${team}) — chat del equipo y sus clientes. Actúas como ${name(auth.user)}; solo ves lo que esa persona puede ver.`,
  });

  server.registerTool('search_messages', {
    title: 'Buscar mensajes',
    description: 'Busca mensajes en los canales y conversaciones que la persona puede ver. Admite frases entre comillas.',
    inputSchema: { query: z.string().min(2).describe('Texto a buscar'), channel: z.string().optional().describe('Limitar a un canal (#nombre o id)'), limit: z.number().int().min(1).max(50).optional() },
    annotations: { readOnlyHint: true },
  }, safe(async ({ query, channel, limit }) => {
    if (auth.scopes && !auth.scopes.has('search:read') && !auth.user.is_bot) svc.fail('missing_scope', 'Falta el permiso search:read');
    const ch = channel ? await findChannel(auth, channel, 'history') : null;
    const r = await search.query(auth.user, query, { channelId: ch ? ch.id : undefined, limit: limit || 20 });
    if (!r.results.length) return text('Sin resultados.');
    const parts = [];
    for (const m of r.results) {
      const mc = m.channel ? await access.getChannel(m.channel.id) : null;
      parts.push(`${mc ? await channelLabel(mc, auth.user) : ''}\n${await renderMessages([m], auth.user)}`);
    }
    const out = parts.join('\n\n');
    return text(`${r.total} resultado(s). Mostrando ${r.results.length}:\n\n${out}`.slice(0, MAX_CHARS));
  }));

  server.registerTool('list_channels', {
    title: 'Listar canales',
    description: 'Lista los canales (y opcionalmente mensajes directos) que la persona puede ver, con su id, tema y si es miembro.',
    inputSchema: { include_dms: z.boolean().optional().describe('Incluir mensajes directos y grupos') },
    annotations: { readOnlyHint: true },
  }, safe(async ({ include_dms: dms }) => {
    svc.needScope(auth, 'channels:read');
    const list = (await views.visibleChannels(auth.user)).filter((c) => !c.archived && (dms || (c.type !== 'dm' && c.type !== 'group')));
    const lines = [];
    for (const c of list) {
      const ch = await access.getChannel(c.id);
      lines.push(`${await channelLabel(ch, auth.user)} (id: ${c.id}) · ${c.type === 'private' ? 'privado' : c.type === 'public' ? 'público' : 'directo'} · ${c.memberCount} miembro(s)${c.isMember ? ' · eres miembro' : ''}${c.unread ? ` · ${c.unread} sin leer` : ''}${c.topic ? ` · Tema: ${c.topic}` : ''}`);
    }
    return text(lines.length ? lines.join('\n') : 'No hay canales visibles.');
  }));

  server.registerTool('read_channel', {
    title: 'Leer canal',
    description: 'Lee los mensajes más recientes de un canal o conversación (más antiguos primero).',
    inputSchema: { channel: z.string().describe('#nombre o id del canal'), limit: z.number().int().min(1).max(100).optional(), before: z.string().optional().describe('message_id: leer mensajes anteriores a este') },
    annotations: { readOnlyHint: true },
  }, safe(async ({ channel, limit, before }) => {
    const ch = await findChannel(auth, channel, 'history');
    const r = await messages.history(ch.id, { before: before || undefined, limit: limit || 30 });
    return text(`${await channelLabel(ch, auth.user)}${ch.topic ? ` — ${ch.topic}` : ''}\n\n${(await renderMessages(r.messages, auth.user)) || 'Sin mensajes.'}${r.hasMore ? '\n\n(Hay mensajes anteriores: usa before con el primer message_id.)' : ''}`);
  }));

  server.registerTool('read_thread', {
    title: 'Leer hilo',
    description: 'Lee un hilo completo a partir del id de su mensaje original o de cualquier respuesta.',
    inputSchema: { message_id: z.string().describe('Id del mensaje (msg_…)') },
    annotations: { readOnlyHint: true },
  }, safe(async ({ message_id: id }) => {
    const m = await db.get('SELECT channel_id FROM messages WHERE id = ?', [String(id)]);
    if (!m) svc.fail('thread_not_found', 'Ese mensaje no existe');
    const ch = await svc.channelFor(auth, m.channel_id, 'history');
    const t = await messages.thread(String(id));
    return text(`Hilo en ${await channelLabel(ch, auth.user)}\n\n${await renderMessages([t.parent, ...t.replies], auth.user)}`);
  }));

  server.registerTool('post_message', {
    title: 'Enviar mensaje',
    description: 'Envía un mensaje a un canal o conversación (o responde en un hilo). Usa formato mrkdwn: *negrita*, _cursiva_, `código`.',
    inputSchema: { channel: z.string().describe('#nombre o id'), text: z.string().min(1).max(40000), thread_id: z.string().optional().describe('message_id del hilo al que respondes') },
    annotations: { readOnlyHint: false, destructiveHint: false },
  }, safe(async ({ channel, text: t, thread_id: threadId }) => {
    const ch = await findChannel(auth, channel, 'none');
    const v = await svc.post(auth, { channelId: ch.id, text: t, threadTs: threadId });
    return text(`Mensaje enviado a ${await channelLabel(ch, auth.user)} (message_id: ${v.id}).`);
  }));

  server.registerTool('add_reaction', {
    title: 'Reaccionar',
    description: 'Agrega una reacción con emoji a un mensaje (nombre como "thumbsup" o el emoji).',
    inputSchema: { message_id: z.string(), emoji: z.string().min(1).max(64) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, safe(async ({ message_id: id, emoji: e }) => {
    svc.needScope(auth, 'reactions:write');
    const m = await db.get('SELECT id, channel_id, deleted FROM messages WHERE id = ?', [String(id)]);
    if (!m || m.deleted) svc.fail('message_not_found', 'Ese mensaje no existe');
    const ch = await svc.channelFor(auth, m.channel_id, 'none');
    if (!(await access.isMember(auth.user, ch))) svc.fail('not_in_channel', 'Debes ser miembro de la conversación');
    const em = emoji.fromName(e);
    if (!em) svc.fail('invalid_name', 'Emoji inválido');
    if (!(await db.get('SELECT 1 AS x FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?', [m.id, auth.user.id, em]))) await messages.toggleReaction(auth.user, { id: m.id, emoji: em });
    return text(`Reacción ${em} agregada.`);
  }));

  server.registerTool('get_user', {
    title: 'Ver persona',
    description: 'Muestra el perfil de una persona: nombre, cargo, empresa, zona horaria y estado. Acepta id, correo o nombre.',
    inputSchema: { user: z.string().describe('usr_…, correo o nombre') },
    annotations: { readOnlyHint: true },
  }, safe(async ({ user: ref }) => {
    svc.needScope(auth, 'users:read');
    const s = String(ref || '').trim().replace(/^@/, '');
    let u = null;
    if (/^usr_/.test(s)) u = (await access.canSeeUser(auth.user, s)) ? await access.getUser(s) : null;
    else if (s.includes('@') && !access.isGuest(auth.user)) { const x = await access.getUserByEmail(s); u = x && (await access.canSeeUser(auth.user, x.id)) ? x : null; } else {
      const visible = [...(await access.visibleUserIds(auth.user))];
      const needle = s.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`);
      const rows = await db.all(`SELECT ${access.USER_COLS} FROM users WHERE id IN (SELECT value FROM bz_each(?)) AND (lower(name) LIKE ? OR lower(display_name) LIKE ?) ORDER BY name, id LIMIT 5`,
        [JSON.stringify(visible), `%${needle}%`, `%${needle}%`]);
      u = rows[0] || null;
    }
    if (!u) svc.fail('user_not_found', 'No encontré a esa persona');
    const p = views.publicUser(u, auth.user);
    const lines = [`${p.name}${p.displayName ? ` (${p.displayName})` : ''} — id: ${p.id}`];
    if (p.title) lines.push(`Cargo: ${p.title}`);
    if (p.company) lines.push(`Empresa: ${p.company}`);
    lines.push(`Rol: ${{ owner: 'Dueño', admin: 'Administrador', member: 'Miembro', guest: 'Invitado' }[p.role] || p.role}${p.isBot ? ' (app)' : ''}`);
    if (p.email && auth.scopes.has('users:read.email')) lines.push(`Correo: ${p.email}`);
    if (p.tz) lines.push(`Zona horaria: ${p.tz}`);
    if (p.status) lines.push(`Estado: ${[p.status.emoji, p.status.text].filter(Boolean).join(' ')}`);
    if (p.deactivated) lines.push('Cuenta desactivada');
    return text(lines.join('\n'));
  }));

  return server;
}

function register(ctx) {
  const { app } = ctx;
  const deny = (res, status, message, code) => res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: null });

  app.post('/mcp', async (req, res) => {
    const raw = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || ''));
    const auth = raw ? await store.resolveToken(raw[1]) : null;
    if (!auth) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="bizmerk", error="invalid_token"');
      return deny(res, 401, 'Token inválido: usa un token personal (xoxp-…) de Bizmerk › Integraciones', -32001);
    }
    if (mcpLimiter(auth.token.id)) { res.setHeader('Retry-After', '30'); return deny(res, 429, 'Demasiadas solicitudes, espera un momento', -32002); }
    const server = await buildServer(auth);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error('[mcp]', e);
      if (!res.headersSent) deny(res, 500, 'Error interno', -32603);
    }
  });
  const notAllowed = (req, res) => { res.setHeader('Allow', 'POST'); deny(res, 405, 'Método no permitido', -32000); };
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);
  void config;
}

module.exports = { register, buildServer };
