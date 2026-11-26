// Workspace policies (settings key 'policies'): who can create channels / use @channel / invite / manage user groups,
// message edit & delete windows, file rules, name display, retention. Stored values are merged over DEFAULTS and
// validated on write. Every client receives publicPolicies() in its bootstrap and 'workspace:policies' on change.
const { AppError, isObj } = require('../../core/util');

const WINDOWS = ['any', 'never', 1, 5, 30, 60, 1440, 10080]; // minutes
const THRESHOLDS = {
  createPublic: ['members', 'admins'],
  createPrivate: ['members', 'admins'],
  broadcast: ['everyone', 'members', 'admins'],
  invite: ['members', 'admins'],
  userGroups: ['members', 'admins'],
};
const BLOCK_PRESET = ['exe', 'msi', 'bat', 'cmd', 'com', 'scr', 'ps1', 'vbs', 'jar', 'apk', 'dmg', 'app'];

const DEFAULTS = Object.freeze({
  channels: { createPublic: 'members', createPrivate: 'members' },
  mentions: { broadcast: 'members' },
  invites: { who: 'members' },
  userGroups: { manage: 'members' },
  messages: { editWindow: 'any', deleteWindow: 'any' },
  files: { maxMb: 50, mode: 'all', extensions: [] },
  names: { display: 'display', editFull: true, editDisplay: true, guidelines: '' },
  retention: { mode: 'keep', days: 365, effectiveAt: null },
});

const bad = (msg) => new AppError(msg, { status: 400, code: 'bad_setting' });
const clone = (o) => JSON.parse(JSON.stringify(o));

