import { Router, type Request, type RequestHandler } from "express";
import { ApiError } from "../../shared/http/errors.js";
import { parseBody } from "../../shared/http/validation.js";
import { requireAuth, requirePermission } from "../auth/auth.middleware.js";
import type { AuthServiceContract } from "../auth/auth.types.js";
import {
  createCategorySchema, createProductSchema, historySchema, idSchema, listProductsSchema, listSchema,
  previewSchema, publishSchema, updateCategorySchema, updateProductSchema, visibilitySchema
} from "./catalog.schemas.js";
import { CatalogService } from "./catalog.service.js";
import type { CatalogRepository } from "./catalog.types.js";

function requireAdmin(req: Request) {
  if (req.auth?.user.role !== "admin") throw ApiError.forbidden("FORBIDDEN", "Operación exclusiva de administrador");
}
const adminOnly: RequestHandler = (req, _res, next) => { requireAdmin(req); next(); };
const manage = [adminOnly, requirePermission("products.manage")];
const read = requirePermission("products.read");
const id = (req: Request) => parseBody(idSchema, req.params.id);
const actor = (req: Request) => req.auth!.user.id;
function visible<T extends { includeInactive: boolean }>(req: Request, options: T) {
  if (options.includeInactive) {
    requireAdmin(req);
    if (!req.auth!.user.permissions.includes("products.manage")) {
      throw ApiError.forbidden("FORBIDDEN", "No tiene permiso para esta operación");
    }
  }
  return options;
}

export function createCatalogRouter(auth: AuthServiceContract, repository: CatalogRepository) {
  const service = new CatalogService(repository);
  const router = Router();
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  router.use(requireAuth(auth));

  router.get("/categories", read, async (req, res) => {
    res.json(await service.categories(visible(req, parseBody(listSchema, req.query))));
  });
  router.get("/categories/:id", read, async (req, res) => {
    res.json(await service.category(id(req), visible(req, parseBody(visibilitySchema, req.query)).includeInactive));
  });
  router.post("/categories", ...manage, async (req, res) => {
    res.status(201).json(await repository.createCategory(parseBody(createCategorySchema, req.body).name, actor(req)));
  });
  router.patch("/categories/:id", ...manage, async (req, res) => {
    res.json(await repository.updateCategory(id(req), parseBody(updateCategorySchema, req.body), actor(req)));
  });

  router.get("/products", read, async (req, res) => {
    res.json(await service.products(visible(req, parseBody(listProductsSchema, req.query))));
  });
  router.get("/products/:id", read, async (req, res) => {
    res.json(await service.product(id(req), visible(req, parseBody(visibilitySchema, req.query)).includeInactive));
  });
  router.post("/products", ...manage, async (req, res) => {
    res.status(201).json(await repository.createProduct(parseBody(createProductSchema, req.body), actor(req)));
  });
  router.patch("/products/:id", ...manage, async (req, res) => {
    res.json(await repository.updateProduct(id(req), parseBody(updateProductSchema, req.body), actor(req)));
  });
  router.get("/products/:id/price-versions", ...manage, async (req, res) => {
    res.json(await service.history(id(req), parseBody(historySchema, req.query)));
  });
  router.post("/products/:id/price-versions", ...manage, async (req, res) => {
    res.status(201).json(await repository.publishPricing(id(req), parseBody(publishSchema, req.body), actor(req)));
  });
  router.post("/products/:id/price-preview", read, async (req, res) => {
    res.json(await service.preview(id(req), parseBody(previewSchema, req.body).quantity));
  });
  return router;
}
