# Incidencias registradas — Primer incremento backend

Fecha de registro: 2026-12-01

Repositorio: `BackEndAppMovilLCT`

Alcance: primer incremento base (Express + TypeScript + PostgreSQL + health + placeholders + migraciones + pruebas)

## 1. `node-pg-migrate@9.0.0` crea `pgmigrations` con `up --dry-run`

### Evidencia observada

- Comando ejecutado: `npm run migrate:up -- --dry-run`
- Salida relevante:

```text
dry run
No migrations to run!
Migrations complete!
```

- Estado previo del esquema `public`: `[]`
- Estado posterior del esquema `public`: `["pgmigrations"]`
- Inspección de `public.pgmigrations`:
  - Columnas: `id` (integer), `name` (character varying), `run_on` (timestamp without time zone)
  - Filas: `0`

### Alcance e impacto

- La tabla creada es el historial estándar de migraciones de `node-pg-migrate`.
- No contiene datos de negocio ni filas.
- Contradice la expectativa de una verificación estrictamente sin escritura.
- El comportamiento se observó en `node-pg-migrate@9.0.0` con la configuración actual del proyecto.

### Decisión

- **CONSERVAR `pgmigrations`** (decisión aprobada por la propietaria).
- No eliminar la tabla ni ejecutar migraciones adicionales en este turno.
- Se mantiene advertencia en `README.md` indicando que `up --dry-run` puede crear `pgmigrations` en esta versión y no debe usarse como verificación libre de escritura.

## 2. Vulnerabilidades moderadas en dependencias de desarrollo (`npm audit`)

### Evidencia observada

- `npm audit --omit=dev`: 0 vulnerabilidades.
- `npm audit` (completo): 2 vulnerabilidades moderadas, solo en dependencias de desarrollo.

### Dependencias afectadas

| Paquete | Versión instalada | Tipo | Relación | Rango afectado |
|---|---:|---|---|---|
| `minimatch` | 10.2.6 | dev transitiva | dependencia de `glob` | 7.0.0 - 11.0.7 |
| `glob` | 13.0.7 | dev transitiva | dependencia de `node-pg-migrate@9.0.0` (`~13.0.0`) | 9.0.0 - 14.0.5 |

Cadena: `node-pg-migrate@9.0.0` -> `glob@13.0.7` -> `minimatch@10.2.6`.

### Advisories

| Advisory | Paquete | Severidad | CVSS | Resumen |
|---|---|---|---:|---|
| [GHSA-qxr8-q827-836c](https://github.com/advisories/GHSA-qxr8-q827-836c) | glob | moderate | N/D | Patrones `ignore` sin límite `braceExpandMax` aplicado al patrón; posible DoS. |
| [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) | minimatch | moderate | N/D | Amplificación de `globparts`; posible denegación de servicio. |
| [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4) | minimatch | moderate | 5.4 | `minimatch.escape()` puede producir salida que coincide más o menos que la entrada literal. |

### Alcance y justificación

- Las dependencias afectadas son **solo de desarrollo** y no forman parte del runtime del servidor Express.
- `node-pg-migrate` se usa como CLI/herramienta de migraciones; no atiende entradas de usuarios finales.
- Los patrones/globs de migración son controlados por el proyecto.
- Riesgo aceptado temporalmente como **bajo en el contexto actual**, pero no descartable.

### Decisión

- **Opción 1 aprobada:** aceptar temporalmente el riesgo y documentarlo.
- No ejecutar `npm audit fix`, `npm audit fix --force`, `overrides` ni actualizaciones de dependencias en este turno.
- Revisar nuevamente estas dependencias antes de producción o antes de exponer flujos de migración a contextos menos controlados.
- Revaluar cuando exista una versión estable de `node-pg-migrate` que actualice `glob` a una versión corregida (>= 14.0.6) o cuando se apruebe una estrategia de override verificada.

## 3. Advertencia de npm 11 sobre install-script de `esbuild`

### Evidencia observada

- Al instalar las dependencias del incremento de autenticación, npm mostró una advertencia indicando que `esbuild@0.28.2` tiene un install-script no cubierto por la configuración `allowScripts`.
- La instalación terminó correctamente y el binario de `esbuild` ya estaba operativo por la instalación previa del proyecto.
- `npm test`, `npm run typecheck` y `npm run build` finalizaron correctamente después de la advertencia.

### Alcance e impacto

- `esbuild` es una dependencia de desarrollo usada por las herramientas de pruebas/compilación.
- No forma parte del runtime del servidor Express.
- No se modificó la configuración de npm ni se habilitaron scripts adicionales.

### Decisión

- Aceptar la advertencia y continuar, dado que las verificaciones del proyecto pasan.
- No ejecutar `npm rebuild`, `npm audit fix`, overrides ni cambios de configuración sin autorización.
- Si en el futuro una instalación limpia deja `esbuild` sin binario operativo, detenerse y reportar antes de aplicar soluciones automáticas.

## 4. Migración y seed de autenticación aplicados en `lct_dev`

### Evidencia observada

- `npm run migrate:up` aplicó `20261201120000000_auth_initial_schema` sin errores.
- `npm run db:seed` completó roles, permisos y cuentas demo ficticias.
- Conteos verificados: `roles=2`, `permissions=25`, `users=2`, `role_permissions=38` (`admin=25`, `worker=13`).

### Alcance

- Los datos demo son ficticios y locales.
- Las contraseñas demo viven únicamente en el `.env` local y no se documentan ni versionan.
- No se ejecutaron pruebas destructivas ni se modificaron datos reales.
- Se agregó la migración `20261201130000000_users_is_demo` con `users.is_demo`.
- Las dos cuentas demo creadas antes de esa columna se marcaron con un backfill controlado que exigió coincidencia exacta de username, nombre completo y rol.
- El seed exige `NODE_ENV=development` y `lct_dev`. Antes de cambiar usuarios o asignaciones por rol, bloquea la tabla `users` en la transacción y aborta si hay alguna cuenta con `is_demo=false`.

### Decisión

- Mantener la migración aplicada en `lct_dev` para el desarrollo del incremento.
- No revertir sin autorización explícita.
