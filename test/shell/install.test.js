// "Descargar app" on phones: Android gets the native install prompt (or manual steps), iPhone/iPad gets the Safari
// "Add to Home Screen" steps; never on desktop, never when already installed, and it can be dismissed for 7 days.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const load = () => import('data:text/javascript,' + encodeURIComponent(read('public/js/core/install-detect.js')));

const UA = {
  android: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36',
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  iphoneChrome: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0 Mobile/15E148 Safari/604.1',
  desktop: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
};

test('platform detection decides what the banner offers', async () => {
  const { installMode } = await load();
  assert.equal(installMode({ ua: UA.android, hasPrompt: true }), 'android-prompt');
  assert.equal(installMode({ ua: UA.android, hasPrompt: false }), 'android-steps');
  assert.equal(installMode({ ua: UA.iphone }), 'ios');
  assert.equal(installMode({ ua: UA.iphoneChrome }), 'ios');
  // iPadOS reports a desktop Mac user agent but has touch
  assert.equal(installMode({ ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15', platform: 'MacIntel', touchPoints: 5 }), 'ios');
  assert.equal(installMode({ ua: UA.desktop }), null, 'never on desktop');
  assert.equal(installMode({ ua: UA.android, standalone: true }), null, 'never when already installed');
  assert.equal(installMode({ ua: UA.iphone, standalone: true }), null);
});

test('dismissing hides the banner for 7 days', async () => {
  const { dismissedRecently, DISMISS_MS } = await load();
  const now = 1_800_000_000_000;
  assert.equal(DISMISS_MS, 7 * 24 * 3600 * 1000);
  assert.equal(dismissedRecently(null, now), false);
  assert.equal(dismissedRecently(String(now - 1000), now), true);
  assert.equal(dismissedRecently(String(now - DISMISS_MS - 1), now), false);
  assert.equal(dismissedRecently('basura', now), false);
});

test('the banner is mounted at boot (also on the login screen) and the menu uses the same installer', () => {
  const appJs = read('public/js/app.js');
  assert.match(appJs, /import \{ mountInstallBanner \} from '\.\/core\/install\.js'/);
  const boot = appJs.slice(appJs.indexOf('async function boot()'), appJs.indexOf('function hideBoot()'));
  assert.ok(boot.indexOf('mountInstallBanner(') > -1 && boot.indexOf('mountInstallBanner(') < boot.indexOf('showAuth'), 'mounted before the auth screen');
  const pwa = read('public/js/features/shell/pwa.js');
  assert.match(pwa, /from '\.\.\/\.\.\/core\/install\.js'/);
  assert.doesNotMatch(pwa, /addEventListener\('beforeinstallprompt'/, 'only one beforeinstallprompt listener (core)');
});

test('Spanish and English strings exist', () => {
  for (const lang of ['es', 'en']) {
    const core = JSON.parse(read(`public/locales/${lang}/core.json`));
    for (const k of ['title', 'text', 'install', 'how', 'close', 'iosStep1', 'iosStep2', 'iosStep3', 'androidStep1', 'androidStep2']) {
      assert.ok(core.installApp && core.installApp[k], `${lang}: installApp.${k}`);
    }
  }
});
