// Client registry: Channel details accepts extra tabs (codex #15), ordered, filtered by when(channel).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', '..', 'public', 'js', 'core', 'registry.js');
// state.js needs a browser; the registry only uses state.emit.
const load = () => import('data:text/javascript,' + encodeURIComponent(fs.readFileSync(SRC, 'utf8')
  .replace("import { state } from './state.js';", 'const state = { emit() {} };')));

test('channelDetailsTabs registers, orders and filters tabs', async () => {
  const { registry } = await load();
  const r = registry.channelDetailsTabs;
  assert.ok(r, 'registry.channelDetailsTabs exists');
  r.add({ id: 'b', order: 60, label: 'B', render() {} });
  r.add({ id: 'integrations', order: 50, label: () => 'Integraciones', when: (ch) => !ch.guest, render() {} });
  assert.deepEqual(r.list({ guest: false }).map((x) => x.id), ['integrations', 'b']);
  assert.deepEqual(r.list({ guest: true }).map((x) => x.id), ['b']);
});
