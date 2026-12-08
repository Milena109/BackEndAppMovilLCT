import { Router } from "express";
import { parseBody } from "../../shared/http/validation.js";
import { requireAuth, requirePermission } from "../auth/auth.middleware.js";
import type { AuthServiceContract } from "../auth/auth.types.js";
import { financeCategoriesQuery, financeHistoryQuery, financeMovementSchema } from "./finance.schemas.js";
import type { FinanceRepository } from "./postgres-finance.repository.js";

export function createFinanceRouter(auth: AuthServiceContract, repository: FinanceRepository) {
  const router = Router();
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  const authenticate = requireAuth(auth);

  router.get("/categories", authenticate, async (req, res) => {
    res.json(await repository.categories(parseBody(financeCategoriesQuery, req.query)));
  });
  router.post("/movements", authenticate, async (req, res) => {
    const result = await repository.movement(parseBody(financeMovementSchema, req.body), req.auth!);
    res.status(result.replay ? 200 : 201).json(result.ack);
  });
  router.get("/movements", authenticate, requirePermission("cash.read.jornada"), async (req, res) => {
    res.json(await repository.history(parseBody(financeHistoryQuery, req.query), req.auth!));
  });
  return router;
}
