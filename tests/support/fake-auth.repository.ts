import { randomUUID } from "node:crypto";
import type { Role } from "../../src/modules/permissions/permissions.constants.js";
import type {
  AuditEvent,
  AuthRepository,
  DeviceRecord,
  RefreshTokenRecord,
  RotateRefreshTokenResult,
  RevokeDeviceInput,
  RevokeSessionInput,
  SessionRecord,
  SessionWithDevice,
  UserPermissionOverride,
  UserRecord
} from "../../src/modules/auth/auth.types.js";

export type FakeUserSeed = {
  username: string;
  passwordHash: string;
  fullName?: string | null;
  role?: Role;
  isActive?: boolean;
  id?: string;
};

export class FakeAuthRepository implements AuthRepository {
  readonly users: UserRecord[] = [];
  readonly devices: DeviceRecord[] = [];
  readonly sessions: SessionRecord[] = [];
  readonly refreshTokens: RefreshTokenRecord[] = [];
  readonly overrides: Record<string, UserPermissionOverride[]> = {};
  readonly audits: AuditEvent[] = [];

  addUser(seed: FakeUserSeed): UserRecord {
    const user: UserRecord = {
      id: seed.id ?? randomUUID(),
      username: seed.username,
      passwordHash: seed.passwordHash,
      fullName: seed.fullName ?? null,
      role: seed.role ?? "worker",
      isActive: seed.isActive ?? true,
      failedLoginAttempts: 0,
      lockedUntil: null,
      lastLoginAt: null
    };
    this.users.push(user);
    return user;
  }

  async findUserByUsername(username: string): Promise<UserRecord | null> {
    return this.users.find((user) => user.username === username) ?? null;
  }

  async findUserById(id: string): Promise<UserRecord | null> {
    return this.users.find((user) => user.id === id) ?? null;
  }

  async registerFailedLogin(input: {
    userId: string;
    now: Date;
    maxFailedAttempts: number;
    lockMinutes: number;
  }): Promise<{ attempts: number; lockedUntil: Date | null }> {
    const user = this.users.find((item) => item.id === input.userId);
    if (!user) {
      return { attempts: 0, lockedUntil: null };
    }

    const nowMs = input.now.getTime();
    if (user.lockedUntil && user.lockedUntil.getTime() > nowMs) {
      return { attempts: user.failedLoginAttempts, lockedUntil: user.lockedUntil };
    }

    const expired = user.lockedUntil !== null && user.lockedUntil.getTime() <= nowMs;
    const attempts = expired ? 1 : user.failedLoginAttempts + 1;
    const lockedUntil =
      attempts >= input.maxFailedAttempts
        ? new Date(nowMs + input.lockMinutes * 60_000)
        : null;

    user.failedLoginAttempts = attempts;
    user.lockedUntil = lockedUntil;
    return { attempts, lockedUntil };
  }

  async markLoginSuccess(userId: string, now: Date): Promise<void> {
    const user = this.users.find((item) => item.id === userId);
    if (user) {
      user.failedLoginAttempts = 0;
      user.lockedUntil = null;
      user.lastLoginAt = now;
    }
  }

  async getUserPermissionOverrides(userId: string): Promise<UserPermissionOverride[]> {
    return this.overrides[userId] ?? [];
  }

  async findDeviceById(deviceId: string): Promise<DeviceRecord | null> {
    return this.devices.find((device) => device.id === deviceId) ?? null;
  }

  async createDevice(input: {
    userId: string;
    name: string | null;
    platform: string;
  }): Promise<DeviceRecord> {
    const device: DeviceRecord = {
      id: randomUUID(),
      userId: input.userId,
      name: input.name,
      platform: input.platform,
      isActive: true,
      revokedAt: null
    };
    this.devices.push(device);
    return device;
  }

  async touchDevice(): Promise<void> {
    // Sin efecto en la implementación en memoria.
  }

