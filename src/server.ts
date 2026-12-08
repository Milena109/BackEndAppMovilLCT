import { createServer } from "node:http";
import { createApp } from "./app.js";
import { closeDatabase, createDatabaseChecker, createDatabasePool } from "./config/database.js";
import { env } from "./config/env.js";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  LOCK_MINUTES,
  MAX_FAILED_LOGIN_ATTEMPTS,
  REFRESH_TOKEN_TTL_DAYS
} from "./modules/auth/auth.constants.js";
import { AuthService } from "./modules/auth/auth.service.js";
import { PostgresAuthRepository } from "./modules/auth/postgres-auth.repository.js";
import { PostgresCatalogRepository } from "./modules/catalog/postgres-catalog.repository.js";
import { PostgresCashRepository } from "./modules/cash/postgres-cash.repository.js";
import { PostgresFinanceRepository } from "./modules/finance/postgres-finance.repository.js";
import { PostgresInventoryRepository } from "./modules/inventory/postgres-inventory.repository.js";
import { PostgresSalesRepository } from "./modules/sales/postgres-sales.repository.js";

const pool = createDatabasePool(env);
const checkDatabase = createDatabaseChecker(pool);
const authRepository = new PostgresAuthRepository(pool);
const authService = new AuthService({
  repository: authRepository,
  config: {
    accessSecret: env.JWT_ACCESS_SECRET,
    accessTtlSeconds: ACCESS_TOKEN_TTL_SECONDS,
    refreshTtlDays: REFRESH_TOKEN_TTL_DAYS,
    maxFailedAttempts: MAX_FAILED_LOGIN_ATTEMPTS,
    lockMinutes: LOCK_MINUTES,
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE
  }
});
const app = createApp({ checkDatabase, authService, catalogRepository: new PostgresCatalogRepository(pool),
  inventoryRepository: new PostgresInventoryRepository(pool), salesRepository: new PostgresSalesRepository(pool),
  cashRepository: new PostgresCashRepository(pool), financeRepository: new PostgresFinanceRepository(pool) });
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

server.listen(3000, env.HOST, () => {
  console.info(`Servidor escuchando en http://${env.HOST}:3000`);
});
