// Built-in templates for canvases and lists (Spanish copy). Block ids are generated when the template is applied.
const b = (type, text = '', extra = {}) => ({ type, content: text ? [{ t: text }] : [], ...extra });
const h1 = (t) => b('h1', t);
const h2 = (t) => b('h2', t);
const h3 = (t) => b('h3', t);
const p = (t = '') => b('p', t);
const ul = (t = '') => b('ul', t);
const ol = (t = '') => b('ol', t);
const check = (t = '', checked = false) => b('check', t, { checked });
const quote = (t) => b('quote', t);
const divider = () => b('divider');
const bold = (label, rest = '') => ({ type: 'p', content: [{ t: label, b: 1 }, ...(rest ? [{ t: rest }] : [])] });

const CANVAS_TEMPLATES = {
  meeting: {
    name: 'Notas de reunión',
    description: 'Agenda, notas, decisiones y próximos pasos en un solo lugar.',
    emoji: '📝',
    blocks: () => [
      h1('Notas de reunión'),
      bold('Fecha: ', 'escribe la fecha'),
      bold('Asistentes: ', 'menciona a las personas con @'),
      h2('Agenda'),
      ol('Primer tema'),
      ol('Segundo tema'),
      h2('Notas'),
      p('Lo más importante que se habló…'),
      h2('Decisiones'),
      ul('Decisión tomada'),
      h2('Próximos pasos'),
      check('Tarea — responsable — fecha'),
      check('Tarea — responsable — fecha'),
    ],
  },
  brief: {
    name: 'Brief de proyecto',
    description: 'Objetivos, alcance, equipo y cronograma para arrancar con claridad.',
    emoji: '🎯',
    blocks: () => [
      h1('Brief de proyecto'),
      quote('Resume en una o dos frases qué vamos a lograr y por qué importa.'),
      h2('Objetivos'),
      ul('Objetivo principal'),
      ul('Objetivo secundario'),
      h2('Alcance'),
      h3('Incluye'),
      ul(''),
      h3('No incluye'),
      ul(''),
      h2('Equipo y responsables'),
      ul('Líder del proyecto: '),
      ul('Equipo: '),
      h2('Cronograma'),
      ol('Kickoff — fecha'),
      ol('Primera entrega — fecha'),
      ol('Lanzamiento — fecha'),
      h2('Métricas de éxito'),
      ul(''),
      h2('Riesgos y dependencias'),
      ul(''),
    ],
  },
  weekly: {
    name: 'Actualización semanal',
    description: 'Logros, avances, bloqueos y prioridades de la semana.',
    emoji: '📅',
    blocks: () => [
      h1('Actualización semanal'),
      bold('Semana del: ', ''),
      h2('✅ Logros'),
      ul(''),
      h2('🚧 En curso'),
      ul(''),
      h2('⚠️ Bloqueos'),
      ul(''),
      h2('🎯 Prioridades de la próxima semana'),
      check(''),
      h2('📊 Métricas'),
      p(''),
    ],
  },
  onboarding: {
    name: 'Onboarding de cliente',
    description: 'Contactos, accesos y plan de las primeras semanas con tu cliente.',
    emoji: '🤝',
    blocks: () => [
      h1('Onboarding de cliente'),
      quote('¡Bienvenidos! Aquí encontrarán todo lo necesario para empezar a trabajar juntos.'),
      h2('Contactos clave'),
      ul('Por nuestro equipo: '),
      ul('Por el cliente: '),
      h2('Accesos y herramientas'),
      check('Accesos compartidos'),
      check('Canal de comunicación configurado'),
      h2('Plan de las primeras semanas'),
      h3('Semana 1'),
      check('Reunión de arranque'),
      check('Recolección de información'),
      h3('Semana 2'),
      check('Primera entrega'),
      divider(),
      h2('Enlaces útiles'),
      ul(''),
      h2('Preguntas frecuentes'),
      p(''),
    ],
  },
};

// ---------- Lists ----------
const COLORS = ['gray', 'blue', 'green', 'yellow', 'orange', 'red', 'purple', 'pink'];
const choice = (id, label, color, done = false) => ({ id, label, color, ...(done ? { done: true } : {}) });

