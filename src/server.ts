import { createServer } from "node:http";
import { createApp } from "./app.js";
import { closeDatabase, createDatabaseChecker, createDatabasePool } from "./config/database.js";
import { env } from "./config/env.js";

const pool = createDatabasePool(env);
const checkDatabase = createDatabaseChecker(pool);
const app = createApp({ checkDatabase });
const server = createServer(app);

if (env.PGPASSWORD === "") {
  console.warn(
    "PGPASSWORD está vacío. /health responderá 503 hasta completar .env localmente."
  );
}

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.info(`Cierre iniciado por ${signal}.`);

  server.close(async () => {
    await closeDatabase(pool);
    process.exit(0);
  });

  setTimeout(() => {
    process.exit(1);
  }, 10_000).unref();
}

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});
process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});

server.listen(3000, "127.0.0.1", () => {
  console.info("Servidor escuchando en http://127.0.0.1:3000");
});
