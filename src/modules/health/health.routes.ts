import { Router } from "express";
import type { DatabaseChecker } from "../../config/database.js";

export function createHealthRouter(checkDatabase: DatabaseChecker): Router {
  const router = Router();

  router.get("/health", async (_req, res) => {
    let databaseUp = false;

    try {
      databaseUp = await checkDatabase();
    } catch {
      databaseUp = false;
    }

    if (databaseUp) {
      res.status(200).json({
        status: "ok",
        checks: {
          database: "up"
        }
      });
      return;
    }

    res.status(503).json({
      status: "degraded",
      checks: {
        database: "down"
      }
    });
  });

  return router;
}
