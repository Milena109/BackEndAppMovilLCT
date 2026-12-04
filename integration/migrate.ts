import { fileURLToPath } from "node:url";
import pg from "pg";
import { runner } from "node-pg-migrate";
import { connectionOptions, verifyConnection } from "./config.js";

const client = new pg.Client(connectionOptions("migrator", process.env));
try {
  await client.connect();
  await verifyConnection(client, "migrator");
  const applied = await runner({ dbClient: client, direction: "up", schema: "public",
    dir: fileURLToPath(new URL("../migrations/", import.meta.url)), migrationsTable: "pgmigrations",
    checkOrder: true, singleTransaction: true, log: () => {} });
  console.info(`Migraciones de prueba aplicadas: ${applied.length}`);
} catch {
  console.error("No se completó la migración de lct_test. Revisar identidad, privilegios e historial.");
  process.exitCode = 1;
} finally {
  await client.end();
}
