// Standalone probe for finding #16 (run by review-fixes.test.js as a child process, without node:test's
// uncaughtException handler): boots Bizmerk with the mock Anthropic client, mentions @Claude, deletes the question
// before the first streamed chunk and checks the process is still alive and serving. Prints "ALIVE" and exits 0.
process.env.ANTHROPIC_API_KEY = '';
const { startServer, connect, setupWorkspace, invitePerson, sleep } = require('../core/helpers');
const { createMock } = require('./mock-anthropic');
const llm = require('../../src/features/ai/llm');

(async () => {
  const srv = await startServer({ label: 'ai-crash-probe' });
  const owner = await setupWorkspace(srv.base);
  const so = await connect(srv.base, owner.cookie);
  const acme = (await so.ok('channel:create', { name: 'cliente-acme', isPrivate: true })).id;
  const member = await invitePerson(owner, { name: 'Mario', email: 'mario@b.co', channelIds: [acme] });
  const sm = await connect(srv.base, member.cookie);
  const mock = createMock();
  llm.setClientFactory(() => mock.client);
  mock.push({ text: 'La entrega del proyecto se movió al viernes por la tarde.', delayMs: 250 });
  const m = (await sm.ok('message:send', { channelId: acme, text: '<@usr_claude> hola' })).message;
  await sm.waitFor('ai:status', (p) => p.parentId === m.id && p.state === 'thinking');
  await sm.ok('message:delete', { id: m.id });
  await sleep(1200);
  const cfg = await sm.ok('ai:config');
  if (!cfg.configured) throw new Error('unexpected config');
  console.log('ALIVE');
  so.close(); sm.close();
  await srv.stop();
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(2); });
