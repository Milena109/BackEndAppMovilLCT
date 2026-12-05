import type { Role } from "../permissions/permissions.constants.js";

export type UserRecord = {
  id: string;
  username: string;
  passwordHash: string;
  fullName: string | null;
  role: Role;
  isActive: boolean;
  failedLoginAttempts: number;
  lockedUntil: Date | null;
  lastLoginAt: Date | null;
};

export type DeviceRecord = {
  id: string;
  userId: string;
  name: string | null;
  platform: string;
  isActive: boolean;
  revokedAt: Date | null;
};

export type SessionRecord = {
  id: string;
  userId: string;
  deviceId: string | null;
  createdAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  revokedReason: string | null;
  lastUsedAt: Date | null;
};

export type SessionWithDevice = SessionRecord & {
  deviceName: string | null;
  platform: string | null;
};

export type RefreshTokenRecord = {
  id: string;
  sessionId: string;
  tokenHash: string;
  createdAt: Date;
  expiresAt: Date;
  usedAt: Date | null;
  revokedAt: Date | null;
  replacedByTokenId: string | null;
};

export type UserPermissionOverride = {
  permissionCode: string;
  granted: boolean;
};

export type AuditEvent = {
  userId: string | null;
  sessionId: string | null;
  deviceId: string | null;
  event: string;
  ipAddress: string | null;
  userAgent: string | null;
  metadata?: Record<string, unknown>;
};

export type AuthenticatedUser = {
  id: string;
  username: string;
  fullName: string | null;
  role: Role;
  permissions: string[];
  isActive: boolean;
};

export type AccessTokenPayload = {
  sub: string;
  sid: string;
  role: Role;
  username: string;
  typ: "access";
};

export type AuthConfig = {
  accessSecret: string;
  accessTtlSeconds: number;
  refreshTtlDays: number;
  maxFailedAttempts: number;
  lockMinutes: number;
  issuer: string;
  audience: string;
};

export type DeviceInfo = {
  deviceId?: string;
  name?: string;
  platform?: "android" | "ios" | "unknown";
};

export type LoginInput = {
  username: string;
  password: string;
  device?: DeviceInfo;
  ipAddress?: string | null;
  userAgent?: string | null;
};

export type RefreshInput = {
  refreshToken: string;
  ipAddress?: string | null;
  userAgent?: string | null;
};

export type AuthTokens = {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresIn: number;
  refreshTokenExpiresAt: string;
};

export type RefreshResult = {
  user: AuthenticatedUser;
  tokens: AuthTokens;
};

export type LoginResult = RefreshResult & {
  deviceId: string | null;
};

export type SessionSummary = {
  id: string;
  deviceId: string | null;
  deviceName: string | null;
  platform: string | null;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  current: boolean;
};

export type RotateRefreshTokenInput = {
  sessionId: string;
  currentTokenId: string;
  newTokenHash: string;
  newExpiresAt: Date;
  now: Date;
};

export type RotateRefreshTokenResult =
  | { status: "rotated"; token: RefreshTokenRecord }
  | { status: "reuse" }
  | { status: "not_found" };

export type RevokeSessionInput = {
  sessionId: string;
  now: Date;
  reason: string;
  revokeTokens: boolean;
};

export type RevokeDeviceInput = {
  deviceId: string;
  now: Date;
  reason: string;
};

export type RegisterFailedLoginInput = {
  userId: string;
  now: Date;
  maxFailedAttempts: number;
  lockMinutes: number;
};

export type RegisterFailedLoginResult = {
  attempts: number;
  lockedUntil: Date | null;
};

export interface AuthRepository {
  findUserByUsername(username: string): Promise<UserRecord | null>;
  findUserById(id: string): Promise<UserRecord | null>;
  registerFailedLogin(input: RegisterFailedLoginInput): Promise<RegisterFailedLoginResult>;
  markLoginSuccess(userId: string, now: Date): Promise<void>;
  getUserPermissionOverrides(userId: string): Promise<UserPermissionOverride[]>;

  findDeviceById(deviceId: string): Promise<DeviceRecord | null>;
  createDevice(input: {
    userId: string;
    name: string | null;
    platform: string;
    now: Date;
  }): Promise<DeviceRecord>;
  touchDevice(deviceId: string, now: Date): Promise<void>;
  revokeDevice(input: RevokeDeviceInput): Promise<void>;

  createSession(input: {
    userId: string;
    deviceId: string | null;
    createdAt: Date;
    expiresAt: Date;
  }): Promise<SessionRecord>;
  findSessionById(sessionId: string): Promise<SessionRecord | null>;
  touchSession(sessionId: string, now: Date): Promise<void>;
  listSessionsByUser(userId: string): Promise<SessionWithDevice[]>;
  revokeSession(input: RevokeSessionInput): Promise<void>;

  createRefreshToken(input: {
    sessionId: string;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<RefreshTokenRecord>;
  findRefreshTokenByHash(tokenHash: string): Promise<RefreshTokenRecord | null>;
  rotateRefreshToken(input: RotateRefreshTokenInput): Promise<RotateRefreshTokenResult>;

  writeAudit(event: AuditEvent): Promise<void>;
}

export interface AuthServiceContract {
  login(input: LoginInput): Promise<LoginResult>;
  refresh(input: RefreshInput): Promise<RefreshResult>;
  getCurrentUser(userId: string, sessionId: string): Promise<AuthenticatedUser>;
  logout(
    userId: string,
    sessionId: string,
    ipAddress?: string | null,
    userAgent?: string | null
  ): Promise<void>;
  listSessions(userId: string, currentSessionId: string): Promise<SessionSummary[]>;
  revokeOwnSession(userId: string, sessionId: string): Promise<void>;
  revokeDevice(deviceId: string): Promise<void>;
  verifyAccessToken(token: string): AccessTokenPayload;
}
