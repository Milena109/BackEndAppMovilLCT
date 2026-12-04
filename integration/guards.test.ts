import { expect, it, vi } from "vitest";
import {
  APP_RIGHTS,
  appGrantStatements,
  checkObjects,
  childEnvironment,
  connectionOptions,
  verifyIdentity
} from "./config.js";

// Entradas ficticias en memoria. No importar pg, crear pools ni leer ficheros privados.
const file = { TEST_DB_HOST: "127.0.0.1", TEST_DB_PORT: "5432", TEST_DB_NAME: "lct_test",
  TEST_APP_USER: "lct_test_app", TEST_MIGRATOR_USER: "lct_test_migrator",
  TEST_APP_PASSWORD: "fixture-app", TEST_MIGRATOR_PASSWORD: "fixture-migrator" };
const parent = { NODE_ENV: "test", PGHOST: "ignorado", PGPASSWORD: "ignorado", JWT_ACCESS_SECRET: "ignorado" };

it.each([undefined, "", "development", "production"])("exige test explícito (%s)", nodeEnv => {
  expect(() => childEnvironment("app", file, { NODE_ENV: nodeEnv })).toThrow(/NODE_ENV/);
});

it.each([ ["TEST_DB_HOST", "localhost"], ["TEST_DB_PORT", ""], ["TEST_DB_NAME", "lct_dev"],
  ["TEST_APP_USER", file.TEST_MIGRATOR_USER], ["TEST_APP_PASSWORD", " "] ])("rechaza %s incorrecto sin fallback", (key, value) => {
  expect(() => childEnvironment("app", { ...file, [key]: value }, { ...parent, [key]: file[key as keyof typeof file] })).toThrow();
});

it.each(["app", "migrator"] as const)("entrega solo las claves del perfil %s", profile => {
  const env = childEnvironment(profile, file, parent);
  const other = profile === "app" ? "TEST_MIGRATOR_PASSWORD" : "TEST_APP_PASSWORD";
  expect(env[other]).toBeUndefined();
  expect(env.PGPASSWORD).toBeUndefined();
  expect(env.JWT_ACCESS_SECRET).toBeUndefined();
  expect(connectionOptions(profile, env).user).toBe(file[`TEST_${profile === "app" ? "APP" : "MIGRATOR"}_USER`]);
  for (const key of [other, "PGOPTIONS", "DATABASE_URL"]) {
    expect(() => connectionOptions(profile, { ...env, [key]: "inesperado" })).toThrow();
  }
});

it.each(["db", "usr", "login"])("aborta si difiere %s en la conexión efectiva", async field => {
  const row = { db: "lct_test", usr: "lct_test_migrator", login: "lct_test_migrator" };
  const client = { query: vi.fn().mockResolvedValue({ rows: [{ ...row, [field]: "distinto" }] }) };
  await expect(verifyIdentity(client, "migrator")).rejects.toThrow(/Identidad/);
  expect(client.query).toHaveBeenCalledTimes(1);
});

const objects = () => Object.entries(APP_RIGHTS).map(([name, rights]) => ({
  schema: "public", name, kind: name.endsWith("_seq") ? "S" : "r",
  owner: "lct_test_migrator", rights: [...rights]
}));

it("acepta la matriz exacta y rechaza privilegios u objetos adicionales", () => {
  expect(() => checkObjects(objects(), "app")).not.toThrow();
  const extra = objects().map(object => object.name === "pgmigrations"
    ? { ...object, rights: ["SELECT"] } : object);
  expect(() => checkObjects(extra, "app")).toThrow(/Privilegios/);
  expect(() => checkObjects(objects().filter(object => object.name !== "users"), "app")).toThrow(/incompleto/);
  const foreign = objects().map(object => object.name === "roles"
    ? { ...object, owner: "lct_test_app" } : object);
  expect(() => checkObjects(foreign, "app")).toThrow(/propietario/);
  const view = objects().map(object => object.name === "devices"
    ? { ...object, kind: "v" } : object);
  expect(() => checkObjects(view, "app")).toThrow(/Objeto/);
});

it("concede columnas y secuencias exactas, nunca tablas completas", () => {
  const grants = appGrantStatements().join("\n");
  expect(grants).toContain('GRANT SELECT ("code") ON TABLE public."roles" TO "lct_test_app"');
  expect(grants).not.toContain('GRANT SELECT ON TABLE public."roles"');
  expect(grants).toContain('GRANT USAGE ON SEQUENCE public."auth_audit_log_id_seq" TO "lct_test_app"');
  expect(grants).not.toContain('public."pgmigrations" TO "lct_test_app"');
});
