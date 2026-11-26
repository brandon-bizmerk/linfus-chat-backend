// Manual browser smoke test (needs Chrome/Chromium; not part of `npm test`): node test/core/browser-smoke.js
// Boots a fresh instance on :3312 (temp DATA_DIR), fills it with an owner, a member and a client (guest), then walks
// every main view on desktop and mobile as the owner and as the client. Fails on any console error — including
// Content-Security-Policy violations — and saves screenshots to tmp/smoke/.
const path = require('path');
const fs = require('fs');
const { withPage } = require('../../scripts/ui');

const ROOT = path.join(__dirname, '..', '..');
const OUT = process.env.E2E_OUT || path.join(ROOT, 'tmp', 'smoke');
const DATA = path.join(OUT, 'data');
const PORT = Number(process.env.PORT) || 3312;
const BASE = `http://localhost:${PORT}`;
// External fonts may be unreachable in CI/sandboxes; that is not an app error.
const ignorable = (e) => /fonts\.(googleapis|gstatic)\.com|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION|ERR_TUNNEL|net::ERR_FAILED.*fonts/i.test(e);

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

const OWNER_VIEWS = ['/', 'CH', '/threads', '/dms', '/activity', '/later', '/drafts', '/scheduled', '/unreads', '/search?q=hola', '/browse',
  '/people', '/groups', '/files', '/canvases', '/lists', '/workflows', '/polls', '/tasks', '/tasks?tab=overdue', '/apps', '/customize/emoji', '/help', '/admin', '/admin/clickup'];
const GUEST_VIEWS = ['/', 'ACME', '/threads', '/activity', '/search?q=hola', '/files', '/tasks', '/help'];

async function main() {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });
  const { start } = require(path.join(ROOT, 'src/app'));
  const srv = await start({ port: PORT, dataDir: DATA, quiet: true, publicUrl: '' });
  let failures = 0;
  try {
    const owner = (await post('/api/setup', { workspace: 'Bizmerk', name: 'Ana Dueña', email: 'ana@bizmerk.co', password: 'clave-segura-1' })).cookie;
    const { db, conversations, access, messages } = srv.ctx;
    const ana = await access.getUserByEmail('ana@bizmerk.co');
    const general = (await db.get("SELECT id FROM channels WHERE name = 'general'")).id;
    const acme = (await conversations.createChannel({ name: 'cliente-acme', type: 'private', createdBy: ana.id, memberIds: [ana.id] })).id;
    await invite(owner, 'member', [acme], 'Mario Miembro', 'mario@bizmerk.co');
    await invite(owner, 'guest', [acme], 'Carla Cliente', 'carla@acme.com');
    const mario = await access.getUserByEmail('mario@bizmerk.co');
    const say = (ch, u, text, parentId = null) => messages.createMessage({ trusted: true }, { channelId: ch, userId: u.id, text, parentId });
    const root = await say(general, ana, 'hola equipo, *bienvenidos* a Bizmerk :tada: https://example.com');
    await say(general, mario, 'gracias! ```const x = 1;```', root.id);
    await say(general, mario, `<@${ana.id}> revisa <#${acme}> <!here>`);
    await say(acme, ana, 'Hola ACME, propuesta en camino');

    const runs = [['owner', 'ana@bizmerk.co:clave-segura-1', OWNER_VIEWS], ['cliente', 'carla@acme.com:clave-segura-2', GUEST_VIEWS]];
    for (const mobile of [false, true]) {
      for (const [who, login, views] of runs) {
        // one login per person and device (the login rate limit is part of what we ship), then walk every view
        await withPage({ url: BASE + '/', mobile, login, wait: 800 }, async (page, { errors }) => {
          for (const v of views) {
            const url = BASE + (v === 'CH' ? `/c/${general}` : v === 'ACME' ? `/c/${acme}` : v);
            const tag = `${mobile ? 'm' : 'd'}-${who}-${(v.replace(/[^a-z]+/gi, '_') || 'home').slice(0, 30)}`;
            errors.length = 0;
            try {
              await page.goto(url, { waitUntil: 'networkidle' });
              await page.waitForTimeout(1000);
              await page.screenshot({ path: path.join(OUT, `${tag}.png`) });
            } catch (e) { errors.push(e.message); }
            const real = errors.filter((e) => !ignorable(e));
            if (real.length) { failures++; console.log(`FALLA ${tag}: ${real.join(' | ').slice(0, 400)}`); } else console.log(`  ok  ${tag}`);
          }
        });
      }
    }
  } finally {
    await srv.close();
  }
  console.log(failures ? `Smoke: ${failures} vista(s) con errores` : 'Smoke: OK');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
