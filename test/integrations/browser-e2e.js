// Manual browser E2E for integrations privacy UI (needs Chrome/Chromium; not part of `npm test`):
//   node test/integrations/browser-e2e.js
// Boots the server on :3311 with a temp DATA_DIR. Checks (codex #8) a client sees the APP badge on an app message
// even though the bot is outside its channels, and (codex #15) Channel details shows the "Integraciones" tab to
// members but not to clients. Screenshots (desktop + mobile) go to tmp/integrations-e2e/.
const path = require('path');
const fs = require('fs');
const { withPage } = require('../../scripts/ui');

const ROOT = path.join(__dirname, '..', '..');
const OUT = process.env.E2E_OUT || path.join(ROOT, 'tmp', 'integrations-e2e');
const DATA = path.join(OUT, 'data');
const PORT = Number(process.env.PORT) || 3311;
const BASE = `http://localhost:${PORT}`;
const assert = (c, msg) => { if (!c) throw new Error(`FALLA: ${msg}`); console.log(`  ok  ${msg}`); };

async function post(url, body, cookie) {
  const r = await fetch(BASE + url, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  const sc = (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).find((c) => c.startsWith('nexo_session='));
  return { status: r.status, body: await r.json().catch(() => ({})), cookie: sc };
}
async function invite(owner, role, channelIds, name, email) {
  const inv = await post('/api/invites', { role, channelIds, company: role === 'guest' ? 'ACME' : '', uses: 'single', expiresDays: 7 }, owner);
  const token = new URL(inv.body.url).searchParams.get('invite');
  const a = await post(`/api/invites/${token}/accept`, { name, email, password: 'clave-segura-2' });
  if (a.status !== 200) throw new Error(`accept ${JSON.stringify(a.body)}`);
}

async function main() {
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });
  const { start } = require(path.join(ROOT, 'src/app'));
  const srv = await start({ port: PORT, dataDir: DATA, quiet: true, publicUrl: '' });
  try {
    const setup = await post('/api/setup', { workspace: 'Bizmerk', name: 'Ana Dueña', email: 'ana@bizmerk.co', password: 'clave-segura-1' });
    const owner = setup.cookie;
    const { db, conversations, access } = srv.ctx;
    const ana = await access.getUserByEmail('ana@bizmerk.co');
    const acme = await conversations.createChannel({ name: 'cliente-acme', type: 'private', createdBy: ana.id, memberIds: [ana.id] });
    const acmeId = (acme.channel || acme).id;
    await invite(owner, 'member', [acmeId], 'Mario Miembro', 'mario@bizmerk.co');
    await invite(owner, 'guest', [acmeId], 'Carla Cliente', 'carla@acme.com');
    const app = await post('/api/integrations/apps', { name: 'Robot Facturas' }, owner);
    const hook = await post('/api/integrations/webhooks', { channelId: acmeId, name: 'Facturación', appId: app.body.app.id }, owner);
    const sent = await fetch(BASE + new URL(hook.body.url).pathname, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Su factura de octubre está lista', username: 'Equipo Bizmerk' }) });
    if (sent.status !== 200) throw new Error(`webhook ${sent.status} ${await sent.text()} ${JSON.stringify(hook.body)}`);
    if (!(await db.get("SELECT 1 AS x FROM messages WHERE text LIKE 'Su factura%'"))) throw new Error('webhook message not stored');

    for (const mobile of [false, true]) {
      const tag = mobile ? 'mobile' : 'desktop';
      console.log(`[${tag}] cliente`);
      await withPage({ url: `${BASE}/c/${acmeId}`, mobile, login: 'carla@acme.com:clave-segura-2', wait: 1500 }, async (page, { errors }) => {
        const head = await page.evaluate(() => [...document.querySelectorAll('.msg')].map((r) => ({
          text: r.textContent, app: !!r.querySelector('.tag-app'), author: r.querySelector('.msg-author')?.textContent || '',
        })).find((r) => r.text.includes('factura de octubre')));
        assert(head, 'el cliente ve el mensaje de la app');
        assert(head.app, 'el mensaje de la app lleva la etiqueta APP para el cliente');
        assert(head.author === 'Equipo Bizmerk', `autor = "${head.author}"`);
        await page.screenshot({ path: path.join(OUT, `cliente-app-${tag}.png`) });
        const tabs = await page.evaluate(async (id) => {
          window.bizmerk.registry.commands.get('channels.details').run({ channelId: id });
          await new Promise((r) => setTimeout(r, 400));
          return [...document.querySelectorAll('.details-modal [data-tab]')].map((b) => b.dataset.tab);
        }, acmeId);
        assert(!tabs.includes('integrations'), `el cliente no ve la pestaña Integraciones (${tabs.join(', ')})`);
        assert(!errors.length, `sin errores de consola (${errors.join(' | ')})`);
      });
      console.log(`[${tag}] miembro`);
      await withPage({ url: `${BASE}/c/${acmeId}`, mobile, login: 'mario@bizmerk.co:clave-segura-2', wait: 1500 }, async (page, { errors }) => {
        const res = await page.evaluate(async (id) => {
          window.bizmerk.registry.commands.get('channels.details').run({ channelId: id, tab: 'integrations' });
          await new Promise((r) => setTimeout(r, 1200));
          const tabs = [...document.querySelectorAll('.details-modal [data-tab]')].map((b) => b.dataset.tab);
          return { tabs, active: document.querySelector('.details-modal .tab.active')?.dataset.tab, body: document.querySelector('.details-modal .tab-body')?.textContent || '' };
        }, acmeId);
        assert(res.tabs.includes('integrations'), `el miembro ve la pestaña Integraciones (${res.tabs.join(', ')})`);
        assert(res.active === 'integrations', 'el menú ⋮ abre detalles en la pestaña Integraciones');
        assert(/Robot Facturas|Facturación/.test(res.body), 'la pestaña muestra apps/webhooks del canal');
        await page.screenshot({ path: path.join(OUT, `miembro-integraciones-${tag}.png`) });
        assert(!errors.length, `sin errores de consola (${errors.join(' | ')})`);
      });
    }
    console.log('E2E integraciones: OK');
  } finally {
    await srv.close();
  }
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });
