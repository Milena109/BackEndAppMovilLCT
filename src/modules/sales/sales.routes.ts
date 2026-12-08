import { Router, type Request } from "express";
import { ApiError } from "../../shared/http/errors.js";
import { parseBody } from "../../shared/http/validation.js";
import { requireAuth, requirePermission } from "../auth/auth.middleware.js";
import type { AuthServiceContract } from "../auth/auth.types.js";
import { id, operationId } from "../inventory/inventory.schemas.js";
import { has } from "../inventory/inventory.service.js";
import type { SalesRepository } from "./postgres-sales.repository.js";
import { annulmentApprovalSchema, annulmentDecisionSchema, annulmentQuery, annulmentRequestSchema, historyQuery, openSchema, quoteSchema, receivePaymentSchema, refundSchema, saleReturnSchema, saleSchema } from "./sales.schemas.js";

function readScope(req: Request) {
  const { user } = req.auth!;
  if (has(user, "sales.read.all")) return null;
  if (has(user, "sales.read.own")) return user.id;
  throw ApiError.forbidden("FORBIDDEN", "No tiene permiso para consultar ventas");
}

export function createSalesRouter(auth: AuthServiceContract, repository: SalesRepository) {
  const router = Router();
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  const authenticate = requireAuth(auth);
  // No router-wide auth on /api/v1: other modules own their middleware and router fall-through.
  const writeSale = requirePermission("sales.create");
  router.post("/sales/quote", authenticate, writeSale, requirePermission("products.read"), async (req, res) => {
    res.json(await repository.quote(parseBody(quoteSchema, req.body)));
  });
  router.post("/sales", authenticate, writeSale, async (req, res) => {
    const result = await repository.create(parseBody(saleSchema, req.body), req.auth!);
    res.status(result.replay ? 200 : 201).json(result.ack);
  });
  router.post("/sales/payments", authenticate, writeSale, async (req, res) => {
    const result = await repository.receivePayment(parseBody(receivePaymentSchema, req.body), req.auth!);
    res.status(result.replay ? 200 : 201).json(result.ack);
  });
  router.get("/sales/payments", authenticate, async (req, res) => {
    res.json(await repository.paymentHistory(parseBody(historyQuery, req.query), readScope(req), req.auth!));
  });
  router.get("/sales/payments/:paymentId", authenticate, async (req, res) => {
    res.json(await repository.paymentDetail(parseBody(operationId, req.params.paymentId), readScope(req), req.auth!));
  });
  router.post("/sales/payments/:paymentId/refunds", authenticate, requirePermission("sales.payments.refund"), async (req, res) => {
    if (req.auth!.user.role !== "admin") throw ApiError.forbidden("FORBIDDEN", "Solo un administrador puede registrar devoluciones");
    const result = await repository.refundPayment(parseBody(operationId, req.params.paymentId), parseBody(refundSchema, req.body), req.auth!);
    res.status(result.replay ? 200 : 201).json(result.ack);
  });
  router.get("/sales/annulment-requests", authenticate, async (req, res) => {
    res.json(await repository.annulmentRequests(parseBody(annulmentQuery, req.query), req.auth!));
  });
  router.post("/sales/:saleId/annulment-requests", authenticate, requirePermission("cancellations.request"),
    async (req, res) => {
      const result = await repository.requestAnnulment(parseBody(id, req.params.saleId),
        parseBody(annulmentRequestSchema, req.body), req.auth!);
      res.status(result.replay ? 200 : 201).json(result.ack);
    });
  router.post("/sales/annulment-requests/:requestId/approve", authenticate,
    requirePermission("cancellations.authorize"), async (req, res) => {
      const result = await repository.decideAnnulment(parseBody(id, req.params.requestId),
        { action: "approve", ...parseBody(annulmentApprovalSchema, req.body) }, req.auth!);
      res.status(result.replay ? 200 : 201).json(result.ack);
    });
  router.post("/sales/annulment-requests/:requestId/reject", authenticate,
    requirePermission("cancellations.authorize"), async (req, res) => {
      const result = await repository.decideAnnulment(parseBody(id, req.params.requestId),
        { action: "reject", ...parseBody(annulmentDecisionSchema, req.body) }, req.auth!);
      res.status(result.replay ? 200 : 201).json(result.ack);
    });
  router.post("/sales/:saleId/returns", authenticate, requirePermission("cancellations.authorize"),
    async (req, res) => {
      const result = await repository.returnSale(parseBody(id, req.params.saleId),
        parseBody(saleReturnSchema, req.body), req.auth!);
      res.status(result.replay ? 200 : 201).json(result.ack);
    });
  router.get("/sales", authenticate, async (req, res) => {
    const scope = readScope(req);
    res.json(await repository.history(parseBody(historyQuery, req.query), scope));
  });
  router.get("/sales/:saleId", authenticate, async (req, res) => {
    const scope = readScope(req);
    res.json(await repository.detail(parseBody(id, req.params.saleId), scope, has(req.auth!.user, "inventory.cost.read")));
  });
  router.get("/cash/journeys/current", authenticate, requirePermission("cash.read.jornada"), async (_req, res) => {
    res.json(await repository.currentJourney());
  });
  router.post("/cash/journeys", authenticate, requirePermission("cash.open"), async (req, res) => {
    const result = await repository.open(parseBody(openSchema, req.body), req.auth!);
    res.status(result.replay ? 200 : 201).json(result.ack);
  });
  router.get("/commercial/acks/:operationId", authenticate, async (req, res) => {
    res.json(await repository.lookupAck(parseBody(operationId, req.params.operationId), req.auth!));
  });
  return router;
}
