// Workflow definition: normalization (safe shapes for drafts), publish checks (Spanish problems list),
// variable catalog and compilation of the step tree into a linear program with jumps (for condition branches).
const crypto = require('crypto');
const { FREQUENCIES, DATE_RE, TIME_RE, validTz } = require('./schedule');

const TRIGGERS = ['shortcut', 'member_joined', 'reaction', 'schedule', 'webhook'];
const STEP_TYPES = ['message', 'form', 'wait', 'reaction', 'list_item', 'webhook', 'condition'];
const FIELD_TYPES = ['text', 'paragraph', 'select', 'date', 'user'];
const VAR_TYPES = ['text', 'user', 'channel'];
const OPS = ['equals', 'not_equals', 'contains', 'not_contains', 'is_empty', 'is_not_empty', 'greater_than', 'less_than'];
const METHODS = ['POST', 'GET', 'PUT', 'PATCH', 'DELETE'];
const WAIT_UNITS = { minutes: 60e3, hours: 3600e3, days: 86400e3 };
const COLORS = ['navy', 'blue', 'green', 'yellow', 'orange', 'red', 'purple', 'teal'];
const RUN_ACCESS = ['everyone', 'members', 'collaborators'];
const MAX_STEPS = 25;
const MAX_FIELDS = 15;
const MAX_TEXT = 4000;

