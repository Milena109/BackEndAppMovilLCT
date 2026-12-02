import type { NextFunction, Request, RequestHandler, Response } from "express";
import { ApiError } from "../../shared/http/errors.js";
import type { Permission } from "../permissions/permissions.constants.js";
import type { AccessTokenPayload, AuthenticatedUser, AuthServiceContract } from "./auth.types.js";

declare global {
  namespace Express {
    interface Request {
      auth?: { user: AuthenticatedUser; sessionId: string };
    }
  }
}

export function requireAuth(service: AuthServiceContract): RequestHandler {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const header = req.header("authorization");
    if (!header) {
      next(ApiError.unauthorized("MISSING_TOKEN", "Token de acceso requerido"));
      return;
    }

    const [scheme, token] = header.split(" ");
    if (!scheme || scheme.toLowerCase() !== "bearer" || !token) {
      next(ApiError.unauthorized("INVALID_TOKEN", "Encabezado de autorización inválido"));
      return;
    }

    let claims: AccessTokenPayload;
    try {
      claims = service.verifyAccessToken(token);
    } catch {
      next(ApiError.unauthorized("INVALID_TOKEN", "Token de acceso inválido o expirado"));
      return;
    }
    const user = await service.getCurrentUser(claims.sub, claims.sid);
    req.auth = { user, sessionId: claims.sid };
    next();
  };
}

export function requirePermission(permission: Permission): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.auth) {
      throw ApiError.unauthorized("MISSING_TOKEN", "Token de acceso requerido");
    }
    if (!req.auth.user.permissions.includes(permission)) {
      throw ApiError.forbidden("FORBIDDEN", "No tiene permiso para esta operación");
    }
    next();
  };
}
