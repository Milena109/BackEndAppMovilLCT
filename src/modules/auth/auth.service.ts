import type {
  AccessTokenPayload,
  AuthConfig,
  AuthRepository,
  AuthServiceContract,
  AuthTokens,
  AuthenticatedUser,
  DeviceInfo,
  DeviceRecord,
  LoginInput,
  LoginResult,
  RefreshInput,
  RefreshResult,
  SessionSummary,
  UserPermissionOverride,
  UserRecord
} from "./auth.types.js";
import { ApiError } from "../../shared/http/errors.js";
import { ROLE_PERMISSIONS } from "../permissions/permissions.constants.js";
import { argon2PasswordHasher, type PasswordHasher } from "./password.js";
import {
  generateRefreshToken as defaultGenerateRefreshToken,
  hashRefreshToken,
  signAccessToken,
  verifyAccessToken as verifyAccessTokenWithConfig
} from "./token.js";
import {
  AUTH_EVENTS,
  MAX_IP_LENGTH,
  MAX_USER_AGENT_LENGTH
} from "./auth.constants.js";

export type AuthServiceDeps = {
  repository: AuthRepository;
  config: AuthConfig;
  hasher?: PasswordHasher;
  clock?: () => Date;
  generateRefreshToken?: () => string;
};

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60_000);
}

function truncate(value: string | null | undefined, max: number): string | null {
  if (!value) {
    return null;
  }
  return value.length > max ? value.slice(0, max) : value;
}

export class AuthService implements AuthServiceContract {
  private readonly repository: AuthRepository;
  private readonly config: AuthConfig;
  private readonly hasher: PasswordHasher;
  private readonly clock: () => Date;
  private readonly newRefreshToken: () => string;

  constructor(deps: AuthServiceDeps) {
    this.repository = deps.repository;
    this.config = deps.config;
    this.hasher = deps.hasher ?? argon2PasswordHasher;
    this.clock = deps.clock ?? (() => new Date());
    this.newRefreshToken = deps.generateRefreshToken ?? defaultGenerateRefreshToken;
  }

  async login(input: LoginInput): Promise<LoginResult> {
    const now = this.clock();
    const username = input.username.trim().toLowerCase();
    const ip = truncate(input.ipAddress, MAX_IP_LENGTH);
    const userAgent = truncate(input.userAgent, MAX_USER_AGENT_LENGTH);

    const user = await this.repository.findUserByUsername(username);
    if (!user) {
      await this.audit(null, null, null, AUTH_EVENTS.loginFailure, ip, userAgent, {
        reason: "unknown_user"
      });
      throw ApiError.unauthorized(
        "INVALID_CREDENTIALS",
        "Usuario o contraseña incorrectos"
      );
    }

    if (!user.isActive) {
      await this.audit(user.id, null, null, AUTH_EVENTS.loginFailure, ip, userAgent, {
        reason: "inactive_account"
      });
      throw ApiError.forbidden("ACCOUNT_DISABLED", "La cuenta está desactivada");
    }

    if (user.lockedUntil && user.lockedUntil.getTime() > now.getTime()) {
      await this.audit(user.id, null, null, AUTH_EVENTS.loginBlocked, ip, userAgent, {
        reason: "locked"
      });
      throw ApiError.locked(
        "La cuenta está bloqueada temporalmente por intentos fallidos. Intente más tarde."
      );
    }

    const passwordOk = await this.hasher.verify(user.passwordHash, input.password);
    if (!passwordOk) {
      const failure = await this.repository.registerFailedLogin({
        userId: user.id,
        now,
        maxFailedAttempts: this.config.maxFailedAttempts,
        lockMinutes: this.config.lockMinutes
      });

      await this.audit(user.id, null, null, AUTH_EVENTS.loginFailure, ip, userAgent, {
        reason: "invalid_password",
        attempts: failure.attempts
      });
      throw ApiError.unauthorized(
        "INVALID_CREDENTIALS",
        "Usuario o contraseña incorrectos"
      );
    }

    const device = await this.resolveDevice(user.id, input.device, now);
    await this.repository.markLoginSuccess(user.id, now);

    const session = await this.repository.createSession({
      userId: user.id,
      deviceId: device?.id ?? null,
      createdAt: now,
      expiresAt: addDays(now, this.config.refreshTtlDays)
    });

    const refreshToken = this.newRefreshToken();
    await this.repository.createRefreshToken({
      sessionId: session.id,
      tokenHash: hashRefreshToken(refreshToken),
      expiresAt: session.expiresAt
    });

    const permissions = await this.resolvePermissions(user);
    const tokens = this.buildTokens(user, session.id, session.expiresAt, refreshToken);
    await this.audit(user.id, session.id, device?.id ?? null, AUTH_EVENTS.loginSuccess, ip, userAgent);

    return {
      user: this.toAuthenticatedUser(user, permissions),
      tokens,
      deviceId: device?.id ?? null
    };
  }

