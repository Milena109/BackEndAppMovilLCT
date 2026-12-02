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
