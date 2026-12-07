# Pruebas PostgreSQL del backend

`npm test` y `npm run test:guards` no necesitan PostgreSQL ni un fichero privado. Las pruebas con conexión están en `integration/postgres.test.ts`, fuera del descubrimiento unitario. No usar `test:migrate` como diagnóstico sin escritura: incluso el dry-run del CLI puede crear historial (ver `INCIDENCIAS.md`).

## Contrato para coordinación (no es un script de aprovisionamiento)

Único destino: `127.0.0.1:5432/lct_test`, PostgreSQL local dedicado, esquema `public`, datos ficticios. Dos LOGIN independientes, sin membresía mutua, superusuario, `CREATEDB`, `CREATEROLE`, replicación ni `BYPASSRLS`. No necesitan ser dueños de la BD. Considerar privilegios efectivos también por `PUBLIC`; la app no debe poder crear objetos (incluidos temporales) ni escribir el historial.

- **`lct_test_migrator`**: `CONNECT` a `lct_test`, `USAGE, CREATE` en `public`; propietario de sus tablas, índices, secuencias, función y triggers de migración e historial `public.pgmigrations`. Requiere el lenguaje estándar `plpgsql` utilizable y las funciones estándar de advisory lock y UUID. No necesita crear bases, roles, esquemas ni extensiones, ni ser dueño de la base. Solo ejecuta `test:migrate` (up en orden, con bloqueo y transacción) y `test:prepare` (catálogo mínimo y concesiones exactas a la app). Nunca usa `migrate.config.mjs`.
- **`lct_test_app`**: `CONNECT`, `USAGE` en `public` y los siguientes permisos de tabla para la suite actual (no conceder sobre todas las tablas ni secuencias):

  | Objeto en `public` | Privilegios de la suite |
  |---|---|
  | `roles`, `permissions` | `SELECT` (solo se lee `code`) |
  | `users` | `SELECT, INSERT, UPDATE, DELETE` (fixtures, comprobaciones de integridad, login, bloqueo y limpieza) |
  | `user_permissions` | `SELECT, INSERT` |
  | `devices`, `auth_sessions`, `refresh_tokens` | `SELECT, INSERT, UPDATE` |
  | `auth_audit_log` | `INSERT, DELETE`, `SELECT(user_id)` para el filtro de limpieza |
  | `auth_audit_log_id_seq` | `USAGE` para el `bigserial` |
  | `catalog_categories`, `catalog_products` | `SELECT`, `INSERT`, `UPDATE` por columna según `APP_RIGHTS`; `DELETE` solo para limpiar fixtures |
  | `catalog_price_versions` | `SELECT`, `INSERT` por columna según `APP_RIGHTS`; `DELETE` solo para limpiar fixtures, nunca `UPDATE` |

  La eliminación de filas hijas la hacen las FK existentes. Nada en `role_permissions`, `pgmigrations` ni su secuencia. Sin `CREATE`, `TRUNCATE`, propiedad de objetos ni acceso como migrator. El bloqueo de tabla de la guarda del seed usa los permisos sobre `users`; no se invoca el seed.

Después de migrar y **antes de la suite**, `test:prepare` inserta las referencias mínimas `roles.code = 'admin'`, `roles.code = 'worker'` y `permissions.code = 'reports.general'`, y aplica la matriz exacta de privilegios de `lct_test_app`. No son roles PostgreSQL ni cuentas de usuario. Las siete categorías de producto se insertan en su propia migración; no se crean productos ni precios de referencia. Las pruebas no requieren cuentas preexistentes ni reparan las referencias. Los privilegios `DELETE` de catálogo son específicos del entorno de pruebas y no deben replicarse en desarrollo o producción.

## Configuración y ejecución posterior autorizada

