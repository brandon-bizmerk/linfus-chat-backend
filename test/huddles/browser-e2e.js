// Manual browser E2E for huddles (needs local Chrome; not part of `npm test`): node test/huddles/browser-e2e.js
// boots the server on :3217 with a temp DATA_DIR, two browser users with fake cam/mic,
// starts a huddle, joins, verifies WebRTC connects (audio + video), takes screenshots (desktop + mobile).
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright-core');
const { CHROME } = require('../../scripts/ui');

const ROOT = path.join(__dirname, '..', '..');
const OUT = process.env.HUDDLE_E2E_OUT || path.join(ROOT, 'tmp', 'huddles-e2e'); // screenshots + temp data
fs.mkdirSync(OUT, { recursive: true });
const DATA = path.join(OUT, 'data');
const PORT = Number(process.env.PORT) || 3217;
const BASE = `http://localhost:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });
  const { start } = require(path.join(ROOT, 'src/app'));
  const srv = await start({ port: PORT, dataDir: DATA, quiet: true, publicUrl: '' });
  const log = (...a) => console.log('[e2e]', ...a);
  let browser;
  try {
    const post = async (url, body, cookie) => {
      const r = await fetch(BASE + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
      const sc = (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).find((c) => c.startsWith('nexo_session='));
      return { status: r.status, body: await r.json().catch(() => ({})), cookie: sc };
    };
    const setup = await post('/api/setup', { workspace: 'Bizmerk', name: 'Ana Dueña', email: 'ana@bizmerk.co', password: 'clave-segura-1' });
    if (setup.status !== 200) throw new Error('setup ' + JSON.stringify(setup.body));
    const inv = await post('/api/invites', { role: 'member', channelIds: [], uses: 'single', expiresDays: 7 }, setup.cookie);
    const token = new URL(inv.body.url).searchParams.get('invite');
    const acc = await post(`/api/invites/${token}/accept`, { name: 'Luis Pérez', email: 'luis@bizmerk.co', password: 'clave-segura-2' });
    if (acc.status !== 200) throw new Error('accept ' + JSON.stringify(acc.body));
    const general = (await srv.ctx.db.get("SELECT id FROM channels WHERE name = 'general'")).id;
    log('general', general);

    browser = await chromium.launch({
      executablePath: CHROME, headless: true,
      args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
    });
    const mk = async (email, password, opts = {}) => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['microphone', 'camera'], ...opts });
      const r = await context.request.post(`${BASE}/api/login`, { data: { email, password }, headers: { Origin: BASE } });
      if (!r.ok()) throw new Error('login ' + r.status());
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      page.on('console', (m) => { if (m.type() === 'error' || m.text().includes('[huddle]')) errors.push(m.text()); });
      await page.goto(`${BASE}/c/${general}`, { waitUntil: 'load' }); await page.waitForSelector('#sidebar, .conv-head', { timeout: 20000 }).catch(() => {});
      await page.waitForTimeout(1200);
      return { context, page, errors };
    };
    const A = await mk('ana@bizmerk.co', 'clave-segura-1');
    const B = await mk('luis@bizmerk.co', 'clave-segura-2');
    await A.page.screenshot({ path: path.join(OUT, '01-header-idle.png') });

    // A starts the huddle from the header toggle
    await A.page.click('.conv-act[data-ha="huddles.toggle"]');
    await A.page.waitForSelector('.hd-dock .hd-dock-ctl', { timeout: 10000 });
    await A.page.waitForTimeout(800);
    await A.page.screenshot({ path: path.join(OUT, '02-a-started.png') });
    await B.page.waitForSelector('.hd-head-btn.live', { timeout: 10000 });
    await B.page.waitForTimeout(500);
    await B.page.screenshot({ path: path.join(OUT, '03-b-sees-live.png') });

    // B joins from the message card
    await B.page.click('[data-hd-sb]'); // join from the sidebar headphones
    await B.page.waitForSelector('.hd-dock .hd-dock-ctl', { timeout: 10000 });
    const connected = async (p) => p.evaluate(() => {
      const c = window.bizmerk.huddles.call;
      if (!c) return null;
      return [...c.rtc.peers.values()].map((x) => ({ state: x.pc.connectionState, sig: x.pc.signalingState, ice: x.pc.iceGatheringState, audio: !!x.audio, streams: x.streams.size, pending: c.rtc.pending.size, nonce: x.nonce, my: c.rtc.nonce }));
    });
    let ok = false;
    for (let i = 0; i < 30 && !ok; i++) {
      await sleep(500);
      const a = await connected(A.page); const b = await connected(B.page);
      ok = a && b && a[0]?.state === 'connected' && b[0]?.state === 'connected' && a[0].audio && b[0].audio;
      if (i % 4 === 0) log('peers', JSON.stringify(a), JSON.stringify(b));
    }
    log('audio connected:', ok);

    // A turns on the camera (opens the window) - B should see A's video
    await A.page.click('.hd-dock [data-hd="video"]');
    await A.page.waitForSelector('.hd-win', { timeout: 10000 });
    await B.page.click('.hd-dock [data-hd="expand"]');
    await B.page.waitForSelector('.hd-win', { timeout: 5000 });
    let vid = false;
    for (let i = 0; i < 30 && !vid; i++) {
      await sleep(400);
      vid = await B.page.evaluate(() => { const v = document.querySelector('.hd-tile.has-video video'); return !!(v && v.videoWidth > 0); });
    }
    log('B sees A video:', vid);
    // reaction + chat in the window
    await B.page.evaluate(() => window.bizmerk.run && document.querySelector('[data-hd="react"]').click());
    await B.page.waitForSelector('.hd-react-btn', { timeout: 3000 });
    await B.page.click('.hd-react-btn[data-e="🎉"]');
    await A.page.waitForSelector('.hd-float', { timeout: 3000 }).then(() => log('A got reaction')).catch(() => log('A missed reaction'));
    await A.page.waitForTimeout(300);
    await A.page.screenshot({ path: path.join(OUT, '04-a-window-video.png') });
    await B.page.click('.hd-win-ctl [data-hd="chat"]');
    await B.page.waitForSelector('.hd-chat-composer textarea', { timeout: 5000 });
    await B.page.fill('.hd-chat-composer textarea', 'Hola desde el huddle');
    await B.page.keyboard.press('Enter');
    await B.page.waitForTimeout(1200);
    await B.page.screenshot({ path: path.join(OUT, '05-b-window-chat.png') });
    // B mutes -> A sees muted icon
    await B.page.click('.hd-win-ctl [data-hd="mute"]');
    await B.page.click('.hd-win-head [data-hd="collapse"]');
    await A.page.click('.hd-win-head [data-hd="collapse"]');
    await A.page.waitForTimeout(800);
    await A.page.screenshot({ path: path.join(OUT, '06-a-dock-2people.png') });
    const mutedSeen = await A.page.evaluate(() => !!document.querySelector('.hd-dock .hd-mini-muted'));
    log('A sees B muted:', mutedSeen);

    // mobile view of a third browser (B on phone size)
    const M = await mk('luis@bizmerk.co', 'clave-segura-2', { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await M.page.waitForTimeout(800);
    await M.page.screenshot({ path: path.join(OUT, '07-mobile-channel-live.png') });
    await M.context.close();

    // B leaves, then A leaves -> card becomes "Huddle finalizado"
    await B.page.click('.hd-dock [data-hd="leave"]');
    await A.page.waitForTimeout(1000);
    await A.page.click('.hd-dock [data-hd="leave"]');
    await A.page.waitForTimeout(1500);
    await A.page.screenshot({ path: path.join(OUT, '08-a-ended-card.png') });
    const card = await A.page.evaluate(() => document.querySelector('.hd-card')?.innerText || '');
    log('card:', JSON.stringify(card));
    log('errors A:', JSON.stringify(A.errors.slice(0, 10)));
    log('errors B:', JSON.stringify(B.errors.slice(0, 10)));
  } finally {
    if (browser) await browser.close();
    await srv.close();
  }
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
