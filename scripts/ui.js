// Headless UI check helper for agents/devs — uses the locally installed Chrome (no browser download).
// Each call launches its own isolated browser, so many agents can run it in parallel safely.
//
// CLI:  node scripts/ui.js <url> [--mobile] [--shot out.png] [--login email:password] [--eval "js expr"] [--wait ms]
// API:  const { withPage } = require('./scripts/ui'); await withPage({ url, mobile, login }, async (page) => { ... })
const { chromium } = require('playwright-core');
const fs = require('fs');

const CHROME = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/opt/pw-browsers/chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find((p) => p && fs.existsSync(p));

async function withPage({ url, mobile = false, login, wait = 800 } = {}, fn) {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  try {
    const context = await browser.newContext(mobile
      ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' }
      : { viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    if (login) {
      const [email, password] = login.split(':');
      const origin = new URL(url).origin;
      const r = await context.request.post(`${origin}/api/login`, { data: { email, password }, headers: { Origin: origin } });
      if (!r.ok()) throw new Error(`login failed ${r.status()} ${await r.text()}`);
    }
    await page.goto(url, { waitUntil: 'networkidle' });
    await page.waitForTimeout(wait);
    const out = fn ? await fn(page, { context, errors }) : undefined;
    return { out, errors };
  } finally {
    await browser.close();
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const url = args[0];
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  withPage({ url, mobile: args.includes('--mobile'), login: opt('--login'), wait: Number(opt('--wait') || 800) }, async (page) => {
    const res = {};
    if (opt('--eval')) res.eval = await page.evaluate(opt('--eval'));
    if (opt('--shot')) { await page.screenshot({ path: opt('--shot'), fullPage: false }); res.shot = opt('--shot'); }
    res.title = await page.title();
    return res;
  }).then(({ out, errors }) => { console.log(JSON.stringify({ ...out, consoleErrors: errors }, null, 2)); })
    .catch((e) => { console.error(e.message); process.exit(1); });
}

module.exports = { withPage, CHROME };