El aprovisionamiento administrativo (base, roles, ACL de base y esquema, contraseñas) se realiza una sola vez con `integration/provision-test.ps1`, ejecutado por la cuenta administrativa. El script no contiene secretos: solicita la contraseña de `postgres` con entrada oculta, genera contraseñas independientes para `lct_test_app` y `lct_test_migrator`, crea la base y los roles, y escribe `.env.test` sin mostrarlas. La base queda propiedad de la cuenta administrativa, no de los roles de prueba. No modifica `lct_dev`: el aislamiento se garantiza porque los runners solo aceptan `lct_test` y los roles de prueba no reciben privilegios sobre objetos de desarrollo. No crear `lct_prod` ni reutilizar `lct_dev`. Desde `BackEndAppMovilLCT`:

```powershell
& .\integration\provision-test.ps1
```

La cuenta administrativa solo introduce su contraseña; no comparte secretos por chat y no hay contraseñas en el script. Si se prefiere el flujo manual, `integration/provision.sql` contiene la misma estructura sin credenciales, pero no genera `.env.test`.

Si `.env.test` ya existe, el script pide confirmación explícita **antes** de generar o rotar credenciales; declinar aborta sin mutar. El contenido se publica al finalizar: si falla un paso intermedio tras la rotación, es posible que las contraseñas de prueba hayan cambiado; vuelve a ejecutar el aprovisionamiento para resincronizar `.env.test`.

El script deja `.env.test` escrito y con permisos restringidos al operador. Si se usa el flujo manual, copiar `integration/test.env.example` a `.env.test` y completar solo las contraseñas que correspondan. Nunca copiar `.env`. La regla existente `.env.*` protege `.env.test`; la plantilla versionable está fuera de esa regla. No pasar contraseñas por CLI ni reutilizar credenciales de desarrollo. El aislamiento de variables entre procesos no sustituye los permisos del sistema de archivos.

```env
TEST_DB_HOST=127.0.0.1
TEST_DB_PORT=5432
TEST_DB_NAME=lct_test
TEST_APP_USER=lct_test_app
TEST_APP_PASSWORD=
TEST_MIGRATOR_USER=lct_test_migrator
TEST_MIGRATOR_PASSWORD=
```

1. Una vez autorizado el destino y preparado el migrator, en PowerShell fijar `$env:NODE_ENV = 'test'` **antes** de `npm run test:migrate`; después ejecutar `npm run test:prepare`.
2. Tras verificar el resultado de migración, los permisos de app y las dos referencias, usar `npm run test:integration` con `NODE_ENV=test`. No migrar en paralelo con la suite. Fallo de guarda, conexión, migración o pruebas implica salida no exitosa; no cambiar el destino para sortearlo.
3. Al terminar, retirar `NODE_ENV` de esa consola o cerrarla. No invocar los scripts de desarrollo `migrate:up/down` ni `db:seed` para pruebas.

Para ejecutar solo la integración de catálogo, tras `test:migrate` y `test:prepare`, usar `npm exec -- tsx integration/launch.ts catalog` con `NODE_ENV=test`. El mismo lanzador y perfil `app` verifican cada conexión. Los fixtures de catálogo se limpian en orden de FK, filtrando por el UUID del administrador efímero que los creó, antes de limpiar las cuentas. Las siete categorías de referencia no forman parte del cleanup.

El lanzador analiza solo `.env.test` con `util.parseEnv` (sin expansión ni carga global). No hereda claves de conexión, `PG*`, DSN, `NODE_OPTIONS` ni secretos del otro perfil. Comprueba `NODE_ENV` **antes** de entrar en Vitest, que puede establecerlo por defecto. Las tres configuraciones Vitest usan `envDir: false`: en el Vite instalado `getEnvFilesForMode` devuelve `[]`, y Vitest no enumera ficheros de entorno para un directorio no textual. Así no se cargan `.env`, `.env.local` ni los ficheros de modo automáticamente.

Etapa 4: con `NODE_ENV=test`, tras `test:migrate` y `test:prepare`, `npm exec -- tsx integration/launch.ts sales` ejecuta solo `integration/sales.test.ts`. Usa el mismo perfil `app` guardado, SQL real y un `ROLLBACK` externo; los commits del caso se materializan como savepoints, por lo que no quedan fixtures comerciales. Una conexión independiente verifica que el bloqueo del cobro excluye otro titular; no prueba una carrera completa entre peticiones de venta/devolución ni la carrera por stock. `APP_RIGHTS` usa `SELECT`/`INSERT` por columna para las tablas comerciales nuevas y acceso solo de lectura a cobros legados, sin actualización o borrado de historial.

