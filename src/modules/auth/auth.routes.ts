import { Router, type RequestHandler } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { parseBody } from "../../shared/http/validation.js";
import type { AuthServiceContract } from "./auth.types.js";
import { requireAuth, requirePermission } from "./auth.middleware.js";

const deviceSchema = z.object({
  deviceId: z.string().uuid().optional(),
  name: z.string().trim().max(120).optional(),
  platform: z.enum(["android", "ios", "unknown"]).optional()
});

const loginSchema = z.object({
  username: z.string().trim().min(1).max(120),
  password: z.string().min(1).max(200),
  device: deviceSchema.optional()
});

const refreshSchema = z.object({
  refreshToken: z.string().min(1).max(512)
});

const sessionParamsSchema = z.object({
  sessionId: z.string().uuid()
});

const deviceParamsSchema = z.object({
  deviceId: z.string().uuid()
});

export type AuthRouterOptions = {
  rateLimitEnabled?: boolean;
  rateLimitWindowMs?: number;
  rateLimitLimit?: number;
};

function buildLimiter(options: AuthRouterOptions): RequestHandler | null {
  if (options.rateLimitEnabled === false) {
    return null;
  }

  return rateLimit({
    windowMs: options.rateLimitWindowMs ?? 15 * 60 * 1000,
    limit: options.rateLimitLimit ?? 20,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({
        error: {
          code: "TOO_MANY_REQUESTS",
          message: "Demasiadas solicitudes. Intente nuevamente más tarde."
        }
      });
    }
  });
}

export function createAuthRouter(
  service: AuthServiceContract,
  options: AuthRouterOptions = {}
): Router {
  const router = Router();

  const loginLimiter = buildLimiter(options);
  const refreshLimiter = buildLimiter(options);
  const loginHandlers: RequestHandler[] = loginLimiter ? [loginLimiter] : [];
  const refreshHandlers: RequestHandler[] = refreshLimiter ? [refreshLimiter] : [];

  router.post("/login", ...loginHandlers, async (req, res, next) => {
    try {
      const body = parseBody(loginSchema, req.body);
      const result = await service.login({
        username: body.username,
        password: body.password,
        device: body.device,
        ipAddress: req.ip,
        userAgent: req.get("user-agent") ?? null
      });
      res.status(200).json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post("/refresh", ...refreshHandlers, async (req, res, next) => {
    try {
      const body = parseBody(refreshSchema, req.body);
      const result = await service.refresh({
        refreshToken: body.refreshToken,
        ipAddress: req.ip,
        userAgent: req.get("user-agent") ?? null
      });
      res.status(200).json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get("/me", requireAuth(service), (req, res) => {
    res.status(200).json({ user: req.auth!.user });
  });

  router.post("/logout", requireAuth(service), async (req, res, next) => {
    try {
      const auth = req.auth!;
      await service.logout(auth.user.id, auth.sessionId, req.ip, req.get("user-agent") ?? null);
      res.status(204).send();
    } catch (error) {
      next(error);
    }
  });

  router.get("/sessions", requireAuth(service), async (req, res, next) => {
    try {
      const auth = req.auth!;
      const sessions = await service.listSessions(auth.user.id, auth.sessionId);
      res.status(200).json({ sessions });
    } catch (error) {
      next(error);
    }
  });

  router.post("/sessions/:sessionId/revoke", requireAuth(service), async (req, res, next) => {
    try {
      const auth = req.auth!;
      const params = parseBody(sessionParamsSchema, req.params);
      await service.revokeOwnSession(auth.user.id, params.sessionId);
      res.status(204).send();
    } catch (error) {
      next(error);
    }
  });

  router.post(
    "/devices/:deviceId/revoke",
    requireAuth(service),
    requirePermission("devices.manage"),
    async (req, res, next) => {
      try {
        const params = parseBody(deviceParamsSchema, req.params);
        await service.revokeDevice(params.deviceId);
        res.status(204).send();
      } catch (error) {
        next(error);
      }
    }
  );

  return router;
}

export function createAuthPlaceholderRouter(): Router {
  const router = Router();
  router.use((_req, res) => {
    res.status(501).json({
      error: {
        code: "NOT_IMPLEMENTED",
        message: "Autenticación aún no implementada"
      }
    });
  });
  return router;
}
