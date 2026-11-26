// Rail "Más" menu: long descriptions go under the label (wrapping) instead of squeezing the label on one line;
// short hints (shortcuts, /commands) stay on the right.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

test('menu items render a wrapping description under the label', () => {
  assert.match(read('public/js/core/ui.js'), /class="menu-desc"/);
  const css = read('public/css/base.css');
  assert.match(css, /\.menu-desc\s*\{[^}]*white-space:\s*normal/);
  assert.match(css, /\.menu-hint\s*\{[^}]*flex:\s*none/);
});

test('the Más menu sends long descriptions as description and short ones as hint', () => {
  const src = read('public/js/app.js');
  assert.match(src, /length > 18 \? \{ description: i\.description \} : \{ hint: i\.description \}/);
});