La migración entrega a `node-pg-migrate` el mismo `dbClient` conectado en el que se comprobaron `current_database()`, `current_user` y `session_user`. El pool de app espera la misma comprobación en **cada conexión física** con `onConnect`, incluidas las usadas por el repositorio para `BEGIN`. Un fallo impide el préstamo del cliente. No hay comprobación preliminar seguida de un segundo pool sin guarda.

Para ejecutar **solo la carrera por la última unidad con COMMIT real**, desde `BackEndAppMovilLCT` en Windows con PostgreSQL 18 ya instalado en la ruta estándar:

```powershell
$env:NODE_ENV = 'test'
node --import tsx integration/ephemeral-stock-race.ts
```

El lanzador no lee archivos `.env` ni acepta un destino externo. Crea su propio clúster temporal, escucha solo en loopback en un puerto distinto de 5432 y comprueba identidad y permisos. Dos conexiones de venta esperan por el mismo producto; una tercera comprueba la contención y las filas confirmadas. Al finalizar se detiene y elimina únicamente el clúster temporal, sin `DELETE` SQL ni cambios en `lct_test` o `lct_dev`.

## Casos y limpieza

- Guardas sin BD: entorno ausente/equivocado, host/puerto/base/rol/contraseña inválidos, ausencia de fallback, separación de secretos e identidades efectivas distintas (doble, sin conexión).
- Integridad real: unicidad de usuario, FK de rol y contador no negativo; se comprueba el SQLSTATE de cada restricción.
- Login con Argon2id: activo, inactivo y contraseña incorrecta; persistencia y reinicio del contador.
- Permisos del trabajador: `/me` refleja el override de reportes y la ruta de revocación de dispositivo exige su propio permiso (403).
- Dos incrementos con `Promise.all` conservan ambos intentos. Dos rotaciones con `Promise.all` contra `PostgresAuthRepository` confirman un reemplazo; el rollback de la otra transacción no deja una tercera fila.
- Logout: revocación persistida de sesión y refresh, acceso posterior rechazado. Revocación de dispositivo: alcanza ambas sesiones de ese dispositivo y sus tokens.
- Protección del seed: rechazo del contexto de pruebas; se prueba **solo** la guarda transaccional real ante una cuenta no demo, con un escritor inerte que no debe llamarse.

Cada usuario tiene UUID, nombre y contraseña efímeros; la clave JWT de la suite solo vive en memoria. Tras cada caso, se verifica de nuevo la identidad del cliente de limpieza, se bloquean los usuarios identificados por UUID **y** nombre registrados y se eliminan únicamente su auditoría y sus fixtures en una transacción. No hay truncados ni borrados por prefijo. Si el proceso se interrumpe, pueden quedar fixtures: detenerse y revisar esos identificadores en `lct_test` con coordinación, no intentar una limpieza global.

## Registro de verificación (2026-12-03)

Ejecución local en Windows con PostgreSQL 18.7, manteniendo `lct_dev` y `lct_test` separadas:

- Unitarias (`npm test`): 55/55 en 8 archivos.
- Guardas (`npm run test:guards`): 16/16.
- Integración (`npm run test:integration`): 11/11.
- Total: 82 pruebas exitosas; `npm run typecheck` y `npm run build` sin errores.
- `lct_dev` sin cambios: 10 tablas, 2 usuarios y 2 migraciones; hash de esquema `76d067d75e850fdb7fcbb155289ba3ca` estable antes y después.
- `lct_test` sin fixtures residuales; roles de prueba con privilegios exactos y acceso solo a `lct_test`.

Limitaciones: no se inyecta un fallo a mitad de la transacción de `test:prepare`; el hash de esquema de `lct_dev` no es comparable con mediciones ad-hoc anteriores; la ejecución fue solo local, sin CI ni dispositivos iOS/Android.
