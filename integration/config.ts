import type pg from "pg";

export type Profile = "app" | "migrator";
const destination = { TEST_DB_HOST: "127.0.0.1", TEST_DB_PORT: "5432", TEST_DB_NAME: "lct_test" };
export const role = { app: "lct_test_app", migrator: "lct_test_migrator" } as const;

export function requireTest(env: NodeJS.ProcessEnv) {
  if (env.NODE_ENV !== "test") throw new Error("Se requiere NODE_ENV=test explícito.");
}

// No mezclar el archivo con process.env ni reenviar secretos del otro perfil.
export function childEnvironment(profile: Profile, file: NodeJS.ProcessEnv, parent: NodeJS.ProcessEnv) {
  requireTest(parent);
  const env: NodeJS.ProcessEnv = { NODE_ENV: "test", TEST_RUNNER_PROFILE: profile };
  for (const key of ["SystemRoot", "WINDIR", "PATH", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE"]) {
    if (parent[key]) env[key] = parent[key];
  }
  const prefix = `TEST_${profile.toUpperCase()}`;
  for (const key of [...Object.keys(destination), `${prefix}_USER`, `${prefix}_PASSWORD`]) {
    if (file[key] !== undefined) env[key] = file[key];
  }
  connectionOptions(profile, env);
  return env;
}

export function connectionOptions(profile: Profile, env: NodeJS.ProcessEnv): pg.ClientConfig {
  requireTest(env);
  if (env.TEST_RUNNER_PROFILE !== profile) throw new Error("Usar el lanzador del perfil de prueba.");
  const other = profile === "app" ? "MIGRATOR" : "APP";
  if (Object.keys(env).some(k => /^(PG|DATABASE_URL$)/i.test(k) || k.toUpperCase().startsWith(`TEST_${other}_`))) {
    throw new Error("Entorno de conexión no aislado.");
  }
  const prefix = `TEST_${profile.toUpperCase()}`;
  const password = env[`${prefix}_PASSWORD`];
  if (Object.entries(destination).some(([k,v]) => env[k] !== v) ||
      env[`${prefix}_USER`] !== role[profile] || !password?.trim()) {
    throw new Error(`Destino o credenciales de prueba incompletos para ${profile}.`);
  }
  return { host: destination.TEST_DB_HOST, port: 5432, database: destination.TEST_DB_NAME,
    user: role[profile], password, ssl: false, connectionTimeoutMillis: 5000, options: "-c search_path=public" };
}

export async function verifyIdentity(client: Pick<pg.ClientBase, "query">, profile: Profile) {
  const { rows } = await client.query("SELECT current_database() AS db, current_user AS usr, session_user AS login");
  if (rows.length !== 1 || rows[0].db !== destination.TEST_DB_NAME ||
      rows[0].usr !== role[profile] || rows[0].login !== role[profile]) {
    throw new Error("Identidad PostgreSQL inesperada. Operación cancelada.");
  }
}

// PostgreSQL 18. Sólo operaciones de catálogo, después de validar el destino.
// Un LOGIN sin membresías directas tampoco tiene una cadena transitiva de SET ROLE.
const PROFILE_SQL = `SELECT
  r.rolcanlogin AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls) AS flags,
  NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid) AS memberships,
  d.datdba <> r.oid AND has_database_privilege(d.oid,'CONNECT') AND NOT
    has_database_privilege(d.oid,'CREATE,TEMP,CONNECT WITH GRANT OPTION') AS database_acl,
  has_schema_privilege(n.oid,'USAGE') AND has_schema_privilege(n.oid,'CREATE') = $1
    AND NOT has_schema_privilege(n.oid,'USAGE WITH GRANT OPTION,CREATE WITH GRANT OPTION')
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_namespace s WHERE s.nspowner=r.oid OR
      (s.oid<>n.oid AND has_schema_privilege(s.oid,'CREATE'))) AS schemas,
  ($1 OR NOT EXISTS (SELECT FROM pg_catalog.pg_shdepend dep WHERE dep.dbid=d.oid
    AND dep.refclassid='pg_catalog.pg_authid'::regclass AND dep.refobjid=r.oid AND dep.deptype='o')) AS ownership
  FROM pg_catalog.pg_roles r, pg_catalog.pg_database d, pg_catalog.pg_namespace n
  WHERE r.rolname=current_user AND d.datname=current_database() AND n.nspname='public'`;

// Fuera de DELETE se conceden columnas, no privilegios que se extiendan
// automáticamente a columnas futuras. Incluye WHERE, RETURNING y las guardas del seed.
function columns(verb: string, names: string) { return names.split(" ").map(c => `${verb}:${c}`); }
const read = (names: string) => columns("SELECT", names);
const insert = (names: string) => columns("INSERT", names);
const update = (names: string) => columns("UPDATE", names);
export const APP_RIGHTS: Record<string, readonly string[]> = {
  roles: read("code"), permissions: read("code"), role_permissions: [],
  users: [...read("id username password_hash full_name role_code is_active failed_login_attempts locked_until last_login_at is_demo"),
    ...insert("id username password_hash role_code is_active is_demo"),
    ...update("username role_code failed_login_attempts locked_until last_login_at"), "DELETE"],
  user_permissions: [...read("permission_code granted user_id"), ...insert("user_id permission_code granted")],
  devices: [...read("id user_id name platform is_active revoked_at"), ...insert("user_id name platform last_seen_at"),
    ...update("last_seen_at is_active revoked_at")],
  auth_sessions: [...read("id user_id device_id created_at expires_at revoked_at revoked_reason last_used_at"),
    ...insert("user_id device_id created_at expires_at"), ...update("last_used_at revoked_at revoked_reason")],
  refresh_tokens: [...read("id session_id token_hash created_at expires_at used_at revoked_at replaced_by_token_id"),
    ...insert("session_id token_hash expires_at"), ...update("used_at replaced_by_token_id revoked_at")],
  auth_audit_log: [...read("user_id"), ...insert("user_id session_id device_id event ip_address user_agent metadata"), "DELETE"],
  auth_audit_log_id_seq: ["USAGE"], pgmigrations: [], pgmigrations_id_seq: [],
  // DELETE es exclusivo de las pruebas y se usa sólo para sus fixtures identificados.
  catalog_categories: [...read("id name is_active created_at updated_at created_by"),
    ...insert("name created_by updated_by"), ...update("name is_active updated_at updated_by"), "DELETE"],
  catalog_products: [...read("id category_id code name stock_alert_threshold is_active created_at updated_at created_by"),
    ...insert("category_id code name stock_alert_threshold created_by updated_by"),
    ...update("category_id code name stock_alert_threshold is_active updated_at updated_by"), "DELETE"],
  catalog_price_versions: [...read("product_id version unit_price_cents promotions created_at created_by"),
    ...insert("product_id version unit_price_cents promotions created_by"), "DELETE"],
  inventory_movements: [
    ...read("operation_id payload_hash product_id actor_id device_id version kind reason occurred_at recorded_at reference_operation_id stock_before stock_after quantity cost_unit_10000 cost_total_cents cost_grant_id cost_grant_mode"),
    ...insert("operation_id payload_hash product_id actor_id device_id session_id version kind reason occurred_at recorded_at reference_operation_id quantity stock_before stock_after cost_unit_10000 cost_total_cents cost_grant_id cost_grant_mode ledger_format")
  ],
  inventory_cost_grants: [
    ...read("id worker_id mode granted_by granted_device_id granted_at expires_at reason"),
    ...insert("id worker_id mode granted_by granted_device_id granted_at expires_at reason")
  ],
  inventory_cost_grant_revocations: [
    ...read("grant_id revoked_by revoked_device_id revoked_at reason"),
    ...insert("grant_id revoked_by revoked_device_id revoked_at reason")
  ],
  cash_journeys: [...read("id business_date opened_at closed_at initial_cash_cents"),
    ...insert("id business_date initial_cash_cents opened_by device_id opened_at"), ...update("closed_at")],
  cash_movements: [...read("id journey_id kind amount_cents reason actor_id device_id session_id recorded_at"),
    ...insert("id journey_id kind amount_cents reason actor_id device_id session_id recorded_at")],
  cash_schedule_settings: read("id cut_times final_close_time timezone updated_at updated_by"),
  cash_cuts: [...read("id journey_id kind slot_time is_manual counted_cash_cents expected_cash_cents difference_cents justification withdrawn_cash_cents remaining_cash_cents status actor_id device_id session_id recorded_at"),
    ...insert("id journey_id kind slot_time is_manual counted_cash_cents expected_cash_cents difference_cents justification withdrawn_cash_cents remaining_cash_cents status actor_id device_id session_id recorded_at")],
  cash_closures: [...read("id journey_id counted_cash_cents expected_cash_cents expected_transfer_cents expected_other_cents difference_cents justification status actor_id device_id session_id recorded_at"),
    ...insert("id journey_id counted_cash_cents expected_cash_cents expected_transfer_cents expected_other_cents difference_cents justification status actor_id device_id session_id recorded_at")],
  finance_categories: read("id kind name is_active created_at"),
  finance_movements: [...read("id journey_id kind category_id category_name concept amount_cents method actor_id device_id session_id occurred_at recorded_at"),
    ...insert("id journey_id kind category_id category_name concept amount_cents method actor_id device_id session_id occurred_at recorded_at")],
  sale_annulment_requests: [...read("id sale_id requested_by device_id session_id reason notes status requested_at decided_by decided_at decision_notes"),
    ...insert("id sale_id requested_by device_id session_id reason notes status requested_at"),
    ...update("status decided_by decided_at decision_notes")],
  sale_returns: [...read("id sale_id request_id refund_id actor_id device_id session_id recorded_at amount_cents reason kind"),
    ...insert("id sale_id request_id refund_id actor_id device_id session_id recorded_at amount_cents reason kind")],
  sale_return_items: [...read("return_id product_id quantity sellable subtotal_cents"),
    ...insert("return_id product_id quantity sellable subtotal_cents")],
  sales: [...read("id journey_id actor_id recorded_at total_cents received_payment_id"),
    ...insert("id journey_id actor_id device_id recorded_at total_cents received_payment_id")],
  sale_items: [...read("sale_id product_id product_code product_name price_version unit_price_cents quantity subtotal_cents breakdown movement_id historical_cost"),
    ...insert("sale_id product_id product_code product_name price_version unit_price_cents quantity subtotal_cents breakdown movement_id historical_cost")],
  sale_payments: read("id sale_id journey_id actor_id recorded_at method amount_cents"),
  received_payments: [...read("id journey_id actor_id device_id session_id received_at recorded_at method amount_cents"),
    ...insert("id journey_id actor_id device_id session_id received_at recorded_at method amount_cents")],
  received_payment_refunds: [...read("id payment_id actor_id device_id session_id recorded_at amount_cents reason"),
    ...insert("id payment_id actor_id device_id session_id recorded_at amount_cents reason")],
  commercial_receipts: [...read("operation_id actor_id device_id payload_hash ack"),
    ...insert("operation_id actor_id device_id payload_hash ack")]
};

export function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

// Concede exactamente la matriz de APP_RIGHTS; no usa privilegios por defecto
// de PUBLIC ni convierte los privilegios de columna en privilegios de tabla.
export function appGrantStatements(): string[] {
  const statements: string[] = [];
  const app = quoteIdentifier(role.app);
  for (const [name, rights] of Object.entries(APP_RIGHTS)) {
    const relation = `public.${quoteIdentifier(name)}`;
    if (name.endsWith("_seq")) {
      if (rights.length) statements.push(`GRANT ${rights.join(", ")} ON SEQUENCE ${relation} TO ${app}`);
      continue;
    }
    const byVerb = new Map<string, string[]>();
    for (const right of rights) {
      if (!right.includes(":")) {
        statements.push(`GRANT ${right} ON TABLE ${relation} TO ${app}`);
        continue;
      }
      const [verb, column] = right.split(":");
      if (!verb || !column) throw new Error(`Privilegio de prueba inválido: ${right}`);
      byVerb.set(verb, [...(byVerb.get(verb) ?? []), quoteIdentifier(column)]);
    }
    for (const [verb, columns] of byVerb) {
      statements.push(`GRANT ${verb} (${columns.join(", ")}) ON TABLE ${relation} TO ${app}`);
    }
  }
  return statements;
}

const OBJECTS = `SELECT c.oid, n.nspname AS schema, c.relname AS name, c.relkind AS kind,
  pg_get_userbyid(c.relowner) AS owner FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND c.relkind IN ('r','p','v','m','f','S')`;

// has_*_privilege incluye PUBLIC; no inferir acceso efectivo de relacl/attacl.
// Un privilegio concedible cuenta como un derecho extra, incluso a nivel columna.
const APP_OBJECTS = `WITH objects AS (${OBJECTS}), suffix(s) AS (VALUES (''), (' WITH GRANT OPTION'))
  SELECT o.*, ARRAY(
    SELECT verb || s FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) verb, suffix
      WHERE o.kind <> 'S' AND has_table_privilege(o.oid,verb || s)
    UNION ALL SELECT verb || s FROM unnest(ARRAY['SELECT','UPDATE','USAGE']) verb, suffix
      WHERE o.kind = 'S' AND has_sequence_privilege(o.oid,verb || s)
    UNION ALL SELECT verb || s || ':' || a.attname FROM pg_catalog.pg_attribute a,
      unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) verb, suffix
      WHERE o.kind <> 'S' AND a.attrelid=o.oid AND a.attnum>0 AND NOT a.attisdropped
        AND has_column_privilege(o.oid,a.attnum,verb || s)
  ) AS rights FROM objects o`;

type DbObject = { schema: string; name: string; kind: string; owner: string; rights?: string[] };

export function checkObjects(objects: DbObject[], profile: Profile) {
  const seen = new Set<string>();
  for (const obj of objects) {
    if (obj.schema !== "public" || !Object.hasOwn(APP_RIGHTS, obj.name) || obj.owner !== role.migrator ||
        obj.kind !== (obj.name.endsWith("_seq") ? "S" : "r")) throw new Error("Objeto o propietario inesperado en lct_test.");
    seen.add(obj.name);
    if (profile === "app") {
      const actual = new Set(obj.rights), expected = APP_RIGHTS[obj.name];
      if (!Array.isArray(obj.rights) || actual.size !== expected.length || expected.some(p => !actual.has(p))) {
        throw new Error(`Privilegios efectivos incorrectos en public.${obj.name}. Revisar la matriz.`);
      }
    }
  }
  if (profile === "app" && seen.size !== Object.keys(APP_RIGHTS).length) throw new Error("Esquema de pruebas incompleto.");
}

export async function verifyConnection(client: Pick<pg.ClientBase, "query">, profile: Profile) {
  await verifyIdentity(client, profile);
  await verifyProfilePrivileges(client, profile);
}

// An independently authenticated disposable cluster can reuse the exact ACL checks.
export async function verifyProfilePrivileges(client: Pick<pg.ClientBase, "query">, profile: Profile) {
  const result = await client.query(PROFILE_SQL, [profile === "migrator"]);
  for (const check of ["flags", "memberships", "database_acl", "schemas", "ownership"]) {
    if (result.rows.length !== 1 || result.rows[0][check] !== true) throw new Error(`Perfil PostgreSQL no permitido: ${check}.`);
  }
  const { rows } = await client.query<DbObject>(profile === "app" ? APP_OBJECTS : OBJECTS);
  checkObjects(rows, profile);
}
