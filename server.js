// Bizmerk — chat privado para tu equipo y tus clientes. Run: npm start -> http://localhost:3000
const { start } = require('./src/app');

start().then(({ close }) => {
  const stop = () => { close().finally(() => process.exit(0)); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}).catch((e) => {
  console.error('No se pudo iniciar Bizmerk:', e && e.message ? e.message : e);
  if (e && e.code === 'EADDRINUSE') console.error('El puerto ya está en uso: ¿Bizmerk ya está abierto en otra ventana?');
  process.exit(1);
});
