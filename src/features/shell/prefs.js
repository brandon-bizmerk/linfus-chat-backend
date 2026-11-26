// Preference schema for feature #14 (shell). Every key has a default and a validator; unknown keys are dropped,
// invalid values are rejected with a Spanish error. The whole document is small (< 4 KB) and cached in memory.
const HEX = /^#[0-9a-f]{6}$/i;

const oneOf = (...vals) => (v) => (vals.includes(v) ? { ok: true, v } : { ok: false });
const bool = (v) => (typeof v === 'boolean' ? { ok: true, v } : { ok: false });

function validTz(tz) {
  if (tz === '') return true;
  if (typeof tz !== 'string' || tz.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(tz)) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}
const tzv = (v) => (validTz(v) ? { ok: true, v } : { ok: false });

const CUSTOM_KEYS = ['bg', 'hover', 'active', 'activeText', 'text', 'accent'];
function customTheme(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false };
  const out = {};
  for (const k of CUSTOM_KEYS) {
    const c = v[k] === undefined ? DEFAULTS.sidebarCustom[k] : v[k];
    if (typeof c !== 'string' || !HEX.test(c)) return { ok: false };
    out[k] = c.toLowerCase();
  }
  return { ok: true, v: out };
}
function stringList(max, maxLen) {
  return (v) => {
    if (!Array.isArray(v) || v.length > max) return { ok: false };
    const out = [];
    for (const s of v) {
      if (typeof s !== 'string' || !s || s.length > maxLen || !/^[a-z0-9._:-]+$/i.test(s)) return { ok: false };
      if (!out.includes(s)) out.push(s);
    }
    return { ok: true, v: out };
  };
}

const THEMES = ['light', 'dark', 'system'];
const SIDEBAR_THEMES = ['bizmerk', 'aubergine', 'hoth', 'monument', 'nocturne', 'ochin', 'custom'];

const DEFAULTS = Object.freeze({
  // Temas
  theme: 'light',
  sidebarTheme: 'bizmerk',
  sidebarCustom: Object.freeze({ bg: '#001562', hover: '#0b2a8f', active: '#f6e01e', activeText: '#001562', text: '#ffffff', accent: '#f6e01e' }),
  // Mensajes y multimedia (the other message/emoji/huddle settings belong to their features: messages:prefs, emoji:prefs)
  density: 'clean',
  showImages: true, // imágenes y archivos subidos + medios de las vistas previas
  showPreviews: true, // vistas previas de enlaces
  largeEmoji: true, // mensajes solo con emoji en tamaño grande
  convertEmoticons: true, // :) -> 🙂
  // Idioma y región
  lang: 'es',
  tzAuto: true,
  tz: '',
  detectedTz: '',
  clock24: false,
  // Accesibilidad
  reduceMotion: false,
  underlineLinks: false,
  // Marcar como leído
  markReadMode: 'where_left',
  confirmMarkAll: true,
  // Privacidad
  shareTyping: true,
  showLocalTime: true,
  readReceipts: true, // confirmaciones de lectura en mensajes directos (off: ni se envían ni se ven, como WhatsApp)
  // Avanzado
  enterBehavior: 'send', // 'send': Enter envía (Shift+Enter nueva línea) · 'newline': Enter = nueva línea, Ctrl+Enter envía
  // Barra lateral
  sidebarShow: 'all',
  sidebarAvatars: true,
  sidebarAllUnreads: false,
  // Primeros pasos
  tourDone: false,
  tipsDismissed: Object.freeze([]),
});

const SCHEMA = {
  theme: oneOf(...THEMES),
  sidebarTheme: oneOf(...SIDEBAR_THEMES),
  sidebarCustom: customTheme,
  density: oneOf('clean', 'compact'),
  showImages: bool,
  showPreviews: bool,
  largeEmoji: bool,
  convertEmoticons: bool,
  enterBehavior: oneOf('send', 'newline'),
  lang: oneOf('es', 'en'),
  tzAuto: bool,
  tz: tzv,
  detectedTz: tzv,
  clock24: bool,
  reduceMotion: bool,
  underlineLinks: bool,
  markReadMode: oneOf('where_left', 'newest', 'where_left_no_mark'),
  confirmMarkAll: bool,
  shareTyping: bool,
  showLocalTime: bool,
  readReceipts: bool,
  sidebarShow: oneOf('all', 'unreads', 'mentions'),
  sidebarAvatars: bool,
  sidebarAllUnreads: bool,
  tourDone: bool,
  tipsDismissed: stringList(50, 40),
};

/** Merge stored JSON over the defaults (dropping anything that no longer validates). */
function normalize(stored) {
  const out = {};
  for (const k of Object.keys(DEFAULTS)) {
    const d = DEFAULTS[k];
    out[k] = Array.isArray(d) ? [...d] : (d && typeof d === 'object' ? { ...d } : d);
  }
  if (stored && typeof stored === 'object') {
    for (const k of Object.keys(SCHEMA)) {
      if (stored[k] === undefined) continue;
      const r = SCHEMA[k](stored[k]);
      if (r.ok) out[k] = r.v;
    }
  }
  return out;
}

/**
 * Validate a partial patch. Returns {patch} with clean values, or throws a message via `fail(msg)`.
 * Unknown keys are ignored (forward compatibility with newer clients).
 */
function validatePatch(input, fail) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Preferencias inválidas');
  const patch = {};
  for (const [k, v] of Object.entries(input)) {
    if (!Object.prototype.hasOwnProperty.call(SCHEMA, k)) continue;
    const r = SCHEMA[k](v);
    if (!r.ok) fail(`Valor no válido para la preferencia "${k}"`);
    patch[k] = r.v;
  }
  return patch;
}

/** Timezone other people should see for this person ('' when hidden or unknown). */
function publicTz(p) {
  if (!p.showLocalTime) return '';
  return (p.tzAuto ? p.detectedTz : p.tz) || '';
}

module.exports = { DEFAULTS, SCHEMA, THEMES, SIDEBAR_THEMES, normalize, validatePatch, validTz, publicTz };