const STEP_ID_RE = /^s_[a-z0-9]{3,16}$/;
const FIELD_ID_RE = /^f_[a-z0-9]{3,16}$/;
const CHANNEL_ID_RE = /^cnv_[a-z0-9]+$/i;
const USER_ID_RE = /^usr_[a-z0-9]+$/i;
const VAR_KEY_RE = /^[a-z][a-z0-9_]{0,31}$/;
const VAR_REF_RE = /\{\{\s*([a-z][a-z0-9_]*\.[a-z0-9_]+)\s*\}\}/gi;
const ONE_VAR_RE = /^\{\{\s*([a-z][a-z0-9_]*\.[a-z0-9_]+)\s*\}\}$/i;
const EMOJI_RE = /^[^\s<>"'`]{1,64}$/u;

const rid = (p) => `${p}_${crypto.randomBytes(4).toString('hex')}`;
const str = (v, max) => String(v ?? '').replace(/\u0000/g, '').slice(0, max);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// A reference is either a literal id (cnv_x / usr_x), a single variable token ({{trigger.user}}) or ''.
function ref(v, idRe) {
  const s = str(v, 120).trim();
  if (!s) return '';
  if (idRe.test(s) || ONE_VAR_RE.test(s)) return s.replace(/\s+/g, '');
  return '';
}

function normTrigger(t) {
  const o = isObj(t) ? t : {};
  const type = TRIGGERS.includes(o.type) ? o.type : '';
  const out = { type };
  if (type === 'shortcut' || type === 'member_joined' || type === 'reaction') out.channelId = CHANNEL_ID_RE.test(String(o.channelId || '')) ? String(o.channelId) : '';
  if (type === 'reaction') { const e = str(o.emoji, 64).trim(); out.emoji = EMOJI_RE.test(e) ? e : ''; }
  if (type === 'schedule') {
    out.date = DATE_RE.test(String(o.date || '')) ? String(o.date) : '';
    out.time = TIME_RE.test(String(o.time || '')) ? String(o.time) : '09:00';
    out.tz = validTz(o.tz) ? String(o.tz) : 'America/Bogota';
    out.frequency = FREQUENCIES.includes(o.frequency) ? o.frequency : 'once';
  }
  if (type === 'webhook') {
    const seen = new Set();
    out.variables = (Array.isArray(o.variables) ? o.variables : []).slice(0, 20).map((v) => ({
      key: str(isObj(v) ? v.key : '', 32).trim().toLowerCase(),
      type: VAR_TYPES.includes(isObj(v) && v.type) ? v.type : 'text',
    })).filter((v) => VAR_KEY_RE.test(v.key) && !seen.has(v.key) && seen.add(v.key));
  }
  return out;
}

function normField(f) {
  const o = isObj(f) ? f : {};
  const type = FIELD_TYPES.includes(o.type) ? o.type : 'text';
  const out = {
    id: FIELD_ID_RE.test(String(o.id || '')) ? String(o.id) : rid('f'),
    label: str(o.label, 120).trim(),
    type,
    required: !!o.required,
    placeholder: str(o.placeholder, 150),
  };
  if (type === 'select') {
    out.options = [...new Set((Array.isArray(o.options) ? o.options : []).map((x) => str(x, 100).trim()).filter(Boolean))].slice(0, 50);
  }
  return out;
}

function normStep(s, depth = 0) {
  const o = isObj(s) ? s : {};
  const type = STEP_TYPES.includes(o.type) ? o.type : null;
  if (!type || (type === 'condition' && depth > 0)) return null;
  const out = { id: STEP_ID_RE.test(String(o.id || '')) ? String(o.id) : rid('s'), type };
  switch (type) {
    case 'message':
      out.target = ['channel', 'user', 'actor'].includes(o.target) ? o.target : 'channel';
      out.channel = out.target === 'channel' ? ref(o.channel, CHANNEL_ID_RE) : '';
      out.user = out.target === 'user' ? ref(o.user, USER_ID_RE) : '';
      out.text = str(o.text, MAX_TEXT);
      break;
    case 'form': {
      out.title = str(o.title, 80).trim();
      out.description = str(o.description, 500);
      out.submitLabel = str(o.submitLabel, 30).trim();
      const seen = new Set();
      out.fields = (Array.isArray(o.fields) ? o.fields : []).slice(0, MAX_FIELDS).map(normField).filter((f) => !seen.has(f.id) && seen.add(f.id));
      break;
    }
    case 'wait':
      out.amount = Math.min(Math.max(Math.floor(Number(o.amount) || 1), 1), 365);
      out.unit = WAIT_UNITS[o.unit] ? o.unit : 'minutes';
      break;
    case 'reaction': {
      const e = str(o.emoji, 64).trim();
      out.emoji = EMOJI_RE.test(e) ? e : '';
      out.target = o.target === 'trigger' || STEP_ID_RE.test(String(o.target || '')) ? String(o.target) : 'trigger';
      break;
    }
    case 'list_item':
      out.listId = str(o.listId, 80).trim();
      out.values = (Array.isArray(o.values) ? o.values : []).slice(0, 30)
        .map((v) => ({ column: str(isObj(v) ? v.column : '', 80).trim(), value: str(isObj(v) ? v.value : '', 2000) }))
        .filter((v) => v.column);
      break;
    case 'webhook':
      out.url = str(o.url, 2000).trim();
      out.method = METHODS.includes(String(o.method || '').toUpperCase()) ? String(o.method).toUpperCase() : 'POST';
      out.headers = (Array.isArray(o.headers) ? o.headers : []).slice(0, 10)
        .map((h) => ({ key: str(isObj(h) ? h.key : '', 64).trim(), value: str(isObj(h) ? h.value : '', 2000) }))
        .filter((h) => /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/.test(h.key));
      out.fields = (Array.isArray(o.fields) ? o.fields : []).slice(0, 30)
        .map((f) => ({ key: str(isObj(f) ? f.key : '', 64).trim(), value: str(isObj(f) ? f.value : '', 2000) }))
        .filter((f) => f.key);
      break;
    case 'condition':
      out.left = str(o.left, 200).trim();
      out.op = OPS.includes(o.op) ? o.op : 'equals';
      out.right = str(o.right, 500);
      out.then = (Array.isArray(o.then) ? o.then : []).map((x) => normStep(x, depth + 1)).filter(Boolean);
      out.else = (Array.isArray(o.else) ? o.else : []).map((x) => normStep(x, depth + 1)).filter(Boolean);
      break;
    default: break;
  }
  return out;
}

// Flat list of every step (document order), with nesting info.
function flatten(steps, out = [], branch = null) {
  for (const s of steps) {
    out.push({ step: s, branch });
    if (s.type === 'condition') {
      flatten(s.then || [], out, { cond: s.id, arm: 'then' });
      flatten(s.else || [], out, { cond: s.id, arm: 'else' });
    }
  }
  return out;
}

function normSteps(steps) {
  const list = (Array.isArray(steps) ? steps : []).map((s) => normStep(s)).filter(Boolean);
  // unique step ids + global cap
  const seen = new Set();
  let count = 0;
  const fix = (arr) => arr.filter((s) => {
    if (count >= MAX_STEPS) return false;
    count++;
    if (seen.has(s.id)) s.id = rid('s');
    seen.add(s.id);
    if (s.type === 'condition') { s.then = fix(s.then); s.else = fix(s.else); }
    return true;
  });
  return fix(list);
}

const triggerHasActor = (t) => ['shortcut', 'member_joined', 'reaction'].includes(t.type);

// Variables available: [{key, type, label, stepId?}] — trigger variables + outputs of every step before `uptoId`.
function variables(trigger, steps, uptoId = null) {
  const vars = [];
  const add = (key, type, label, stepId = null) => vars.push({ key, type, label, stepId });
  if (triggerHasActor(trigger)) {
    add('trigger.user', 'user', trigger.type === 'reaction' ? 'Persona que reaccionó' : trigger.type === 'member_joined' ? 'Persona que se unió' : 'Persona que usó el flujo de trabajo');
    add('trigger.channel', 'channel', 'Canal donde se usó el flujo de trabajo');
  }
  if (trigger.type === 'reaction') {
    add('trigger.message_text', 'text', 'Texto del mensaje con la reacción');
    add('trigger.message_link', 'text', 'Enlace al mensaje con la reacción');
    add('trigger.message_author', 'user', 'Autor del mensaje con la reacción');
    add('trigger.reaction', 'text', 'Emoji de la reacción');
  }
  if (trigger.type === 'webhook') for (const v of trigger.variables || []) add(`webhook.${v.key}`, v.type, v.key);
  add('trigger.timestamp', 'text', 'Fecha y hora en que empezó el flujo de trabajo');
  const flat = flatten(steps);
  let n = 0;
  for (const { step } of flat) {
    n++;
    if (uptoId && step.id === uptoId) break;
    if (step.type === 'form') {
      for (const f of step.fields || []) add(`${step.id}.${f.id}`, f.type === 'user' ? 'user' : f.type === 'date' ? 'date' : 'text', `${f.label || 'Pregunta'} (paso ${n})`, step.id);
      add(`${step.id}.submitter`, 'user', `Persona que envió el formulario (paso ${n})`, step.id);
    } else if (step.type === 'message') {
      add(`${step.id}.message_link`, 'text', `Enlace al mensaje enviado (paso ${n})`, step.id);
    } else if (step.type === 'webhook') {
      add(`${step.id}.status`, 'text', `Código de respuesta (paso ${n})`, step.id);
      add(`${step.id}.body`, 'text', `Respuesta del servidor (paso ${n})`, step.id);
    } else if (step.type === 'list_item') {
      add(`${step.id}.item_id`, 'text', `Elemento creado (paso ${n})`, step.id);
    }
  }
  return vars;
}

const refsIn = (text) => [...String(text || '').matchAll(VAR_REF_RE)].map((m) => m[1]);

/**
 * Problems that block publishing (Spanish, one per issue). {listsAvailable}
 */
function problems(def, { listsAvailable = false } = {}) {
  const out = [];
  const t = def.trigger;
  if (!def.name || !def.name.trim()) out.push('Ponle un nombre al flujo de trabajo');
  if (!t.type) out.push('Elige cómo se inicia el flujo de trabajo');
  if (['shortcut', 'member_joined', 'reaction'].includes(t.type) && !t.channelId) out.push('Elige el canal del activador');
  if (t.type === 'reaction' && !t.emoji) out.push('Elige el emoji que inicia el flujo de trabajo');
  if (t.type === 'schedule' && !t.date) out.push('Elige la fecha de inicio del flujo programado');
  if (t.type === 'webhook' && !(t.variables || []).length) { /* variables are optional */ }
  const flat = flatten(def.steps);
  if (!flat.length) out.push('Agrega al menos un paso');
  const hasActor = triggerHasActor(t);
  flat.forEach(({ step: s }, i) => {
    const n = `Paso ${i + 1}`;
    const known = new Set(variables(t, def.steps, s.id).map((v) => v.key));
    const checkRefs = (text) => {
      for (const r of refsIn(text)) if (!known.has(r)) { out.push(`${n}: usa una variable que ya no existe ({{${r}}})`); break; }
    };
    if (s.type === 'message') {
      if (!s.text.trim()) out.push(`${n}: escribe el mensaje`);
      if (s.target === 'channel' && !s.channel) out.push(`${n}: elige a qué canal enviar el mensaje`);
      if (s.target === 'user' && !s.user) out.push(`${n}: elige a quién enviar el mensaje`);
      if (s.target === 'actor' && !hasActor) out.push(`${n}: este activador no tiene una persona que lo ejecute; envía el mensaje a un canal o a alguien específico`);
      checkRefs(s.text); checkRefs(s.channel); checkRefs(s.user);
    } else if (s.type === 'form') {
      if (!hasActor) out.push(`${n}: los formularios necesitan un activador con una persona (atajo, nuevo miembro o reacción)`);
      if (!s.title) out.push(`${n}: ponle un título al formulario`);
      if (!s.fields.length) out.push(`${n}: agrega al menos una pregunta al formulario`);
      s.fields.forEach((f, j) => {
        if (!f.label) out.push(`${n}: la pregunta ${j + 1} no tiene título`);
        if (f.type === 'select' && !(f.options || []).length) out.push(`${n}: la pregunta «${f.label || j + 1}» necesita opciones`);
      });
    } else if (s.type === 'reaction') {
      if (!s.emoji) out.push(`${n}: elige el emoji`);
      if (s.target === 'trigger' && t.type !== 'reaction') out.push(`${n}: elige a qué mensaje reaccionar`);
      if (s.target !== 'trigger') {
        const prev = flat.slice(0, i).find((x) => x.step.id === s.target && x.step.type === 'message');
        if (!prev) out.push(`${n}: el mensaje al que reacciona ya no existe`);
      }
    } else if (s.type === 'list_item') {
      if (!listsAvailable) out.push(`${n}: las listas no están disponibles en este espacio de trabajo`);
      if (!s.listId) out.push(`${n}: elige una lista`);
      s.values.forEach((v) => checkRefs(v.value));
    } else if (s.type === 'webhook') {
      let ok = false;
      try { const u = new URL(s.url); ok = u.protocol === 'https:' || u.protocol === 'http:'; } catch { ok = false; }
      if (!ok) out.push(`${n}: escribe una URL válida (https://…)`);
      checkRefs(s.url);
      s.fields.forEach((f) => checkRefs(f.value));
      s.headers.forEach((h) => checkRefs(h.value));
    } else if (s.type === 'condition') {
      if (!ONE_VAR_RE.test(s.left)) out.push(`${n}: elige la variable que quieres evaluar`);
      else checkRefs(s.left);
      if (!['is_empty', 'is_not_empty'].includes(s.op) && !s.right.trim()) out.push(`${n}: escribe el valor a comparar`);
      if (!s.then.length && !s.else.length) out.push(`${n}: agrega al menos un paso dentro de la condición`);
    }
  });
  return [...new Set(out)];
}

/**
 * Compile the step tree into a linear program: ops [{kind:'step', step}] | [{kind:'cond', step, elseTo}] | [{kind:'jump', to}]
 */
function compile(steps) {
  const ops = [];
  for (const s of steps) {
    if (s.type !== 'condition') { ops.push({ kind: 'step', step: s }); continue; }
    const condIdx = ops.length;
    ops.push({ kind: 'cond', step: { ...s, then: undefined, else: undefined }, elseTo: -1 });
    for (const t of s.then) ops.push({ kind: 'step', step: t });
    let jumpIdx = -1;
    if (s.else.length) { jumpIdx = ops.length; ops.push({ kind: 'jump', to: -1 }); }
    ops[condIdx].elseTo = ops.length;
    for (const e of s.else) ops.push({ kind: 'step', step: e });
    if (jumpIdx >= 0) ops[jumpIdx].to = ops.length;
  }
  return ops;
}

// Every literal channel / user id referenced by a definition (for access checks on save).
function referencedIds(def) {
  const channels = new Set(); const users = new Set();
  if (def.trigger.channelId) channels.add(def.trigger.channelId);
  for (const { step } of flatten(def.steps)) {
    if (step.type === 'message') {
      if (CHANNEL_ID_RE.test(step.channel)) channels.add(step.channel);
      if (USER_ID_RE.test(step.user)) users.add(step.user);
    }
  }
  return { channels, users };
}

module.exports = {
  TRIGGERS, STEP_TYPES, FIELD_TYPES, OPS, METHODS, WAIT_UNITS, COLORS, RUN_ACCESS, MAX_STEPS, MAX_FIELDS, VAR_REF_RE, ONE_VAR_RE,
  CHANNEL_ID_RE, USER_ID_RE, normTrigger, normSteps, normStep, flatten, variables, problems, compile, referencedIds, triggerHasActor, refsIn,
};
