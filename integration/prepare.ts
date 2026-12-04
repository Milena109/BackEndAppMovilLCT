import pg from "pg";
import {
  appGrantStatements,
  connectionOptions,
  quoteIdentifier,
  role,
  verifyConnection
} from "./config.js";

const catalog = [
  ["admin", "Administrador"],
  ["worker", "Trabajador"]
] as const;

const client = new pg.Client(connectionOptions("migrator", process.env));
try {
  await client.connect();
  await verifyConnection(client, "migrator");
  await client.query("BEGIN");
  try {
    for (const [code, name] of catalog) {
      await client.query(
        `INSERT INTO public.roles (code, name) VALUES ($1, $2)
         ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name`,
        [code, name]
      );
    }
    await client.query(
      `INSERT INTO public.permissions (code, description) VALUES ('reports.general', 'Consultar reportes generales')
       ON CONFLICT (code) DO UPDATE SET description = EXCLUDED.description`
    );

    // El runner es la única vía que concede privilegios a la app. Revocar
    // primero evita que una ejecución previa deje derechos adicionales.
    const app = quoteIdentifier(role.app);
    await client.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${app}`);
    await client.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${app}`);
    for (const statement of appGrantStatements()) {
      await client.query(statement);
    }
    await client.query("COMMIT");
    console.info("Catálogo y privilegios de prueba preparados.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
} catch {
  console.error("No se prepararon catálogo y privilegios de lct_test. Revisar migración e identidad.");
  process.exitCode = 1;
} finally {
  await client.end();
}
