# BackEndAppMovilLCT

Backend de **La Casa de las Tortas**. Incluye la base Express + TypeScript, verificación de salud con PostgreSQL y el segundo incremento: autenticación, autorización y auditoría sobre PostgreSQL.

## Alcance actual

- Servidor Express con separación modular.
- `GET /health` con comprobación real de PostgreSQL sin exponer datos sensibles.
- Autenticación con usuario y contraseña, JWT de acceso de 15 minutos y refresh token rotativo con vigencia máxima de familia de 30 días.
- Argon2id para hashes de contraseñas.
- Bloqueo temporal tras intentos fallidos, rate limit en login/refresh y auditoría de eventos.
- Sesiones y dispositivos persistidos en PostgreSQL; revocación de sesión propia y de dispositivo autorizado.
- Roles `admin`/`worker`, catálogo de permisos y overrides individuales por usuario.
- Migración inicial de autenticación y seed idempotente con dos cuentas demo ficticias.

No incluye ventas, inventario, caja, reportes, sincronización offline, PIN de seis dígitos, biometría ni módulos comerciales. La web y el frontend móvil viven en repositorios independientes.

## Requisitos

- Node.js `>=24.0.0`
- npm
- PostgreSQL local con base `lct_dev` y usuario `lct_app`

## Instalación

```powershell
npm install
Copy-Item .env.example .env
```

Completa localmente `PGPASSWORD`, `JWT_ACCESS_SECRET`, `SEED_ADMIN_PASSWORD` y `SEED_WORKER_PASSWORD` en `.env`. No compartas ni versiones ese archivo. Las contraseñas demo del seed solo deben existir en el `.env` local.

## Configuración

Variables esperadas en `.env.example`:

```env
PGUSER=lct_app
PGHOST=127.0.0.1
PGPORT=5432
PGDATABASE=lct_dev
PGPASSWORD=
DB_SSL=false
HOST=127.0.0.1
JWT_ACCESS_SECRET=
JWT_ISSUER=lct-backend
JWT_AUDIENCE=lct-mobile
SEED_ADMIN_PASSWORD=
SEED_WORKER_PASSWORD=
```

Reglas locales:

- `PGUSER=lct_app`, `PGHOST=127.0.0.1`, `PGPORT=5432`, `PGDATABASE=lct_dev`.
- `JWT_ACCESS_SECRET` es obligatorio y debe tener al menos 32 caracteres.
- `JWT_ISSUER` y `JWT_AUDIENCE` tienen valores por defecto (`lct-backend`, `lct-mobile`).
- `HOST` define la interfaz de escucha y usa `127.0.0.1` por defecto. Para probar desde un celular en la red local puede usarse `0.0.0.0`, sin abrir el firewall ni exponer PostgreSQL. Fuera del entorno local la API debe publicarse con HTTPS.
- `SEED_ADMIN_PASSWORD` y `SEED_WORKER_PASSWORD` son necesarias para ejecutar el seed.

El servidor carga `.env` con `process.loadEnvFile()` y valida la configuración con Zod. No usa el usuario `postgres`.

## Scripts

- `npm run dev`: inicia el servidor en desarrollo con `tsx watch`.
- `npm run build`: compila TypeScript a `dist/`.
- `npm start`: ejecuta el servidor compilado.
- `npm run typecheck`: verifica tipos de `src`, `tests`, `integration` y migraciones.
- `npm test`: ejecuta las pruebas unitarias (sin PostgreSQL).
- `npm run test:guards`: comprueba el aislamiento de los runners sin PostgreSQL.
- `npm run test:migrate`, `npm run test:prepare` y `npm run test:integration`: operaciones **con BD**, solo tras aprovisionamiento y autorización; ver [runbook de pruebas](docs/PRUEBAS_POSTGRES.md).
- `npm run test:watch`: ejecuta Vitest en modo watch.
- `npm run migrate:up`: aplica migraciones configuradas.
- `npm run migrate:down`: revierte migraciones.
- `npm run migrate:create -- <nombre>`: crea una migración TypeScript en `migrations/`.
- `npm run db:seed`: carga roles, permisos y cuentas demo de forma idempotente.

## Salud del servicio

`GET /health`

- `200` cuando PostgreSQL responde.
- `503` cuando PostgreSQL no está disponible o la configuración no permite conexión.

