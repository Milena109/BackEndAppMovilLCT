import { Router } from "express";

export function createAuthRouter(): Router {
  const router = Router();

  router.post("/login", (_req, res) => {
    res.status(501).json({
      error: {
        code: "NOT_IMPLEMENTED",
        message: "Autenticación aún no implementada"
      }
    });
  });

  return router;
}
