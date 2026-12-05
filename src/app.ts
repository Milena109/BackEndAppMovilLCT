import express, { type Express } from "express";
import type { DatabaseChecker } from "./config/database.js";
import {
  createAuthPlaceholderRouter,
  createAuthRouter
} from "./modules/auth/auth.routes.js";
import type { AuthServiceContract } from "./modules/auth/auth.types.js";
import { createCatalogRouter } from "./modules/catalog/catalog.routes.js";
import type { CatalogRepository } from "./modules/catalog/catalog.types.js";
import { createHealthRouter } from "./modules/health/health.routes.js";
import { createPermissionsRouter } from "./modules/permissions/permissions.routes.js";
import { createUsersRouter } from "./modules/users/users.routes.js";
import { errorHandler } from "./shared/http/error-handler.js";
import { notFoundHandler } from "./shared/http/not-found.js";

export type AppDependencies = {
  checkDatabase: DatabaseChecker;
  authService?: AuthServiceContract;
  catalogRepository?: CatalogRepository;
};

export function createApp({ checkDatabase, authService, catalogRepository }: AppDependencies): Express {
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

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