La respuesta no expone host, usuario, contraseña, cadena de conexión ni mensajes internos.

## Autenticación

Prefijo: `/api/v1/auth`.

| Método | Ruta | Descripción |
|---|---|---|
| POST | `/login` | Autentica usuario y contraseña; devuelve usuario, permisos y tokens. |
| POST | `/refresh` | Rota el refresh token y detecta reutilización. |
| GET | `/me` | Devuelve el usuario autenticado y sus permisos vigentes. |
| POST | `/logout` | Revoca la sesión actual. |
| GET | `/sessions` | Lista sesiones activas del usuario autenticado. |
| POST | `/sessions/:sessionId/revoke` | Revoca una sesión propia. |
| POST | `/devices/:deviceId/revoke` | Revoca un dispositivo; requiere `devices.manage`. |

Reglas implementadas:

- Access token JWT HS256 con `issuer`/`audience` y vigencia de 15 minutos.
- En cada petición protegida, además del JWT se comprueba que el usuario siga activo y sea el titular de una sesión existente, no revocada ni expirada. Los permisos se resuelven una vez para esa petición.
- Refresh token opaco; en base se guarda solo su hash SHA-256.
- Rotación atómica y detección de reutilización con revocación de la sesión.
- La familia de refresh tokens no supera 30 días desde el inicio de sesión.
- Bloqueo temporal de 10 intentos fallidos durante 15 minutos.
- Rate limit por IP en login y refresh (20 solicitudes / 15 minutos por defecto).
- Auditoría de login, refresh, reutilización, cierre y revocaciones.

## Migraciones

`node-pg-migrate` está configurado mediante `migrate.config.mjs` y el directorio `migrations/`.

La migración `20261201120000000_auth_initial_schema` crea roles, permisos, usuarios, overrides, dispositivos, sesiones, refresh tokens y auditoría. La migración `20261201130000000_users_is_demo` agrega el marcador `users.is_demo`. Ambas fueron aplicadas en `lct_dev` durante la verificación de este incremento.

> Nota de `node-pg-migrate@9.0.0`: `up --dry-run` puede crear la tabla de historial `pgmigrations` si no existe. No debe usarse como verificación estrictamente libre de escritura.

## Seed

El seed es idempotente y exclusivo de desarrollo. En PowerShell, desde el backend y solo sobre una base de demostración:

```powershell
$env:NODE_ENV = 'development'
npm run db:seed
```

- Requiere exactamente `NODE_ENV=development` y `PGDATABASE=lct_dev`; un entorno ausente o distinto se rechaza.
- Antes de escribir, bloquea las escrituras concurrentes en `users` hasta el fin de la transacción. Si existe **cualquier** cuenta con `is_demo=false`, incluso inactiva o con otro nombre, aborta sin cambiar usuarios, roles ni permisos.
- Inserta/actualiza los roles `admin` y `worker`.
- Inserta/actualiza los 25 permisos aprobados y **reemplaza todas** las asignaciones de `role_permissions` por las del catálogo en código; no conserva asignaciones de rol personalizadas.
- Crea o actualiza solo `admin.demo` y `worker.demo`, marcados con `is_demo=true`.
- Las contraseñas demo se leen de `.env` y nunca se imprimen.

## Pruebas

```powershell
npm run typecheck
npm test
npm run build
```

La suite cubre health, 404, placeholders, validación de entorno, Argon2id, login, bloqueo, refresh con rotación y reutilización, permisos personalizados, revocación de dispositivo, rutas protegidas, rate limit, JSON mal formado y guardas del seed demo. No requiere PostgreSQL real porque la base se inyecta con dobles de prueba.

## Seguridad

- `.env` está ignorado por Git; `.env.example` sí puede versionarse.
- No se registran contraseñas, tokens, cadenas de conexión ni secretos.
- El servidor escucha en `127.0.0.1` por defecto. `HOST=0.0.0.0` se reserva para pruebas en la red local y no sustituye las medidas de despliegue seguro.
- La configuración rechaza `postgres`, hosts no locales, puertos y bases distintas a las permitidas.
- Las incidencias y riesgos aceptados están en [`docs/INCIDENCIAS.md`](docs/INCIDENCIAS.md).
