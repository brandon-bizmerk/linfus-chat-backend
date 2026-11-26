# Bizmerk sobre PostgreSQL — reglas de la migración

Bizmerk pasó de SQLite (`node:sqlite`, síncrono) a **PostgreSQL** (`pg`, asíncrono). Este documento son las reglas
que sigue todo el código. Si algo no está aquí, imita lo que ya hace `src/db/index.js`.

## 1. Cómo se conecta

| Dónde | Base de datos |
|---|---|
| Servidor / nube | `DATABASE_URL=postgres://usuario:clave@host:5432/bizmerk` (variable de entorno) o `config.json` → `{ "databaseUrl": "…" }` |
| Laptop / desarrollo (sin `DATABASE_URL`) | PostgreSQL **embebido** en `DATA_DIR/pg` (paquete `embedded-postgres`, puerto `PG_PORT` = 54329). Clave en `DATA_DIR/.pg-password`. |
| Pruebas | `npm test` arranca un PostgreSQL embebido para toda la corrida (`test/global-setup.js`); cada servidor de prueba usa su propia base clonada de la plantilla migrada (`test/pg.js`). Para una sola prueba: `npm run test:one -- test/core/auth.test.js`. |

## 2. API de base de datos (`src/db/index.js`) — TODO es `await`

```js
const row  = await db.get('SELECT * FROM users WHERE id = ?', [id]);   // fila o undefined
const rows = await db.all('SELECT …', [a, b]);                           // array
const { changes, rows } = await db.run('UPDATE …', [x]);                 // filas afectadas (+ RETURNING)
await db.exec('… varias sentencias sin parámetros …');
const out = await db.tx(async () => { … await db.run(…) … return v; }); // transacción
await db.getSetting(key, fallback); await db.setSetting(key, value);
db.array(ids) // pasa un array JS como array de PostgreSQL:  WHERE id = ANY(?)
```

- Los marcadores `?` (y `:nombre` / `@nombre` / `$nombre` con un objeto) se siguen usando: la capa los convierte a `$1, $2…`.
- Valores: booleanos → 0/1, objetos/arrays → texto JSON (igual que antes). `BIGINT` y `NUMERIC` vuelven como **Number**.
- **Transacciones**: dentro de `db.tx(async () => …)` todas las llamadas `db.*` usan la misma conexión automáticamente
  (AsyncLocalStorage). Las anidadas son savepoints. Cada transacción toma un candado (`pg_advisory_xact_lock`) que
  serializa las escrituras, igual que el único escritor de SQLite: el código "leer y luego escribir" sigue siendo seguro.
  Dentro de un `tx` **siempre** hay que esperar (`await`) cada llamada; nunca dejes trabajo suelto que use la base después.

## 3. Async en todo el código

1. Cualquier función que llame a `db.*` (directa o indirectamente) es `async` y quien la llama la espera con `await`.
2. **Peligro de privacidad**: una función async que devuelve `true/false` (`access.canSeeChannel`, `isMember`, `canPost`,
   `canSeeUser`, `canDM`, `canSeeFile`…) devuelve una **promesa**, y una promesa sin `await` cuenta como *verdadera*.
   `if (access.canSeeChannel(u, ch))` sin `await` **le daría acceso a cualquiera**. Siempre `if (await access.canSeeChannel(u, ch))`.
   `npm run check:await` lo detecta (ver §6) y debe quedar en 0.
3. Arrays: `.filter(async …)` / `.some(async …)` / `.find(async …)` / `.sort(async …)` **no funcionan** (la promesa
   siempre es verdadera). Usa un `for…of` con `await`, o precalcula: `const ok = await Promise.all(list.map(f)); list.filter((_, i) => ok[i])`.
   `.map(async …)` devuelve promesas: envuélvelo en `await Promise.all(...)`. `.forEach(async …)` no espera: usa `for…of`.
4. Ganchos/registros que antes se llamaban en línea (validadores de mensajes, guardias de miembros, `views.extend*`,
   reglas de archivos, reglas de búsqueda…) ahora se esperan uno por uno (`for (const fn of hooks) await fn(...)`).
5. `bus.emit(...)` es async: `await bus.emit(event, payload)` donde antes estaba `bus.emit(...)`.
6. Los manejadores de socket (`ctx.on`) y de rutas (`http.handler`) ya aceptan funciones async. Getters/propiedades
   sincrónicas que usaban la base se vuelven funciones async.
