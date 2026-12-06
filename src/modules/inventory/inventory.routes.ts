import { Router, type Request } from "express";
import { ApiError } from "../../shared/http/errors.js";
import { parseBody } from "../../shared/http/validation.js";
import { requireAuth, requirePermission } from "../auth/auth.middleware.js";
import type { AuthServiceContract } from "../auth/auth.types.js";
import { completionSchema, grantSchema, historyQuery, id, listQuery, movementSchema, operationId,
  revokeGrantSchema, stockQuery } from "./inventory.schemas.js";
import { has } from "./inventory.service.js";
import type { InventoryRepository } from "./postgres-inventory.repository.js";

function visibility(req: Request, includeInactive: boolean) {
  const { user } = req.auth!;
  if (includeInactive && (user.role !== "admin" || !has(user, "products.manage"))) {
    throw ApiError.forbidden("FORBIDDEN", "No tiene permiso para consultar productos desactivados");
  }
  return { includeInactive, canReadCost: has(user, "inventory.cost.read") };
}

export function createInventoryRouter(auth: AuthServiceContract, repository: InventoryRepository) {
  const router = Router();
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  router.use(requireAuth(auth));
  const read = requirePermission("inventory.read");
  const productId = (req: Request) => parseBody(id, req.params.productId);
  router.get("/products", read, async (req, res) => {
    const query = parseBody(listQuery, req.query);
    res.json(await repository.list({ ...query, ...visibility(req, query.includeInactive) }));
  });
  router.get("/products/:productId", read, async (req, res) => {
    const { includeInactive } = parseBody(stockQuery, req.query);
    res.json(await repository.get(productId(req), visibility(req, includeInactive)));
  });
  router.get("/products/:productId/movements", read, async (req, res) => {
    const query = parseBody(historyQuery, req.query);
    const { user } = req.auth!;
    const actorId = user.role === "admin" && has(user, "audit.read") ? null : user.id;
    res.json(await repository.history(productId(req), { ...query, ...visibility(req, query.includeInactive), actorId }));
  });
  router.post("/products/:productId/movements", async (req, res) => {
    const product = productId(req);
    const input = parseBody(movementSchema, req.body);
    const actor = req.auth!;
    const result = await repository.record(product, input, actor);
    res.status(result.replay ? 200 : 201).json(result.ack);
  });
  router.post("/products/:productId/movements/:entryOperationId/cost-completion", async (req, res) => {
    const input = parseBody(completionSchema, req.body);
    const result = await repository.record(productId(req), { ...input, kind: "costCompletion",
      referenceOperationId: parseBody(operationId, req.params.entryOperationId) }, req.auth!);
    res.status(result.replay ? 200 : 201).json(result.ack);
  });
  router.get("/acks/:operationId", async (req, res) => {
    res.json(await repository.lookupAck(parseBody(operationId, req.params.operationId), req.auth!));
  });
  router.get("/cost-grants/me", async (req, res) => {
    res.json(await repository.grants.mine(req.auth!));
  });
  router.get("/workers/:workerId/cost-grants", async (req, res) => {
    res.json(await repository.grants.list(parseBody(id, req.params.workerId), req.auth!));
  });
  router.post("/workers/:workerId/cost-grants", async (req, res) => {
    res.status(201).json(await repository.grants.create(parseBody(id, req.params.workerId), parseBody(grantSchema, req.body), req.auth!));
  });
  router.post("/workers/:workerId/cost-grants/:grantId/revoke", async (req, res) => {
    res.json(await repository.grants.revoke(parseBody(id, req.params.workerId), parseBody(operationId, req.params.grantId),
      parseBody(revokeGrantSchema, req.body).reason, req.auth!));
  });
  return router;
}
