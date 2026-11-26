// Manual browser E2E for huddles, part 2 (needs local Chrome; not part of `npm test`): node test/huddles/browser-e2e-2.js
// DM ringing (Unirse/Rechazar), mobile huddle bar + window, device settings modal, admin TURN page,
// guest privacy (a guest never sees a huddle of a channel they are not in), screen share.
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright-core');
const { CHROME } = require('../../scripts/ui');

const ROOT = path.join(__dirname, '..', '..');
const OUT = process.env.HUDDLE_E2E_OUT || path.join(ROOT, 'tmp', 'huddles-e2e'); // screenshots + temp data
fs.mkdirSync(OUT, { recursive: true });
const DATA = path.join(OUT, 'data2');
const PORT = Number(process.env.PORT) || 3217;
const BASE = `http://localhost:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });
  const { start } = require(path.join(ROOT, 'src/app'));
  const srv = await start({ port: PORT, dataDir: DATA, quiet: true, publicUrl: '' });
  const log = (...a) => console.log('[e2e2]', ...a);
  let browser;
  try {
    const post = async (url, body, cookie) => {
      const r = await fetch(BASE + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
      const sc = (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).find((c) => c.startsWith('nexo_session='));
      return { status: r.status, body: await r.json().catch(() => ({})), cookie: sc };
    };
    const setup = await post('/api/setup', { workspace: 'Bizmerk', name: 'Ana Dueña', email: 'ana@bizmerk.co', password: 'clave-segura-1' });
    const invite = async (role, name, email, channelIds = []) => {
      const inv = await post('/api/invites', { role, channelIds, company: role === 'guest' ? 'Cliente SA' : '', uses: 'single', expiresDays: 7 }, setup.cookie);
      const token = new URL(inv.body.url).searchParams.get('invite');
      const acc = await post(`/api/invites/${token}/accept`, { name, email, password: 'clave-segura-2' });
      if (acc.status !== 200) throw new Error('accept ' + JSON.stringify(acc.body));
    };
    await invite('member', 'Luis Pérez', 'luis@bizmerk.co');
    const general = (await srv.ctx.db.get("SELECT id FROM channels WHERE name = 'general'")).id;
    const random = (await srv.ctx.db.get("SELECT id FROM channels WHERE name = 'random'")).id;
    await invite('guest', 'Carla Cliente', 'carla@cliente.co', [random]);

    browser = await chromium.launch({
      executablePath: CHROME, headless: true,
      args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--auto-select-desktop-capture-source=Entire screen', '--enable-usermedia-screen-capturing', '--allow-http-screen-capture'],
    });
    const mk = async (email, password, opts = {}, url = `/c/${general}`) => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['microphone', 'camera'], ...opts });
      const r = await context.request.post(`${BASE}/api/login`, { data: { email, password }, headers: { Origin: BASE } });
      if (!r.ok()) throw new Error('login ' + r.status());
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('canvases') && !m.text().includes('404')) errors.push(m.text()); });
      await page.goto(BASE + url, { waitUntil: 'load' }); await page.waitForSelector('#sidebar, .conv-head', { timeout: 20000 }).catch(() => {});
      await page.waitForTimeout(1200);
      return { context, page, errors };
    };
    const A = await mk('ana@bizmerk.co', 'clave-segura-1');
    const G = await mk('carla@cliente.co', 'clave-segura-2', {}, `/c/${random}`);
    const M = await mk('luis@bizmerk.co', 'clave-segura-2', { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });

    // A opens a DM with Luis and starts a huddle -> Luis's phone rings
    const dmId = await A.page.evaluate(async () => window.bizmerk.run('channels.openDM', { userIds: [[...window.bizmerk.state.users.values()].find((u) => u.name === 'Luis Pérez').id] }));
    log('dm', dmId);
    await A.page.evaluate((id) => window.bizmerk.huddles.join(id), dmId);
    await M.page.waitForSelector('.hd-ring', { timeout: 8000 });
    await M.page.waitForTimeout(400);
    await M.page.screenshot({ path: path.join(OUT, '11-mobile-ring.png') });
    // guest must not know anything about the DM huddle nor #general huddles
    await M.page.click('.hd-ring [data-accept]');
    await M.page.waitForSelector('.hd-dock', { timeout: 10000 });
    await M.page.waitForTimeout(1500);
    await M.page.screenshot({ path: path.join(OUT, '12-mobile-in-huddle.png') });
    await M.page.click('.hd-dock [data-hd="expand"]');
    await M.page.waitForSelector('.hd-win', { timeout: 5000 });
    await M.page.click('.hd-win-ctl [data-hd="video"]');
    await M.page.waitForTimeout(2000);
    await M.page.screenshot({ path: path.join(OUT, '13-mobile-window.png') });
    log('mobile toasts:', JSON.stringify(await M.page.evaluate(() => [...document.querySelectorAll('.toast')].map((e) => e.innerText))), 'cam:', await M.page.evaluate(() => !!window.bizmerk.huddles.call?.rtc.local.cam), 'btn:', JSON.stringify(await M.page.evaluate(() => { const b = document.querySelector('.hd-win-ctl .hd-ctl'); const cs = getComputedStyle(b); return [cs.borderRadius, cs.width, b.className]; })));
    log('mobile self video:', JSON.stringify(await M.page.evaluate(() => [...document.querySelectorAll('.hd-tile video')].map((v) => ({ w: v.videoWidth, paused: v.paused, rs: v.readyState, tracks: v.srcObject && v.srcObject.getTracks().map((t) => t.readyState + ':' + t.enabled + ':' + t.muted) })))));
    await M.page.click('.hd-win-head [data-hd="collapse"]');
    await M.page.evaluate(() => document.querySelectorAll('.toast, .notif-banner, [class*="inapp"]').forEach((e) => e.remove()));
    await M.page.waitForTimeout(500);
    await M.page.screenshot({ path: path.join(OUT, '13b-mobile-bar.png') });

    // A: screen share (focus layout)
    await A.page.click('.hd-dock [data-hd="expand"]');
    await A.page.waitForSelector('.hd-win');
    const shared = await A.page.evaluate(async () => { try { await window.bizmerk.huddles.call.rtc.setScreen(true); return true; } catch (e) { return String(e); } });
    log('screen share started:', shared);
    if (shared === true) {
      await A.page.evaluate(() => window.bizmerk.socket.raw.emit('huddle:state', { screen: true }, () => {}));
      await A.page.waitForTimeout(1500);
      await A.page.evaluate(() => { const c = window.bizmerk.huddles.call; c.focus = null; });
      await A.page.click('.hd-win-ctl [data-hd="mute"]');
      await A.page.waitForTimeout(800);
      await A.page.screenshot({ path: path.join(OUT, '14-a-screen-focus.png') });
    }
    await A.page.click('.hd-win-head [data-hd="collapse"]');

    // Device settings modal
    await A.page.click('.hd-dock [data-hd="more"]');
    await A.page.waitForTimeout(300);
    await A.page.screenshot({ path: path.join(OUT, '15-a-more-menu.png') });
    await A.page.keyboard.press('Escape');
    await A.page.evaluate(() => document.querySelector('.hd-dock [data-hd="more"]').click());
    await A.page.waitForTimeout(300);
    const settingsItem = A.page.locator('.menu-pop >> text=Audio y video');
    if (await settingsItem.count()) { await settingsItem.first().click(); } else { log('settings item not found'); }
    await A.page.waitForTimeout(800);
    await A.page.screenshot({ path: path.join(OUT, '16-a-settings.png') });
    await A.page.keyboard.press('Escape');

    // Guest privacy: guest sees no huddle anywhere
    const gv = await G.page.evaluate(() => ({ huddles: [...window.bizmerk.huddles.huddles.keys()], dock: !!document.querySelector('.hd-dock'), rings: !!document.querySelector('.hd-ring') }));
    log('guest view:', JSON.stringify(gv));
    await G.page.screenshot({ path: path.join(OUT, '17-guest.png') });

    // Admin TURN page
    await A.page.evaluate(() => window.bizmerk.router.go('/admin/huddles'));
    await A.page.waitForTimeout(1200);
    await A.page.screenshot({ path: path.join(OUT, '18-admin-turn.png') });

    log('errors A:', JSON.stringify(A.errors.slice(0, 10)));
    log('errors M:', JSON.stringify(M.errors.slice(0, 10)));
    log('errors G:', JSON.stringify(G.errors.slice(0, 10)));
  } finally {
    if (browser) await browser.close();
    await srv.close();
  }
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
