// Workspace file policy. Size limit and type allow/block list are the workspace policies owned by 08 admin
// (ctx.policies, settings key 'policies' → files {maxMb, mode, extensions}, edited in Administración › Configuración ›
// Archivos) so there is ONE source of truth; 06 keeps its own extras in 'files.policy': guest uploads, clips, quota.
// Without the admin feature, everything falls back to 'files.policy'.
// 'files.policy' lives in memory (this module is its only writer): load() reads it at start (register) and update()
// refreshes the copy, so get() / forUser() stay synchronous for every feature (multer limits, canvases, bootstrap).
const db = require('../../db');
const access = require('../../core/access');
const config = require('../../config');
const { AppError } = require('../../core/util');
const { extOf } = require('./text');

const MB = 1024 * 1024;
// Hard ceiling for this server (config.MAX_UPLOAD_BYTES, also used by multer and the admin policy editor).
const instanceMaxBytes = () => Math.max(MB, Number(config.MAX_UPLOAD_BYTES) || 50 * MB);
let shared = () => null; // () => ctx.policies (08 admin) once registered
const bindShared = (fn) => { shared = typeof fn === 'function' ? fn : () => null; };
const sharedPolicies = () => { try { const p = shared(); return p && typeof p.get === 'function' && typeof p.merge === 'function' ? p : null; } catch { return null; } };
const EXECUTABLES = ['exe', 'msi', 'bat', 'cmd', 'com', 'scr', 'ps1', 'vbs', 'jar', 'apk', 'dmg', 'app', 'sh'];
const CLIP_LENGTHS = [60, 120, 300, 600, 900, 1800];

const DEFAULTS = {
  maxMb: 50,
  mode: 'all', // 'all' | 'allow' (only these) | 'block' (all except these)
  exts: [],
  guestsCanUpload: true,
  clipsEnabled: true,
  clipMaxSeconds: 300,
  quotaGb: null, // null = no limit (owner only)
};

function cleanExts(list) {
  const out = [];
  for (const e of Array.isArray(list) ? list : String(list || '').split(/[\s,;]+/)) {
    const x = String(e || '').trim().toLowerCase().replace(/^\*?\./, '').replace(/[^a-z0-9]/g, '').slice(0, 15);
    if (x && !out.includes(x)) out.push(x);
    if (out.length >= 200) break;
  }
  return out;
}

let stored = {};
const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
async function load() {
  const v = await db.getSetting('files.policy', {});
  stored = isObj(v) ? v : {};
  return get();
}
async function saveStored(v) {
  await db.setSetting('files.policy', v);
  stored = { ...v };
}

function get() {
  const s = { ...DEFAULTS, maxMb: instanceMaxBytes() / MB, ...stored };
  const sp = sharedPolicies();
  const wf = sp && sp.get().files;
  if (wf) Object.assign(s, { maxMb: wf.maxMb, mode: wf.mode, exts: wf.extensions });
  s.maxMb = Math.min(Math.max(1, Math.round(Number(s.maxMb) || DEFAULTS.maxMb)), instanceMaxBytes() / MB);
  if (!['all', 'allow', 'block'].includes(s.mode)) s.mode = 'all';
  s.exts = cleanExts(s.exts);
  s.guestsCanUpload = s.guestsCanUpload !== false;
  s.clipsEnabled = s.clipsEnabled !== false;
  s.clipMaxSeconds = CLIP_LENGTHS.includes(Number(s.clipMaxSeconds)) ? Number(s.clipMaxSeconds) : 300;
  s.quotaGb = s.quotaGb === null || s.quotaGb === undefined || s.quotaGb === '' || !(Number(s.quotaGb) > 0) ? null : Math.min(Number(s.quotaGb), 1e6);
  return s;
}