7. `register(ctx)` de cada feature puede ser `async` (se espera en `src/features/index.js`).

## 4. SQL: de SQLite a PostgreSQL

| SQLite | PostgreSQL |
|---|---|
| `json_each(?)` → `SELECT value FROM json_each(?)` | `SELECT value FROM bz_each(?)` (misma forma; `value` es **texto**, `key` = posición) |
| `json_extract(col, '$.a')` | `(col::jsonb ->> 'a')` (texto) |
| `INSERT OR IGNORE INTO t …` | `INSERT INTO t … ON CONFLICT DO NOTHING` |
| `INSERT OR REPLACE INTO t …` | `INSERT INTO t … ON CONFLICT (pk) DO UPDATE SET col = excluded.col, …` |
| `ON CONFLICT(a,b) DO …` sobre un índice único **parcial** | hay que repetir el `WHERE` del índice: `ON CONFLICT (a,b) WHERE b IS NOT NULL DO …` |
| `rowid` (mensajes, archivos, tareas) | columna `seq` (`BIGINT` identidad, única, orden de inserción) |
| `messages_fts MATCH ?` / `bm25(...)` / `files_fts` / `tasks_fts` | columna `fts tsvector` + índice GIN: `WHERE m.fts @@ to_tsquery('simple', ?)` y `ts_rank(m.fts, q)`; normalizar texto con `bz_fold(texto)` (minúsculas, sin acentos) |
| `col = ? COLLATE NOCASE` / `LIKE` (en SQLite no distingue mayúsculas en ASCII) | `lower(col) = lower(?)` / `ILIKE` |
| `IFNULL(a,b)` | `COALESCE(a,b)` |
| `MAX(a,b)` / `MIN(a,b)` (dos argumentos) | `GREATEST(a,b)` / `LEAST(a,b)` |
| `GROUP_CONCAT(x, ',')` | `string_agg(x, ',')` |
| `instr(a,b)` | `strpos(a,b)` |
| `substr(a, i, n)` | igual (`substr`) |
| `a = b` como valor (0/1) | devuelve `true/false`; usa `(a = b)::int` si el código espera 0/1 |
| `SELECT x … GROUP BY y` con columnas sueltas | PostgreSQL exige agrupar o agregar todas las columnas no agregadas |
| Tipos flexibles (texto en columna numérica…) | PostgreSQL es estricto: convierte en JS antes de guardar; compara texto con texto (`bz_each` da texto) |
| `CAST(x AS INTEGER)` | `x::bigint` |
| `datetime('now')`, `strftime` | no se usa: las fechas son milisegundos (`Date.now()`) |

- Fechas/horas: `BIGINT` milisegundos. Booleanos: `BIGINT` 0/1. JSON: `TEXT`. **No cambies estos formatos.**
- Esquema: `src/db/migrations/0000_baseline.sql` (generado por `scripts/dev/sqlite-schema-to-pg.js` desde el esquema
  SQLite final). Migraciones nuevas: `NNxx_nombre.sql` en dialecto PostgreSQL, numeradas como antes.

## 5. Pruebas

- Mismo criterio que antes: **todas** las pruebas deben pasar (`npm test`), incluidas privacidad de clientes y carga.
- Una prueba que comprobaba algo propio de SQLite (archivo `bizmerk.db`, PRAGMA, FTS5…) se adapta para comprobar lo
  mismo en PostgreSQL; nunca se borra una comprobación de privacidad.
- `srv.stop({ keep: true })` conserva la base para pruebas de reinicio (se reabre con `startServer({ dataDir: srv.dataDir })`).

## 6. Guardia de `await` olvidados

`npm run check:await` analiza el código con el compilador de TypeScript (sin cambiar los `.js`) y falla si una
promesa se usa como condición, como valor booleano o se deja sin esperar. Debe terminar sin errores antes de cada commit.

## 7. Datos existentes (SQLite → PostgreSQL)

`npm run migrate:sqlite -- --desde data/bizmerk.db` copia todas las tablas a PostgreSQL y luego compara tabla por tabla
(cantidad de filas y huella de cada fila). Ver `scripts/sqlite-to-postgres.js`.

## 8. Core API (async)

Contrato de `src/core/*` para los features (lo que sigue es lo único que cambió de firma). **async** = devuelve una
promesa: siempre `await`. **sync** = igual que antes. Ninguna firma cambió de argumentos salvo lo indicado.

