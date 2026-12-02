# BackEndAppMovilLCT

Primer incremento del backend de **La Casa de las Tortas**. Expone una base mínima de Express + TypeScript, verificación de salud con PostgreSQL y placeholders para módulos futuros.

## Alcance de este incremento

- Servidor Express con separación básica por módulos.
- `GET /health` con comprobación real de PostgreSQL sin exponer datos sensibles.
- Módulos `auth`, `users` y `permissions` preparados con respuestas `501 Not Implemented`.
- Configuración de `node-pg-migrate` sin migraciones de negocio.
- Pruebas con Vitest + Supertest sin depender de PostgreSQL real.

No incluye autenticación real, JWT, sesiones, usuarios reales, permisos reales, ventas, inventario, caja, reportes, sincronización ni módulos comerciales.

## Requisitos

- Node.js `>=24.0.0`
- npm
- PostgreSQL local disponible para desarrollo futuro, con base `lct_dev` y usuario `lct_app`

## Instalación

```powershell
npm install
Copy-Item .env.example .env
```

Completa `PGPASSWORD` localmente en `.env`. No compartas ni versiones ese archivo.

## Configuración

Variables esperadas en `.env.example`:

```env
PGUSER=lct_app
PGHOST=127.0.0.1
PGPORT=5432
PGDATABASE=lct_dev
PGPASSWORD=
DB_SSL=false
```

Valores locales permitidos por validación:

- `PGUSER=lct_app`
- `PGHOST=127.0.0.1`
- `PGPORT=5432`
- `PGDATABASE=lct_dev`
- `PGPASSWORD=` vacío mientras no se configure localmente la contraseña
- `DB_SSL=false` para PostgreSQL local

El servidor carga `.env` con `process.loadEnvFile()` y valida la configuración con Zod. No usa el usuario `postgres`.

## Scripts

- `npm run dev`: inicia el servidor en desarrollo con `tsx watch`.
- `npm run build`: compila TypeScript a `dist/`.
- `npm start`: ejecuta el servidor compilado.
- `npm run typecheck`: verifica tipos de `src` y `tests`.
- `npm test`: ejecuta pruebas.
- `npm run test:watch`: ejecuta Vitest en modo watch.
- `npm run migrate:up`: aplica migraciones configuradas.
- `npm run migrate:down`: revierte migraciones.
- `npm run migrate:create -- <nombre>`: crea una migración TypeScript en `migrations/`.

## Salud del servicio

`GET /health`

- `200` cuando PostgreSQL responde:

```json
{
  "status": "ok",
  "checks": {
    "database": "up"
  }
}
```

- `503` cuando PostgreSQL no está disponible o la configuración no permite conexión:

```json
{
  "status": "degraded",
  "checks": {
    "database": "down"
  }
}
```

La respuesta de health no expone host, usuario, contraseña, cadena de conexión ni mensajes internos.

## Migraciones

`node-pg-migrate` está configurado mediante `migrate.config.mjs` y el directorio `migrations/`. Este incremento no incluye migraciones de negocio. No ejecutes migraciones contra `lct_dev` hasta que exista una migración revisada y autorizada para el entorno correspondiente.

> Nota de la versión `node-pg-migrate@9.0.0`: `up --dry-run` puede crear la tabla de historial `pgmigrations` si no existe. No debe usarse como verificación estrictamente libre de escritura.

Las incidencias, dependencias afectadas y riesgos aceptados de este incremento están registrados en [`docs/INCIDENCIAS.md`](docs/INCIDENCIAS.md).

## Pruebas

Las pruebas cubren health, 404, placeholders 501 y validación de configuración. No requieren PostgreSQL real porque la verificación de base se inyecta como dependencia.

```powershell
npm run typecheck
npm test
npm run build
```

## Seguridad

- `.env` está ignorado por Git; `.env.example` sí puede versionarse.
- No se registran contraseñas, tokens, cadenas de conexión ni secretos.
- El servidor escucha solo en `127.0.0.1`.
- La configuración rechaza `postgres`, hosts no locales, puertos y bases distintas a las permitidas.
