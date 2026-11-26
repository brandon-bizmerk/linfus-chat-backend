// Dev/demo server for the AI feature UI checks: boots Bizmerk with a scripted (mock) Anthropic client, a seeded
// workspace (owner, member, guest, channels, a thread) and a fake key, so the whole AI UI can be exercised
// without network or a real key.   node test/ai/dev-server.js <port> <dataDir>
process.env.ANTHROPIC_API_KEY = '';
const path = require('path');
const { Client, setupWorkspace, invitePerson, connect } = require('../core/helpers');
const { createMock } = require('./mock-anthropic');

const port = Number(process.argv[2] || 3223);
const dataDir = path.resolve(process.argv[3] || path.join(__dirname, '..', '..', 'tmp', 'feat-ai', 'data'));

function scripted() {
  const mock = createMock();
  mock.setFallback((params) => {
    const sys = params.system[0].text;
    const last = params.messages[params.messages.length - 1];
    const text = typeof last.content === 'string' ? last.content : '';
    if (sys.startsWith('Eres Claude')) {
      const hasResults = Array.isArray(last.content);
      if (!hasResults) return { tools: [{ name: 'search_workspace', input: { query: 'propuesta acme entrega' } }] };
      const res = String(last.content[0].content);
      const n = (re) => { const m = new RegExp(`\\[(\\d+)\\][^\\n]*${re}`, 'i').exec(res); return m ? m[1] : null; };
      const a = n('viernes') || n('propuesta') || '1';
      const b = n('diseño') || a;
      return { delayMs: 45, text: `La propuesta para ACME quedó aprobada y la **entrega es el viernes** [${a}].\n\n• Mario se encarga del diseño [${b}]\n• Falta confirmar el presupuesto final con Carla\n\n¿Quieres que te resuma el hilo completo?` };
    }
    if (sys.startsWith('Eres Buscador')) return { delayMs: 10, text: 'La entrega de la propuesta para ACME es el *viernes* [1].' };
    if (sys.startsWith('Eres el asistente de resúmenes')) {
      return { delayMs: 40, text: 'El equipo acordó el plan de lanzamiento de ACME y el calendario de entrega.\n• La propuesta quedó aprobada y se entrega el viernes [1]\n• Mario se encarga del diseño [2]\n• Carla confirmará el presupuesto final con su equipo [3]\n*Pendientes:* Carla — confirmar presupuesto; Mario — primera versión del diseño.' };
    }
    if (sys.includes('traductor')) {
      if (/Idioma de destino: inglés/.test(text)) return { text: 'The ACME proposal was approved: delivery is on Friday. Mario, can you handle the design?' };
      return { text: 'La propuesta fue aprobada: la entrega es el viernes.' };
    }
    if (sys.includes('redacción')) {
      if (/inglés/.test(text)) return { text: 'Hi team, could you please send me the report before Friday? Thanks!' };
      return { text: 'Hola equipo, ¿podrían enviarme el informe antes del viernes? ¡Gracias!' };
    }
    return { text: 'listo' };
  });
  return mock;
}

(async () => {
  const { start } = require('../../src/app');
  const llm = require('../../src/features/ai/llm');
  const mock = scripted();
  llm.setClientFactory(() => mock.client);
  const srv = await start({ port, dataDir, publicUrl: '', quiet: false });
  const base = `http://127.0.0.1:${port}`;
  const st = await (await fetch(`${base}/api/state`)).json();
  if (st.needsSetup) {
    const owner = await setupWorkspace(base, { email: 'ana@bizmerk.co', password: 'clave-segura-1', name: 'Ana Gómez' });
    const so = await connect(base, owner.cookie);
    const general = so.bootstrap.channels.find((c) => c.name === 'general').id;
    const acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true, topic: 'Proyecto de lanzamiento ACME' })).id;
    await invitePerson(owner, { name: 'Mario Ruiz', email: 'mario@bizmerk.co', password: 'clave-segura-2', channelIds: [acme] });
    await invitePerson(owner, { role: 'guest', channelIds: [acme], company: 'ACME', name: 'Carla Méndez', email: 'carla@acme.com', password: 'clave-segura-3' });
    const mario = new Client(base); await mario.post('/api/login', { email: 'mario@bizmerk.co', password: 'clave-segura-2' });
    const sm = await connect(base, mario.cookie);
    const carla = new Client(base); await carla.post('/api/login', { email: 'carla@acme.com', password: 'clave-segura-3' });
    const sc = await connect(base, carla.cookie);
    await so.ok('message:send', { channelId: general, text: 'Buenos días equipo :wave: esta semana cerramos la propuesta de ACME.' });
    const root = (await so.ok('message:send', { channelId: acme, text: 'La propuesta para ACME quedó aprobada: la entrega es el viernes.' })).message;
    await sm.ok('message:send', { channelId: acme, parentId: root.id, text: 'Perfecto, yo me encargo del diseño.' });
    await sc.ok('message:send', { channelId: acme, parentId: root.id, text: 'Gracias, confirmo el presupuesto final con mi equipo.' });
    await sc.ok('message:send', { channelId: acme, text: 'Hi! Could you share the delivery checklist for Friday?' });
    await so.ok('ai:admin:update', { apiKey: 'sk-ant-api03-demo-000000000000000000000000DEMO' });
    [so, sm, sc].forEach((s) => s.close());
    console.log('seeded');
  }
  console.log(`AI dev server on ${base} (mock Anthropic client)`);
  process.on('SIGTERM', () => srv.close().then(() => process.exit(0)));
})().catch((e) => { console.error(e); process.exit(1); });