### access (`ctx.access`)
| Función | |
|---|---|
| `isOwner`, `isAdmin`, `isGuest`, `isBot`, `isActive(user)`, `canMentionGroups(author)`, `registerFileRule(kind, fn)` | sync |
| `visibleChannelsSql(user, col)`, `visibleTasksSql(user, alias)` | sync (solo arman SQL). `visibleTasksSql(null)` ahora da `FALSE` (antes `0`, inválido en PostgreSQL) |
| `getUser(id)`, `getUserByEmail(email)`, `getChannel(id)` | async (`getUser`/`getChannel` con id no-texto → `null`) |
| `isMember`, `canSeeChannel`, `canPost`, `canSeeUser`, `canDM`, `canSeeFile`, `canSeeTask`, `canAssignTask`, `guestDmAllowed` | **async booleanos: `if (await …)`** |
| `visibleChannelIds`, `memberChannelIds`, `visibleUserIds`, `mentionableUserIds`, `channelPeerIds` (Set), `channelAudienceIds` | async |
| Reglas de `registerFileRule(kind, fn(user, file))` | pueden ser async; se esperan (`!!(await rule(...))`) |

### auth (`ctx.auth`)
| Función | |
|---|---|
| `hashPw`, `checkPw`, `cookieToken`, `refreshCookie`, `currentSessionHash`, `rateLimit`, `validatePassword`, `registerBearerResolver`, `registerAdminGuard`, `loginLimiter` | sync |
| `getPwHash`, `setPassword`, `verifyPassword`, `sessionUser`, `userFromReq`, `fileUserFromReq`, `startSession`, `endSession`, `revokeSessions` | async |
| `requireAuth`, `optionalAuth`, `requireAdmin`, `requireNonGuest` (middlewares), `socketAuth` | async (Express 5 / Socket.IO los esperan; si los llamas a mano: `await auth.requireAuth(req, res, next)`) |
| `registerBearerResolver(fn)` / `registerAdminGuard(fn)` | `fn` puede ser async (se espera) |

### realtime (`ctx.rt`)
| Función | |
|---|---|
| `toUser`, `toUsers`, `toChannel`, `toWorkspaceMembers`, `toAll`, `socketsOf`, `joinChannel`, `leaveChannel`, `previewChannel`, `clearPreview`, `disconnectUser`, `disconnectSession`, `refreshUsers` (solo programa), `typing`, `isOnline`, `queuePresence`, `setPresenceFilter`, `on`, `init`, `close` | sync |
| `syncRooms`, `sendChannels`, `emitChannel`, `userChanged`, `onlineIdsFor`, `bootstrapFor`, `isShownOnline`, `flushPresence` | async |
| `setPresenceFilter(fn(userId))` | `fn` puede ser async |
| `ctx.on(event, handler)` | el handler puede ser async (ya lo era) |

### views (`ctx.views`)
| Función | |
|---|---|
| `publicUser(u, viewer)` | sync (formateador puro) |
| `userViews`, `visibleUsers`, `chView`, `channelViews`, `visibleChannels`, `msgView`, `messageViews`, `getMessage`, `runBootstrap` | async |
| `extendUser(fn(viewer, views, rows))`, `extendChannel(fn(user, views, rows))`, `extendMessage(fn(views, rows))`, `extendBootstrap(fn(user, payload))` | registro sync; **los ganchos pueden ser async** y se esperan uno por uno |

### messages (`ctx.messages`)
| Función | |
|---|---|
| `registerBlockText`, `blocksText`, `displayText`, `addValidator`, `MAX_TEXT` | sync |
| `createMessage`, `systemMessage`, `updateMessage`, `deleteMessage`, `toggleReaction`, `setPinned`, `history`, `thread`, `markRead`, `recomputeThread`, `runValidators`, `getMessage`, `msgView`, `messageViews` | async |
| `addValidator(fn(info))` | `fn` puede ser async; se esperan en orden; lanzar `AppError` rechaza |

### conversations (`ctx.conversations`)
| Función | |
|---|---|
| `normalizeName`, `displayName`, `addGuard`, `MAX_GROUP` | sync |
| `nameTaken`, `createChannel`, `addMembers`, `removeMember`, `openDm` | async |
| `addGuard(fn(channel, userIds, opts))` | `fn` puede ser async; se esperan en orden |

