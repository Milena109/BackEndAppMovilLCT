import express, { type Express } from "express";
import type { DatabaseChecker } from "./config/database.js";
import { createAuthRouter } from "./modules/auth/auth.routes.js";
import { createHealthRouter } from "./modules/health/health.routes.js";
import { createPermissionsRouter } from "./modules/permissions/permissions.routes.js";
import { createUsersRouter } from "./modules/users/users.routes.js";
import { errorHandler } from "./shared/http/error-handler.js";
import { notFoundHandler } from "./shared/http/not-found.js";

export type AppDependencies = {
  checkDatabase: DatabaseChecker;
};

export function createApp({ checkDatabase }: AppDependencies): Express {
  const app = express();

  app.disable("x-powered-by");
  app.use(express.json({ limit: "100kb" }));

  app.use(createHealthRouter(checkDatabase));
  app.use("/api/auth", createAuthRouter());
  app.use("/api/users", createUsersRouter());
  app.use("/api/permissions", createPermissionsRouter());

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