// Apply an admin update. Only owners may change the storage quota.
async function update(user, patch = {}) {
  const cur = get();
  const next = { ...cur };
  if (patch.maxMb !== undefined) {
    const v = Math.round(Number(patch.maxMb));
    if (!(v >= 1)) throw new AppError('Escribe un tamaño máximo válido (en MB).', { code: 'bad_value' });
    if (v * MB > instanceMaxBytes()) throw new AppError(`El servidor admite como máximo ${instanceMaxBytes() / MB} MB por archivo.`, { code: 'bad_value' });
    next.maxMb = v;
  }
  if (patch.mode !== undefined) {
    if (!['all', 'allow', 'block'].includes(patch.mode)) throw new AppError('Opción de tipos de archivo inválida', { code: 'bad_value' });
    next.mode = patch.mode;
  }
  if (patch.exts !== undefined) next.exts = cleanExts(patch.exts);
  if (next.mode === 'allow' && !next.exts.length) throw new AppError('Agrega al menos una extensión permitida.', { code: 'bad_value' });
  if (patch.guestsCanUpload !== undefined) next.guestsCanUpload = !!patch.guestsCanUpload;
  if (patch.clipsEnabled !== undefined) next.clipsEnabled = !!patch.clipsEnabled;
  if (patch.clipMaxSeconds !== undefined) {
    if (!CLIP_LENGTHS.includes(Number(patch.clipMaxSeconds))) throw new AppError('Duración de clip inválida', { code: 'bad_value' });
    next.clipMaxSeconds = Number(patch.clipMaxSeconds);
  }
  if (patch.quotaGb !== undefined) {
    if (!access.isOwner(user)) throw new AppError('Solo la persona propietaria puede cambiar el límite de almacenamiento.', { status: 403, code: 'forbidden' });
    const q = patch.quotaGb === null || patch.quotaGb === '' ? null : Number(patch.quotaGb);
    if (q !== null && !(q > 0)) throw new AppError('Escribe un límite de almacenamiento válido (en GB).', { code: 'bad_value' });
    next.quotaGb = q;
  }
  const sp = sharedPolicies();
  if (sp) {
    // size / types live in the workspace policies (08 admin): validate + save there, keep only the extras here
    const files = {};
    if (patch.maxMb !== undefined) files.maxMb = next.maxMb;
    if (patch.mode !== undefined) files.mode = next.mode;
    if (patch.exts !== undefined || patch.mode !== undefined) files.extensions = next.exts;
    if (Object.keys(files).length) await sp.save(sp.merge({ files }));
    const { maxMb, mode, exts, ...extras } = next;
    await saveStored(extras);
    return { policy: get(), sharedChanged: Object.keys(files).length > 0, publicPolicies: typeof sp.publicPolicies === 'function' ? sp.publicPolicies() : null };
  }
  await saveStored(next);
  return { policy: get(), sharedChanged: false, publicPolicies: null };
}

const usedBytes = async () => (await db.get('SELECT COALESCE(SUM(size), 0) AS n FROM files')).n;

// Policy as seen by one user (never exposes the quota to non-admins).
function forUser(user) {
  const p = get();
  const guestBlocked = access.isGuest(user) && !p.guestsCanUpload;
  const out = {
    maxBytes: p.maxMb * MB,
    maxMb: p.maxMb,
    mode: p.mode,
    exts: p.exts,
    clipsEnabled: p.clipsEnabled,
    clipMaxSeconds: p.clipMaxSeconds,
    canUpload: !guestBlocked,
    reason: guestBlocked ? 'Los invitados no pueden subir archivos en este espacio de trabajo.' : '',
    instanceMaxMb: instanceMaxBytes() / MB,
  };
  if (access.isAdmin(user)) Object.assign(out, { guestsCanUpload: p.guestsCanUpload, quotaGb: p.quotaGb, executables: EXECUTABLES, clipLengths: CLIP_LENGTHS });
  return out;
}

const fmtSize = (b) => (b >= 1024 * MB ? `${+(b / (1024 * MB)).toFixed(1)} GB` : `${Math.round(b / MB)} MB`);

// Throws an AppError with the Slack-style message when a file breaks the policy. extra: {bytes pending in this request}
async function check(user, { name, size }, { pendingBytes = 0, skipType = false } = {}) {
  const p = get();
  if (access.isGuest(user) && !p.guestsCanUpload) throw new AppError('Los invitados no pueden subir archivos en este espacio de trabajo.', { status: 403, code: 'uploads_disabled_for_role' });
  if (!(size > 0)) throw new AppError(`${name} está vacío y no se puede subir.`, { code: 'empty_file' });
  if (size > p.maxMb * MB) throw new AppError(`${name} supera el límite de ${fmtSize(p.maxMb * MB)} de este espacio de trabajo.`, { status: 413, code: 'file_too_large' });
  const ext = extOf(name);
  if (!skipType && ((p.mode === 'allow' && !p.exts.includes(ext)) || (p.mode === 'block' && ext && p.exts.includes(ext)))) {
    throw new AppError(ext ? `Los archivos .${ext} no están permitidos en este espacio de trabajo.` : 'Este tipo de archivo no está permitido en este espacio de trabajo.', { status: 415, code: 'file_type_not_allowed' });
  }
  if (p.quotaGb && (await usedBytes()) + pendingBytes + size > p.quotaGb * 1024 * MB) {
    throw new AppError('Tu espacio de trabajo se quedó sin almacenamiento. Pide a un administrador que libere espacio.', { status: 507, code: 'storage_quota_exceeded' });
  }
}

module.exports = { MB, DEFAULTS, bindShared, EXECUTABLES, CLIP_LENGTHS, instanceMaxBytes, load, get, update, forUser, check, usedBytes, fmtSize, cleanExts };
