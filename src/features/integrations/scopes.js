// Slack-compatible OAuth scopes: catalog (Spanish descriptions for the UI), defaults, and per-conversation-type
// read scopes (channels:* = public, groups:* = private, im:* = DMs, mpim:* = group DMs).

const CATALOG = [
  { id: 'chat:write', group: 'mensajes', label: 'Enviar mensajes como la app (o como tú, con token personal)' },
  { id: 'chat:write.public', group: 'mensajes', label: 'Enviar mensajes a canales públicos sin ser miembro', botOnly: true },
  { id: 'chat:write.customize', group: 'mensajes', label: 'Cambiar el nombre y el ícono al enviar mensajes', botOnly: true },
  { id: 'channels:read', group: 'canales', label: 'Ver los canales públicos' },
  { id: 'channels:history', group: 'canales', label: 'Leer los mensajes de canales públicos' },
  { id: 'channels:join', group: 'canales', label: 'Unirse a canales públicos' },
  { id: 'channels:manage', group: 'canales', label: 'Crear canales públicos e invitar personas' },
  { id: 'groups:read', group: 'canales', label: 'Ver los canales privados donde está' },
  { id: 'groups:history', group: 'canales', label: 'Leer los mensajes de canales privados donde está' },
  { id: 'groups:write', group: 'canales', label: 'Crear canales privados e invitar personas' },
  { id: 'im:read', group: 'directos', label: 'Ver sus mensajes directos' },
  { id: 'im:history', group: 'directos', label: 'Leer sus mensajes directos' },
  { id: 'im:write', group: 'directos', label: 'Abrir mensajes directos con personas' },
  { id: 'mpim:read', group: 'directos', label: 'Ver sus mensajes directos grupales' },
  { id: 'mpim:history', group: 'directos', label: 'Leer sus mensajes directos grupales' },
  { id: 'users:read', group: 'personas', label: 'Ver las personas del espacio de trabajo' },
  { id: 'users:read.email', group: 'personas', label: 'Ver el correo de las personas' },
  { id: 'reactions:read', group: 'mensajes', label: 'Ver reacciones' },
  { id: 'reactions:write', group: 'mensajes', label: 'Agregar y quitar reacciones' },
  { id: 'pins:write', group: 'mensajes', label: 'Fijar mensajes' },
  { id: 'files:read', group: 'archivos', label: 'Ver archivos' },
  { id: 'files:write', group: 'archivos', label: 'Subir archivos' },
  { id: 'search:read', group: 'busqueda', label: 'Buscar mensajes', userOnly: true },
  { id: 'commands', group: 'comandos', label: 'Agregar comandos de barra (/comando)', botOnly: true },
];
const ALL = new Set(CATALOG.map((s) => s.id));

const BOT_DEFAULT = ['chat:write', 'channels:read', 'channels:history', 'groups:read', 'groups:history', 'im:read', 'im:history', 'im:write',
  'mpim:read', 'mpim:history', 'users:read', 'reactions:read', 'reactions:write', 'files:read', 'files:write', 'commands'];
const USER_DEFAULT = ['chat:write', 'channels:read', 'channels:history', 'groups:read', 'groups:history', 'im:read', 'im:history',
  'mpim:read', 'mpim:history', 'users:read', 'reactions:read', 'reactions:write', 'files:read', 'files:write', 'search:read'];

// Keep only known scopes that apply to this token kind.
function clean(list, kind) {
  const arr = Array.isArray(list) ? list : String(list || '').split(/[\s,]+/);
  const out = [];
  for (const raw of arr) {
    const s = String(raw || '').trim();
    const def = CATALOG.find((c) => c.id === s);
    if (!def || out.includes(s)) continue;
    if (kind === 'bot' && def.userOnly) continue;
    if (kind === 'user' && def.botOnly) continue;
    out.push(s);
  }
  return out;
}

const PREFIX = { public: 'channels', private: 'groups', dm: 'im', group: 'mpim' };
const readScope = (type) => `${PREFIX[type] || 'channels'}:read`;
const historyScope = (type) => `${PREFIX[type] || 'channels'}:history`;
const manageScope = (type) => (type === 'private' ? 'groups:write' : 'channels:manage');
// Slack "types" param values -> our channel types
const TYPE_MAP = { public_channel: 'public', private_channel: 'private', im: 'dm', mpim: 'group' };

module.exports = { CATALOG, ALL, BOT_DEFAULT, USER_DEFAULT, clean, readScope, historyScope, manageScope, TYPE_MAP };