  async refresh(input: RefreshInput): Promise<RefreshResult> {
    const now = this.clock();
    const ip = truncate(input.ipAddress, MAX_IP_LENGTH);
    const userAgent = truncate(input.userAgent, MAX_USER_AGENT_LENGTH);
    const tokenHash = hashRefreshToken(input.refreshToken);

    const stored = await this.repository.findRefreshTokenByHash(tokenHash);
    if (!stored) {
      await this.audit(null, null, null, AUTH_EVENTS.refreshFailure, ip, userAgent, {
        reason: "unknown_token"
      });
      throw ApiError.unauthorized("INVALID_REFRESH_TOKEN", "Refresh token inválido");
    }

    const session = await this.repository.findSessionById(stored.sessionId);
    if (!session) {
      throw ApiError.unauthorized("INVALID_REFRESH_TOKEN", "Refresh token inválido");
    }

    if (session.revokedAt) {
      await this.audit(
        session.userId,
        session.id,
        session.deviceId,
        AUTH_EVENTS.refreshFailure,
        ip,
        userAgent,
        { reason: "session_revoked" }
      );
      throw ApiError.unauthorized("SESSION_REVOKED", "La sesión fue revocada");
    }

    if (session.expiresAt.getTime() <= now.getTime()) {
      await this.repository.revokeSession({
        sessionId: session.id,
        now,
        reason: "session_expired",
        revokeTokens: true
      });
      throw ApiError.unauthorized(
        "SESSION_EXPIRED",
        "La sesión expiró. Inicie sesión nuevamente."
      );
    }

    if (stored.usedAt) {
      await this.repository.revokeSession({
        sessionId: session.id,
        now,
        reason: "refresh_token_reuse",
        revokeTokens: true
      });
      await this.audit(
        session.userId,
        session.id,
        session.deviceId,
        AUTH_EVENTS.refreshReuse,
        ip,
        userAgent,
        { tokenId: stored.id }
      );
      throw ApiError.unauthorized(
        "REFRESH_TOKEN_REUSED",
        "Refresh token reutilizado. La sesión fue revocada por seguridad."
      );
    }

    if (stored.revokedAt) {
      throw ApiError.unauthorized("INVALID_REFRESH_TOKEN", "Refresh token inválido");
    }

    if (stored.expiresAt.getTime() <= now.getTime()) {
      throw ApiError.unauthorized(
        "REFRESH_TOKEN_EXPIRED",
        "El refresh token expiró. Inicie sesión nuevamente."
      );
    }

    const user = await this.repository.findUserById(session.userId);
    if (!user || !user.isActive) {
      await this.repository.revokeSession({
        sessionId: session.id,
        now,
        reason: "user_inactive",
        revokeTokens: true
      });
      throw ApiError.forbidden("ACCOUNT_DISABLED", "La cuenta está desactivada");
    }

    // La rotación no amplía la familia: el nuevo token nunca vence después de
    // la sesión original (30 días desde el inicio de sesión).
    const proposedExpiry = addDays(now, this.config.refreshTtlDays);
    const newExpiresAt = new Date(
      Math.min(proposedExpiry.getTime(), session.expiresAt.getTime())
    );
    const newRefreshToken = this.newRefreshToken();

    const rotation = await this.repository.rotateRefreshToken({
      sessionId: session.id,
      currentTokenId: stored.id,
      newTokenHash: hashRefreshToken(newRefreshToken),
      newExpiresAt,
      now
    });

    if (rotation.status !== "rotated") {
      await this.repository.revokeSession({
        sessionId: session.id,
        now,
        reason: "refresh_token_reuse",
        revokeTokens: true
      });
      await this.audit(
        session.userId,
        session.id,
        session.deviceId,
        AUTH_EVENTS.refreshReuse,
        ip,
        userAgent,
        { tokenId: stored.id }
      );
      throw ApiError.unauthorized(
        "REFRESH_TOKEN_REUSED",
        "Refresh token reutilizado. La sesión fue revocada por seguridad."
      );
    }

    await this.repository.touchSession(session.id, now);
    const permissions = await this.resolvePermissions(user);
    const tokens = this.buildTokens(user, session.id, newExpiresAt, newRefreshToken);
    await this.audit(
      user.id,
      session.id,
      session.deviceId,
      AUTH_EVENTS.refreshSuccess,
      ip,
      userAgent
    );

    return {
      user: this.toAuthenticatedUser(user, permissions),
      tokens
    };
  }

  async getCurrentUser(userId: string, sessionId: string): Promise<AuthenticatedUser> {
    const now = this.clock();
    const user = await this.repository.findUserById(userId);
    if (!user) {
      throw ApiError.unauthorized("INVALID_TOKEN", "Usuario no válido");
    }
    if (!user.isActive) {
      throw ApiError.forbidden("ACCOUNT_DISABLED", "La cuenta está desactivada");
    }

    const session = await this.repository.findSessionById(sessionId);
    if (!session || session.userId !== user.id) {
      throw ApiError.unauthorized("SESSION_INVALID", "Sesión no válida");
    }
    if (session.revokedAt) {
      throw ApiError.unauthorized("SESSION_REVOKED", "La sesión fue revocada");
    }
    if (session.expiresAt.getTime() <= now.getTime()) {
      throw ApiError.unauthorized("SESSION_EXPIRED", "La sesión expiró");
    }

    const permissions = await this.resolvePermissions(user);
    return this.toAuthenticatedUser(user, permissions);
  }