### search (`ctx.search`)
| Función | |
|---|---|
| `toMatch(q)` | sync. **Cambió el formato**: ahora devuelve una expresión tsquery (`hola:* & (frase <-> exacta)`), `''` si no hay nada que buscar |
| `TSQUERY` (nuevo) | la constante SQL `"to_tsquery('simple', bz_fold(?))"`: `WHERE t.fts @@ ${search.TSQUERY}` con `[search.toMatch(q)]`; relevancia `ORDER BY ts_rank(t.fts, ${search.TSQUERY}) DESC` (mayor = mejor, al revés que bm25) |
| `query(user, q, opts)`, `rebuild()` | async |

### jobs, bots, mentions, audit, storage
| Función | |
|---|---|
| `jobs.define(type, handler)` | sync (handler async como antes) |
| `jobs.schedule`, `jobs.cancel`, `jobs.get`, `jobs.tick`, `jobs.start`, `jobs.stop` | async (`schedule` resuelve al id; `stop` espera el tick en curso, máx. 5 s) |
| `bots.ensure`, `bots.byKey`, `bots.list`, `bots.post` | async (`ensure` es seguro si dos features lo llaman a la vez) |
| `mentions.parse`, `mentions.toPlain`, `mentions.registerGroupResolver`, `user/channel/special/group` | sync (`toPlain` recibe funciones sync: precarga los nombres antes) |
| `mentions.resolveGroup`, `mentions.targetUserIds` | async (los resolvers de grupos pueden ser async) |
| `audit(actorId, action, meta)`, `audit.list(opts)` | async |
| `storage.createFile`, `storage.saveBuffer`, `storage.getFile` | async |
| resto de `storage` (`pathOf`, `fixName`, `uploader`, `imageSize`, `sniffMime`, `fileView`, `remove`, `stream`, `ensureDir`, `dir`) | sync |
| `util`, `http`, `secretbox`, `totp`, `bus.on/once/off` | sync; `bus.emit` async |

### Cosas a tener en cuenta (features)
- **`SELECT *` de `messages`, `files` y `tasks` ahora trae `seq` y `fts`** (columna tsvector como texto largo). No los
  mandes al cliente ni los copies con `INSERT … SELECT *` (son columnas generadas: no se pueden insertar).
- `rowid` → `seq` también en cursores/paginación propios (`ORDER BY created_at, seq`). `reactions` no tiene `seq`:
  el core desempata con `ctid`.
- `bus.emit` **espera** a cada listener async. Un listener que hace I/O lento (IA, webhooks, correo, HTTP) debe
  dispararlo sin esperar (`void tarea().catch(log)`) o el `createMessage` del usuario esperará esa respuesta. Además,
  si el emisor estaba dentro de un `db.tx`, el listener corre con el candado de escritura tomado.
- Las comprobaciones "leer y luego escribir" fuera de `db.tx` ya no son atómicas (otra petición puede intercalarse
  entre dos `await`). El core movió las suyas dentro de `db.tx` (nombre de canal, DM único, reacciones, adjuntos).
- `messages.createMessage` reclama los adjuntos con `UPDATE files … WHERE message_id IS NULL`: un archivo ya usado en
  otro mensaje da `bad_file` aunque haya pasado la primera comprobación.
- PostgreSQL no acepta el carácter NUL (`\u0000`) en `TEXT` (SQLite sí): límpialo en textos que vengan del usuario
  antes de guardarlos (el core lo hace en mensajes, canales e importación).
- El checker `scripts/check-await.js` marca `bus.on(...)` como "sin await" (falso positivo: `bus.on/off/once` son sync) y
  `assert.rejects(promesa)` en pruebas: usa `assert.rejects(() => fn())` o `// await-ok: motivo`.

### Respaldos (`backup.js`)
- Volcado con `pg_dump` (formato custom) si existe en `node_modules/@embedded-postgres/<plataforma>/native/bin` o en el
  PATH; **el paquete embebido de Windows no trae `pg_dump`**, así que normalmente se usa el volcado lógico propio
  (`bizmerk.pgjson`: migraciones aplicadas + filas como texto, en una transacción REPEATABLE READ). Forzar con
  `BIZMERK_BACKUP_FORMAT=json|pgdump`.
- Restaurar: la carpeta destino debe estar vacía; los datos van a una base **vacía** (DATABASE_URL / config.json o un
  PostgreSQL embebido nuevo en `destino/pg`). Comprueba GCM, cantidad de filas por tabla y esquema; si algo falla no
  deja nada en el destino. `create/restore` aceptan `{ databaseUrl }` (y `format` en `create`).
