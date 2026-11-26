# linfus-chat-backend

API de Linfus Chat (chat privado de equipo y clientes). La interfaz está en `linfus-chat-frontend`.

## Tecnologías
Node 24 · Express 5 · Socket.IO 4 · **PostgreSQL 17** (`pg`) · zod · multer · web-push · Docker.

## Variables de entorno
Ver `.env.example`. Obligatorias: `DATABASE_URL`, `PUBLIC_URL`, `TRUST_PROXY`.

## Migraciones
Archivos SQL en `src/db/migrations/`, registrados en la tabla `schema_migrations`.
- Se aplican **solas al arrancar** el servidor.
- A mano o como paso previo al despliegue: `npm run migrate`.
- Cambio nuevo en la base = archivo nuevo `NNxx_nombre.sql`. Nunca editar uno ya aplicado.

Reglas de la base y del código async: `docs/POSTGRES.md`.

## Correr
```bash
npm ci
npm start
```
Sin `DATABASE_URL` arranca un PostgreSQL incluido en `data/pg` (solo para desarrollo).

## Desplegar (Coolify)
1. Crear PostgreSQL 17 (sin acceso público).
2. Aplicación desde este repo, build pack Dockerfile, puerto 3000, sin dominio público.
3. Nombre de servicio en la red: `linfus-chat-backend` (o ajustar `BACKEND_URL` en el frontend).
4. Variables de `.env.example` y volumen persistente en `/data`.
5. Activar respaldos de la base y del volumen.

## Pruebas
`npm test`. 20 pruebas revisan también la interfaz: antes copia la carpeta `public/` de `linfus-chat-frontend` dentro de este repo (está en `.gitignore`). Con ella pasan las 469.
