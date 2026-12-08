import express, { type Express } from "express";
import type { DatabaseChecker } from "./config/database.js";
import {
  createAuthPlaceholderRouter,
  createAuthRouter
} from "./modules/auth/auth.routes.js";
import type { AuthServiceContract } from "./modules/auth/auth.types.js";
import { createCatalogRouter } from "./modules/catalog/catalog.routes.js";
import type { CatalogRepository } from "./modules/catalog/catalog.types.js";
import { createCashRouter } from "./modules/cash/cash.routes.js";
import type { CashRepository } from "./modules/cash/postgres-cash.repository.js";
import { createFinanceRouter } from "./modules/finance/finance.routes.js";
import type { FinanceRepository } from "./modules/finance/postgres-finance.repository.js";
import { createHealthRouter } from "./modules/health/health.routes.js";
import { createInventoryRouter } from "./modules/inventory/inventory.routes.js";
import type { InventoryRepository } from "./modules/inventory/postgres-inventory.repository.js";
import { createPermissionsRouter } from "./modules/permissions/permissions.routes.js";
import type { SalesRepository } from "./modules/sales/postgres-sales.repository.js";
import { createSalesRouter } from "./modules/sales/sales.routes.js";
import { createUsersRouter } from "./modules/users/users.routes.js";
import { errorHandler } from "./shared/http/error-handler.js";
import { notFoundHandler } from "./shared/http/not-found.js";

export type AppDependencies = {
  checkDatabase: DatabaseChecker;
  authService?: AuthServiceContract;
  catalogRepository?: CatalogRepository;
  inventoryRepository?: InventoryRepository;
  salesRepository?: SalesRepository;
  cashRepository?: CashRepository;
  financeRepository?: FinanceRepository;
};

export function createApp({ checkDatabase, authService, catalogRepository, inventoryRepository, salesRepository,
  cashRepository, financeRepository }: AppDependencies): Express {
  const app = express();

  app.disable("x-powered-by");
  app.use(express.json({ limit: "100kb" }));

  app.use(createHealthRouter(checkDatabase));
  app.use(
    "/api/v1/auth",
    authService ? createAuthRouter(authService) : createAuthPlaceholderRouter()
  );
  app.use("/api/users", createUsersRouter());
  app.use("/api/permissions", createPermissionsRouter());
  if (authService && catalogRepository) {
    app.use("/api/v1/catalog", createCatalogRouter(authService, catalogRepository));
  }
  if (authService && inventoryRepository) {
    app.use("/api/v1/inventory", createInventoryRouter(authService, inventoryRepository));
  }
  if (authService && salesRepository) {
    app.use("/api/v1", createSalesRouter(authService, salesRepository));
  }
  if (authService && cashRepository) {
    app.use("/api/v1/cash", createCashRouter(authService, cashRepository));
  }
  if (authService && financeRepository) {
    app.use("/api/v1/finance", createFinanceRouter(authService, financeRepository));
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
