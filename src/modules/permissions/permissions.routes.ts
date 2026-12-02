import { Router } from "express";

export function createPermissionsRouter(): Router {
  const router = Router();

  router.get("/", (_req, res) => {
    res.status(501).json({
      error: {
        code: "NOT_IMPLEMENTED",
        message: "Módulo de permisos aún no implementado"
      }
    });
  });

  return router;
}