  async revokeDevice(input: RevokeDeviceInput): Promise<void> {
    const device = this.devices.find((item) => item.id === input.deviceId);
    if (device) {
      device.isActive = false;
      device.revokedAt = input.now;
    }
    for (const session of this.sessions) {
      if (session.deviceId === input.deviceId && !session.revokedAt) {
        session.revokedAt = input.now;
        session.revokedReason = input.reason;
      }
    }
    for (const token of this.refreshTokens) {
      const session = this.sessions.find((item) => item.id === token.sessionId);
      if (session?.deviceId === input.deviceId && !token.revokedAt) {
        token.revokedAt = input.now;
      }
    }
  }

  async createSession(input: {
    userId: string;
    deviceId: string | null;
    createdAt: Date;
    expiresAt: Date;
  }): Promise<SessionRecord> {
    const session: SessionRecord = {
      id: randomUUID(),
      userId: input.userId,
      deviceId: input.deviceId,
      createdAt: input.createdAt,
      expiresAt: input.expiresAt,
      revokedAt: null,
      revokedReason: null,
      lastUsedAt: null
    };
    this.sessions.push(session);
    return session;
  }

  async findSessionById(sessionId: string): Promise<SessionRecord | null> {
    return this.sessions.find((session) => session.id === sessionId) ?? null;
  }

  async touchSession(sessionId: string, now: Date): Promise<void> {
    const session = this.sessions.find((item) => item.id === sessionId);
    if (session) {
      session.lastUsedAt = now;
    }
  }

  async listSessionsByUser(userId: string): Promise<SessionWithDevice[]> {
    return this.sessions
      .filter((session) => session.userId === userId)
      .map((session) => {
        const device = this.devices.find((item) => item.id === session.deviceId);
        return {
          ...session,
          deviceName: device?.name ?? null,
          platform: device?.platform ?? null
        };
      });
  }

  async revokeSession(input: RevokeSessionInput): Promise<void> {
    const session = this.sessions.find((item) => item.id === input.sessionId);
    if (session) {
      if (!session.revokedAt) {
        session.revokedAt = input.now;
      }
      if (!session.revokedReason) {
        session.revokedReason = input.reason;
      }
    }
    if (input.revokeTokens) {
      for (const token of this.refreshTokens) {
        if (token.sessionId === input.sessionId && !token.revokedAt) {
          token.revokedAt = input.now;
        }
      }
    }
  }

  async createRefreshToken(input: {
    sessionId: string;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<RefreshTokenRecord> {
    const token: RefreshTokenRecord = {
      id: randomUUID(),
      sessionId: input.sessionId,
      tokenHash: input.tokenHash,
      createdAt: new Date(),
      expiresAt: input.expiresAt,
      usedAt: null,
      revokedAt: null,
      replacedByTokenId: null
    };
    this.refreshTokens.push(token);
    return token;
  }

  async findRefreshTokenByHash(tokenHash: string): Promise<RefreshTokenRecord | null> {
    return this.refreshTokens.find((token) => token.tokenHash === tokenHash) ?? null;
  }

  async rotateRefreshToken(input: {
    sessionId: string;
    currentTokenId: string;
    newTokenHash: string;
    newExpiresAt: Date;
    now: Date;
  }): Promise<RotateRefreshTokenResult> {
    const current = this.refreshTokens.find((token) => token.id === input.currentTokenId);
    if (!current) {
      return { status: "not_found" };
    }
    if (current.usedAt || current.revokedAt) {
      return { status: "reuse" };
    }
    const created = await this.createRefreshToken({
      sessionId: input.sessionId,
      tokenHash: input.newTokenHash,
      expiresAt: input.newExpiresAt
    });
    current.usedAt = input.now;
    current.replacedByTokenId = created.id;
    return { status: "rotated", token: created };
  }

  async writeAudit(event: AuditEvent): Promise<void> {
    this.audits.push(event);
  }
}
