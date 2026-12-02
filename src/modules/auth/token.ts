import { createHash, randomBytes } from "node:crypto";
import jwt from "jsonwebtoken";
import type { AccessTokenPayload, AuthConfig } from "./auth.types.js";
import { REFRESH_TOKEN_BYTES } from "./auth.constants.js";
import { isRole } from "../permissions/permissions.constants.js";

export function generateRefreshToken(): string {
  return randomBytes(REFRESH_TOKEN_BYTES).toString("base64url");
}

/**
 * Los Refresh Tokens se guardan solo como hash SHA-256 (alta entropía), nunca
 * en claro, de modo que una fuga de la tabla no expone tokens utilizables.
 */
export function hashRefreshToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function signAccessToken(payload: AccessTokenPayload, config: AuthConfig): string {
  return jwt.sign(
    {
      sub: payload.sub,
      sid: payload.sid,
      role: payload.role,
      username: payload.username,
      typ: payload.typ
    },
    config.accessSecret,
    {
      algorithm: "HS256",
      expiresIn: config.accessTtlSeconds,
      issuer: config.issuer,
      audience: config.audience
    }
  );
}

export function verifyAccessToken(token: string, config: AuthConfig): AccessTokenPayload {
  const decoded = jwt.verify(token, config.accessSecret, {
    algorithms: ["HS256"],
    issuer: config.issuer,
    audience: config.audience
  });

  if (
    typeof decoded === "string" ||
    decoded === null ||
    typeof decoded !== "object" ||
    decoded.typ !== "access" ||
    typeof decoded.sub !== "string" ||
    typeof decoded.sid !== "string" ||
    typeof decoded.username !== "string" ||
    typeof decoded.role !== "string" ||
    !isRole(decoded.role)
  ) {
    throw new Error("Token de acceso inválido");
  }

  return {
    sub: decoded.sub,
    sid: decoded.sid,
    role: decoded.role as AccessTokenPayload["role"],
    username: decoded.username,
    typ: "access"
  };
}