  async logout(
    userId: string,
    sessionId: string,
    ipAddress?: string | null,
    userAgent?: string | null
  ): Promise<void> {
    const now = this.clock();
    const session = await this.repository.findSessionById(sessionId);

    if (session && session.userId === userId) {
      await this.repository.revokeSession({
        sessionId,
        now,
        reason: "logout",
        revokeTokens: true
      });
      await this.audit(
        userId,
        sessionId,
        session.deviceId,
        AUTH_EVENTS.logout,
        truncate(ipAddress, MAX_IP_LENGTH),
        truncate(userAgent, MAX_USER_AGENT_LENGTH)
      );
    }
  }

  async listSessions(userId: string, currentSessionId: string): Promise<SessionSummary[]> {
    const now = this.clock();
    const sessions = await this.repository.listSessionsByUser(userId);

    return sessions
      .filter((session) => !session.revokedAt && session.expiresAt.getTime() > now.getTime())
      .map((session) => ({
        id: session.id,
        deviceId: session.deviceId,
        deviceName: session.deviceName,
        platform: session.platform,
        createdAt: session.createdAt.toISOString(),
        expiresAt: session.expiresAt.toISOString(),
        lastUsedAt: session.lastUsedAt ? session.lastUsedAt.toISOString() : null,
        revokedAt: session.revokedAt ? session.revokedAt.toISOString() : null,
        current: session.id === currentSessionId
      }));
  }

  async revokeOwnSession(userId: string, sessionId: string): Promise<void> {
    const session = await this.repository.findSessionById(sessionId);
    if (!session || session.userId !== userId) {
      throw ApiError.notFound("SESSION_NOT_FOUND", "Sesión no encontrada");
    }
    await this.repository.revokeSession({
      sessionId,
      now: this.clock(),
      reason: "user_revoked",
      revokeTokens: true
    });
  }

  async revokeDevice(deviceId: string): Promise<void> {
    const device = await this.repository.findDeviceById(deviceId);
    if (!device) {
      throw ApiError.notFound("DEVICE_NOT_FOUND", "Dispositivo no encontrado");
    }
    await this.repository.revokeDevice({
      deviceId,
      now: this.clock(),
      reason: "admin_revoked"
    });
    await this.audit(
      device.userId,
      null,
      device.id,
      AUTH_EVENTS.deviceRevoked,
      null,
      null
    );
  }

  verifyAccessToken(token: string): AccessTokenPayload {
    return verifyAccessTokenWithConfig(token, this.config);
  }

  private async resolveDevice(
    userId: string,
    info: DeviceInfo | undefined,
    now: Date
  ): Promise<DeviceRecord | null> {
    if (!info) {
      return null;
    }

    if (info.deviceId) {
      const existing = await this.repository.findDeviceById(info.deviceId);
      if (!existing || existing.userId !== userId) {
        throw ApiError.badRequest("Dispositivo no válido", [
          { field: "device.deviceId", message: "El dispositivo no pertenece al usuario" }
        ]);
      }
      if (!existing.isActive || existing.revokedAt) {
        throw ApiError.forbidden("DEVICE_REVOKED", "El dispositivo fue revocado");
      }
      await this.repository.touchDevice(existing.id, now);
      return existing;
    }

    return this.repository.createDevice({
      userId,
      name: info.name ?? null,
      platform: info.platform ?? "unknown",
      now
    });
  }

  private async resolvePermissions(user: UserRecord): Promise<string[]> {
    const overrides: UserPermissionOverride[] =
      await this.repository.getUserPermissionOverrides(user.id);
    const permissions = new Set<string>(ROLE_PERMISSIONS[user.role]);

    for (const override of overrides) {
      if (override.granted) {
        permissions.add(override.permissionCode);
      } else {
        permissions.delete(override.permissionCode);
      }
    }

    return [...permissions].sort();
  }

  private toAuthenticatedUser(user: UserRecord, permissions: string[]): AuthenticatedUser {
    return {
      id: user.id,
      username: user.username,
      fullName: user.fullName,
      role: user.role,
      permissions,
      isActive: user.isActive
    };
  }

  private buildTokens(
    user: UserRecord,
    sessionId: string,
    refreshExpiresAt: Date,
    refreshToken: string
  ): AuthTokens {
    const accessToken = signAccessToken(
      {
        sub: user.id,
        sid: sessionId,
        role: user.role,
        username: user.username,
        typ: "access"
      },
      this.config
    );

    return {
      accessToken,
      refreshToken,
      accessTokenExpiresIn: this.config.accessTtlSeconds,
      refreshTokenExpiresAt: refreshExpiresAt.toISOString()
    };
  }

  private async audit(
    userId: string | null,
    sessionId: string | null,
    deviceId: string | null,
    event: string,
    ipAddress: string | null,
    userAgent: string | null,
    metadata?: Record<string, unknown>
  ): Promise<void> {
    await this.repository.writeAudit({
      userId,
      sessionId,
      deviceId,
      event,
      ipAddress,
      userAgent,
      metadata
    });
  }
}
