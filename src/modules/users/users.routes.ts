import { Router } from "express";

export function createUsersRouter(): Router {
  const router = Router();

  router.get("/", (_req, res) => {
    res.status(501).json({
      error: {
        code: "NOT_IMPLEMENTED",
        message: "Módulo de usuarios aún no implementado"
      }
    });
  });

  return router;
}
