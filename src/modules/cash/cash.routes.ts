import { Router } from "express";
import { parseBody } from "../../shared/http/validation.js";
import { requireAuth, requirePermission } from "../auth/auth.middleware.js";
import type { AuthServiceContract } from "../auth/auth.types.js";
import { id } from "../inventory/inventory.schemas.js";
import { cashCloseSchema, cashCutSchema, cashHistoryQuery, cashMovementSchema } from "./cash.schemas.js";
import type { CashRepository } from "./postgres-cash.repository.js";

export function createCashRouter(auth: AuthServiceContract, repository: CashRepository) {
  const router = Router();
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  const authenticate = requireAuth(auth);

  router.get("/journeys", authenticate, requirePermission("cash.read.jornada"), async (req, res) => {
    res.json(await repository.history(parseBody(cashHistoryQuery, req.query)));
  });
  router.get("/journeys/:journeyId/summary", authenticate, requirePermission("cash.read.jornada"), async (req, res) => {
    res.json(await repository.summary(parseBody(id, req.params.journeyId)));
  });
  router.post("/journeys/:journeyId/movements", authenticate, requirePermission("cash.close"), async (req, res) => {
    const result = await repository.movement(parseBody(id, req.params.journeyId),
      parseBody(cashMovementSchema, req.body), req.auth!);
    res.status(result.replay ? 200 : 201).json(result.ack);
  });
  router.post("/journeys/:journeyId/cuts", authenticate, requirePermission("cash.close"), async (req, res) => {
    const result = await repository.cut(parseBody(id, req.params.journeyId),
      parseBody(cashCutSchema, req.body), req.auth!);
    res.status(result.replay ? 200 : 201).json(result.ack);
  });
  router.post("/journeys/:journeyId/close", authenticate, requirePermission("cash.close"), async (req, res) => {
    const result = await repository.close(parseBody(id, req.params.journeyId),
      parseBody(cashCloseSchema, req.body), req.auth!);
    res.status(result.replay ? 200 : 201).json(result.ack);
  });
  return router;
}
