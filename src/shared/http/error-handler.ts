import type { NextFunction, Request, Response } from "express";
import { isApiError } from "./errors.js";

export function errorHandler(
  error: unknown,
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  if (res.headersSent) {
    next(error);
    return;
  }

  if (isApiError(error)) {
    res.status(error.status).json({
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {})
      }
    });
    return;
  }

  // Errores de cliente generados por middleware (por ejemplo, JSON mal formado).
  const clientError = error as { status?: unknown };
  if (
    typeof clientError?.status === "number" &&
    clientError.status >= 400 &&
    clientError.status < 500
  ) {
    res.status(clientError.status).json({
      error: {
        code: "BAD_REQUEST",
        message: "Solicitud inválida"
      }
    });
    return;
  }

  res.status(500).json({
    error: {
      code: "INTERNAL_SERVER_ERROR",
      message: "Error interno del servidor"
    }
  });
}