function create({ db, maxUploadMb = 50 }) {
  // The policies live in memory (this feature is their only writer): load() reads them from the database at start
  // and save() refreshes the copy, so get()/allows()/fileProblem()/publicPolicies() stay synchronous for every feature.
  let cache = null;
  let stored = {};

  function get() {
    if (cache) return cache;
    const out = clone(DEFAULTS);
    for (const k of Object.keys(out)) if (isObj(stored[k])) Object.assign(out[k], stored[k]);
    out.files.maxMb = Math.min(Math.max(1, Number(out.files.maxMb) || maxUploadMb), maxUploadMb);
    cache = out;
    return out;
  }
  async function load() {
    const s = await db.getSetting('policies', {});
    stored = isObj(s) ? s : {};
    cache = null;
    return get();
  }

  const pick = (v, allowed, label) => {
    if (!allowed.includes(v)) throw bad(`Valor inválido para ${label}`);
    return v;
  };
  const windowValue = (v, label) => {
    const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
    return pick(n, WINDOWS, label);
  };
  const extList = (arr) => [...new Set((Array.isArray(arr) ? arr : String(arr || '').split(/[\s,;]+/))
    .map((e) => String(e).trim().toLowerCase().replace(/^\.+/, ''))
    .filter((e) => /^[a-z0-9]{1,12}$/.test(e)))].slice(0, 200);

  // Validate a partial change set against the current values. Returns the full next policies object.
  function merge(changes, { now = Date.now() } = {}) {
    const cur = get();
    const next = clone(cur);
    const c = isObj(changes) ? changes : {};
    if (isObj(c.channels)) {
      if (c.channels.createPublic !== undefined) next.channels.createPublic = pick(c.channels.createPublic, THRESHOLDS.createPublic, 'crear canales públicos');
      if (c.channels.createPrivate !== undefined) next.channels.createPrivate = pick(c.channels.createPrivate, THRESHOLDS.createPrivate, 'crear canales privados');
    }
    if (isObj(c.mentions) && c.mentions.broadcast !== undefined) next.mentions.broadcast = pick(c.mentions.broadcast, THRESHOLDS.broadcast, '@channel');
    if (isObj(c.invites) && c.invites.who !== undefined) next.invites.who = pick(c.invites.who, THRESHOLDS.invite, 'invitaciones');
    if (isObj(c.userGroups) && c.userGroups.manage !== undefined) next.userGroups.manage = pick(c.userGroups.manage, THRESHOLDS.userGroups, 'grupos de usuarios');
    if (isObj(c.messages)) {
      if (c.messages.editWindow !== undefined) next.messages.editWindow = windowValue(c.messages.editWindow, 'edición de mensajes');
      if (c.messages.deleteWindow !== undefined) next.messages.deleteWindow = windowValue(c.messages.deleteWindow, 'eliminación de mensajes');
    }
    if (isObj(c.files)) {
      if (c.files.maxMb !== undefined) {
        const n = Number(c.files.maxMb);
        if (!Number.isInteger(n) || n < 1 || n > maxUploadMb) throw bad(`El tamaño máximo debe estar entre 1 y ${maxUploadMb} MB`);
        next.files.maxMb = n;
      }
      if (c.files.mode !== undefined) next.files.mode = pick(c.files.mode, ['all', 'block', 'allow'], 'tipos de archivo');
      if (c.files.extensions !== undefined) next.files.extensions = extList(c.files.extensions);
      if (next.files.mode === 'allow' && !next.files.extensions.length) throw bad('Escribe al menos una extensión permitida');
    }
    if (isObj(c.names)) {
      if (c.names.display !== undefined) next.names.display = pick(c.names.display, ['display', 'full'], 'visualización del nombre');
      if (c.names.editFull !== undefined) next.names.editFull = !!c.names.editFull;
      if (c.names.editDisplay !== undefined) next.names.editDisplay = !!c.names.editDisplay;
      if (c.names.guidelines !== undefined) next.names.guidelines = String(c.names.guidelines || '').replace(/\u0000/g, '').trim().slice(0, 500);
    }
    if (isObj(c.retention)) {
      const mode = c.retention.mode !== undefined ? pick(c.retention.mode, ['keep', 'delete'], 'retención') : next.retention.mode;
      let days = c.retention.days !== undefined ? Number(c.retention.days) : next.retention.days;
      if (mode === 'delete' && (!Number.isInteger(days) || days < 1 || days > 36500)) throw bad('Los días de retención deben estar entre 1 y 36500');
      if (!Number.isInteger(days) || days < 1) days = 365;
      // Shortening retention takes effect 24 h later (so it can be undone); keeping / lengthening is immediate.
      const shortens = mode === 'delete' && (cur.retention.mode === 'keep' || days < cur.retention.days);
      const effectiveAt = mode === 'keep' ? null
        : shortens ? now + 24 * 36e5
          : (cur.retention.effectiveAt && cur.retention.effectiveAt > now ? cur.retention.effectiveAt : now);
      next.retention = { mode, days, effectiveAt };
    }
    return next;
  }

  async function save(next) {
    await db.setSetting('policies', next);
    stored = clone(next);
    cache = null;
    return get();
  }

  // Role threshold check: 'everyone' (incl. guests) | 'members' (no guests) | 'admins'
  function allows(threshold, user) {
    if (!user) return false;
    if (user.is_bot) return true;
    if (threshold === 'everyone') return true;
    if (threshold === 'members') return user.role !== 'guest';
    if (threshold === 'admins') return user.role === 'owner' || user.role === 'admin';
    return false;
  }

  // Minutes allowed after posting; null = no limit; 0 = never.
  const windowMinutes = (w) => (w === 'any' ? null : w === 'never' ? 0 : Number(w));

  const fileExt = (name) => { const m = /\.([a-z0-9]{1,12})$/i.exec(String(name || '')); return m ? m[1].toLowerCase() : ''; };
  // Returns an error message when a file breaks the workspace file rules, else null.
  function fileProblem(name, size) {
    const f = get().files;
    if (Number(size) > f.maxMb * 1024 * 1024) return `El archivo supera el límite de ${f.maxMb} MB de tu espacio de trabajo`;
    const ext = fileExt(name);
    if (f.mode === 'block' && ext && f.extensions.includes(ext)) return `Tu espacio de trabajo no permite archivos .${ext}`;
    if (f.mode === 'allow' && !f.extensions.includes(ext)) return ext ? `Tu espacio de trabajo no permite archivos .${ext}` : 'Tu espacio de trabajo solo permite ciertos tipos de archivo';
    return null;
  }

  // What every client may know (drives UI gating; the server re-checks everything).
  function publicPolicies() {
    const p = get();
    return {
      channels: { ...p.channels },
      mentions: { ...p.mentions },
      invites: { ...p.invites },
      userGroups: { ...p.userGroups },
      messages: { ...p.messages },
      files: { maxMb: p.files.maxMb, mode: p.files.mode, extensions: [...p.files.extensions] },
      names: { ...p.names },
      retention: { mode: p.retention.mode, days: p.retention.days, effectiveAt: p.retention.effectiveAt },
    };
  }

  return { get, load, merge, save, allows, windowMinutes, fileProblem, fileExt, publicPolicies, invalidate: load, DEFAULTS, WINDOWS, BLOCK_PRESET };
}

module.exports = { create, DEFAULTS, WINDOWS, BLOCK_PRESET };
