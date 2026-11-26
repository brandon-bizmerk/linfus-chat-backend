// Full-text search index text (bz_fts): accent-insensitive and split on punctuation, like the FTS5 index it replaced —
// words inside file names, links and e-mails must be findable on their own.
const test = require('node:test');
const assert = require('node:assert');
const { startServer } = require('./helpers');

let srv;
test.before(async () => { srv = await startServer({ label: 'fts' }); });
test.after(async () => { if (srv) await srv.stop(); });

const hits = async (text, query) => (await srv.ctx.db.get(
  `SELECT to_tsvector('simple', bz_fts(?)) @@ ${srv.ctx.search.TSQUERY} AS ok`, [text, srv.ctx.search.toMatch(query)])).ok;

test('words inside file names, links and e-mails are found on their own, without accents', async () => {
  assert.equal(await hits('Informe_Económico_2025.csv', 'economico'), true);
  assert.equal(await hits('Informe_Económico_2025.csv', '2025'), true);
  assert.equal(await hits('Mira https://docs.bizmerk.co/presupuesto-final', 'presupuesto'), true);
  assert.equal(await hits('Escríbele a carla@acme.com hoy', 'acme'), true);
  assert.equal(await hits('Reunión de logística', 'REUNION logist'), true, 'accents, case and prefixes');
  assert.equal(await hits('Reunión de logística', 'reunion ventas'), false, 'every word must match');
});

test('messages, files, tasks and AI knowledge index with bz_fts', async () => {
  const cols = await srv.ctx.db.all(`SELECT table_name, generation_expression FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'fts' ORDER BY table_name`);
  assert.deepEqual(cols.map((c) => c.table_name), ['ai_knowledge_chunks', 'files', 'messages', 'tasks']);
  for (const c of cols) assert.match(c.generation_expression, /bz_fts\(/, c.table_name);
});
