// Aplica las migraciones pendientes y termina: npm run migrate (usa DATABASE_URL).
// El servidor también las aplica solo al arrancar; esto sirve para correrlas como paso aparte del despliegue.
const config = require('../src/config');
const db = require('../src/db');

(async () => {
  await db.open({ url: config.DATABASE_URL, dataDir: config.DATA_DIR, log: console.log });
  const applied = await db.migrate({ log: console.log });
  if (!applied.length) console.log('Base de datos al día: no hay migraciones pendientes.');
  await db.close();
})().catch((e) => { console.error(e.message || e); process.exit(1); });
