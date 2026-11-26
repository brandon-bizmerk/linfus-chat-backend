// Manual browser check (not part of `npm test`): node test/admin/browser-2fa.js
// Owner turns on two-step verification from Preferencias › Cuenta, signs out, signs in with password + code,
// and checks Administración › Seguridad. Fails on any console error (CSP included). Screenshots in tmp/2fa/.
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');
const { CHROME } = require('../../scripts/ui');
const totp = require('../../src/core/totp');

const ROOT = path.join(__dirname, '..', '..');
const OUT = path.join(ROOT, 'tmp', '2fa');
const PORT = Number(process.env.PORT) || 3313;
const BASE = `http://localhost:${PORT}`;
const ignorable = (e) => /fonts\.(googleapis|gstatic)\.com|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION|ERR_TUNNEL|status of 401/i.test(e);

async function main() {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(path.join(OUT, 'data'), { recursive: true });
  const { start } = require(path.join(ROOT, 'src/app'));
  const srv = await start({ port: PORT, dataDir: path.join(OUT, 'data'), quiet: true, publicUrl: '' });
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const errors = [];
  try {
    await fetch(`${BASE}/api/setup`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE }, body: JSON.stringify({ workspace: 'Bizmerk', name: 'Ana Dueña', email: 'ana@bizmerk.co', password: 'clave-segura-1' }) });
    for (const mobile of [false, true]) {
      const ctx = await browser.newContext(mobile ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : { viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(String(e)));
      page.on('console', (m) => { if (m.type() === 'error' && !ignorable(m.text())) errors.push(m.text()); });
      const tag = mobile ? 'mobile' : 'desktop';
      const signIn = async (code) => {
        await page.goto(BASE + '/', { waitUntil: 'networkidle' });
        await page.fill('input[name=email]', 'ana@bizmerk.co');
        await page.fill('input[name=password]', 'clave-segura-1');
        await page.click('button[type=submit]');
        if (code) {
          await page.waitForSelector('input[name=code]');
          await page.screenshot({ path: path.join(OUT, `${tag}-login-code.png`) });
          await page.fill('input[name=code]', code());
          await page.click('button[type=submit]');
        }
        await page.waitForSelector('#app:not(.hidden)', { timeout: 10000 });
      };
      let secret = (await srv.ctx.db.get("SELECT 1 AS x FROM user_2fa WHERE enabled_at IS NOT NULL")) ? 'on' : null;
      if (!secret) {
        await signIn();
        await page.keyboard.press('Control+,');
        await page.click('[data-sec=account]');
        await page.click('[data-enable]');
        await page.fill('.tf-form input[name=password]', 'clave-segura-1');
        await page.click('.modal [data-act="0"]');
        await page.waitForSelector('[data-secret]:not(:empty)');
        secret = (await page.textContent('[data-secret]')).replace(/\s/g, '');
        await page.screenshot({ path: path.join(OUT, `${tag}-setup.png`) });
        await page.fill('.tf-form input[name=code]', totp.generate(secret));
        await page.click('.modal [data-act="0"]');
        await page.waitForSelector('.tf-code-list li');
        await page.screenshot({ path: path.join(OUT, `${tag}-codes.png`) });
        if ((await page.$$('.tf-code-list li')).length !== 10) throw new Error('expected 10 recovery codes');
        global.secret = secret;
        global.recovery = await page.$$eval('.tf-code-list li', (l) => l.map((x) => x.textContent.trim()));
        await ctx.clearCookies();
      }
      // desktop: next TOTP step; mobile: a recovery code (the next step was already used)
      await signIn(() => (mobile ? global.recovery[0] : totp.hotp(totp.base32Decode(global.secret), totp.stepAt() + 1)));
      await page.goto(BASE + '/admin/security', { waitUntil: 'networkidle' });
      await page.waitForSelector('[data-req]');
      await page.screenshot({ path: path.join(OUT, `${tag}-security.png`) });
      await ctx.close();
      console.log(`ok ${tag}`);
    }
  } finally { await browser.close(); await srv.close(); }
  if (errors.length) { console.error('console errors:\n' + errors.join('\n')); process.exit(1); }
  console.log('2FA browser check OK');
}
main().catch((e) => { console.error(e); process.exit(1); });