const LIST_TEMPLATES = {
  blank: {
    name: 'Lista en blanco',
    description: 'Empieza desde cero y agrega las columnas que necesites.',
    emoji: '📋',
    columns: [
      { key: 'name', name: 'Nombre', type: 'text', primary: true, width: 280 },
      { key: 'owner', name: 'Responsable', type: 'person' },
      { key: 'done', name: 'Completado', type: 'checkbox', width: 120 },
    ],
    items: [],
  },
  project: {
    name: 'Seguimiento de proyecto',
    description: 'Tareas con responsable, estado, prioridad y fecha límite.',
    emoji: '🗂️',
    columns: [
      { key: 'task', name: 'Tarea', type: 'text', primary: true, width: 280 },
      { key: 'owner', name: 'Responsable', type: 'person' },
      { key: 'status', name: 'Estado', type: 'select', options: { choices: [choice('todo', 'Sin empezar', 'gray'), choice('doing', 'En curso', 'blue'), choice('review', 'En revisión', 'yellow'), choice('blocked', 'Bloqueado', 'red'), choice('done', 'Hecho', 'green', true)] } },
      { key: 'priority', name: 'Prioridad', type: 'select', options: { choices: [choice('high', 'Alta', 'red'), choice('mid', 'Media', 'orange'), choice('low', 'Baja', 'gray')] } },
      { key: 'due', name: 'Fecha límite', type: 'date', options: { remind: true } },
      { key: 'notes', name: 'Notas', type: 'text', width: 240 },
    ],
    items: [
      { task: 'Definir el alcance del proyecto', status: 'doing', priority: 'high' },
      { task: 'Preparar el cronograma', status: 'todo', priority: 'mid' },
      { task: 'Reunión de arranque con el equipo', status: 'done', priority: 'mid' },
    ],
  },
  sales: {
    name: 'Pipeline de ventas',
    description: 'Oportunidades por etapa, valor y fecha estimada de cierre.',
    emoji: '💼',
    columns: [
      { key: 'deal', name: 'Oportunidad', type: 'text', primary: true, width: 260 },
      { key: 'company', name: 'Empresa', type: 'text' },
      { key: 'owner', name: 'Responsable', type: 'person' },
      { key: 'stage', name: 'Etapa', type: 'select', options: { choices: [choice('lead', 'Prospecto', 'gray'), choice('qualified', 'Calificado', 'blue'), choice('proposal', 'Propuesta', 'purple'), choice('negotiation', 'Negociación', 'orange'), choice('won', 'Ganado', 'green', true), choice('lost', 'Perdido', 'red', true)] } },
      { key: 'value', name: 'Valor', type: 'number', options: { format: 'currency' } },
      { key: 'close', name: 'Cierre estimado', type: 'date', options: { remind: true } },
      { key: 'site', name: 'Sitio web', type: 'link' },
    ],
    items: [
      { deal: 'Implementación anual', company: 'Empresa ejemplo', stage: 'proposal', value: 12000 },
      { deal: 'Plan piloto', company: 'Cliente potencial', stage: 'lead', value: 3000 },
    ],
  },
  requests: {
    name: 'Solicitudes de clientes',
    description: 'Recibe, asigna y resuelve lo que piden tus clientes.',
    emoji: '📨',
    columns: [
      { key: 'request', name: 'Solicitud', type: 'text', primary: true, width: 280 },
      { key: 'client', name: 'Cliente', type: 'text' },
      { key: 'kind', name: 'Tipo', type: 'select', options: { choices: [choice('support', 'Soporte', 'blue'), choice('feature', 'Nueva función', 'purple'), choice('bug', 'Error', 'red'), choice('billing', 'Facturación', 'yellow')] } },
      { key: 'status', name: 'Estado', type: 'select', options: { choices: [choice('new', 'Nueva', 'gray'), choice('progress', 'En progreso', 'blue'), choice('waiting', 'Esperando al cliente', 'orange'), choice('resolved', 'Resuelta', 'green', true)] } },
      { key: 'assignee', name: 'Asignada a', type: 'person' },
      { key: 'due', name: 'Fecha límite', type: 'date', options: { remind: true } },
      { key: 'link', name: 'Enlace', type: 'link' },
    ],
    items: [],
  },
};

const summary = (tpls) => Object.entries(tpls).map(([key, t]) => ({ key, name: t.name, description: t.description, emoji: t.emoji }));

module.exports = { CANVAS_TEMPLATES, LIST_TEMPLATES, COLORS, canvasTemplates: () => summary(CANVAS_TEMPLATES), listTemplates: () => summary(LIST_TEMPLATES) };
