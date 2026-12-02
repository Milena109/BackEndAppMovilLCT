import type pg from "pg";
import type { Role } from "../permissions/permissions.constants.js";
import type {
  AuthRepository,
  AuditEvent,
  DeviceRecord,
  RefreshTokenRecord,
  RegisterFailedLoginInput,
  RegisterFailedLoginResult,
  RotateRefreshTokenInput,
  RotateRefreshTokenResult,
  RevokeDeviceInput,
  RevokeSessionInput,
  SessionRecord,
  SessionWithDevice,
  UserPermissionOverride,
  UserRecord
} from "./auth.types.js";

type UserRow = {
  id: string;
  username: string;
  password_hash: string;
  full_name: string | null;
  role_code: string;
  is_active: boolean;
  failed_login_attempts: number;
  locked_until: Date | null;
  last_login_at: Date | null;
};

type DeviceRow = {
  id: string;
  user_id: string;
  name: string | null;
  platform: string;
  is_active: boolean;
  revoked_at: Date | null;
};

type SessionRow = {
  id: string;
  user_id: string;
  device_id: string | null;
  created_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
  revoked_reason: string | null;
  last_used_at: Date | null;
  device_name?: string | null;
  platform?: string | null;
};

type RefreshTokenRow = {
  id: string;
  session_id: string;
  token_hash: string;
  created_at: Date;
  expires_at: Date;
  used_at: Date | null;
  revoked_at: Date | null;
  replaced_by_token_id: string | null;
};

const SESSION_COLUMNS =
  "id, user_id, device_id, created_at, expires_at, revoked_at, revoked_reason, last_used_at";

const REFRESH_TOKEN_COLUMNS =
  "id, session_id, token_hash, created_at, expires_at, used_at, revoked_at, replaced_by_token_id";

function mapUser(row: UserRow): UserRecord {
  return {
    id: row.id,
    username: row.username,
    passwordHash: row.password_hash,
    fullName: row.full_name,
    role: row.role_code as Role,
    isActive: row.is_active,
    failedLoginAttempts: row.failed_login_attempts,
    lockedUntil: row.locked_until,
    lastLoginAt: row.last_login_at
  };
}

function mapDevice(row: DeviceRow): DeviceRecord {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    platform: row.platform,
    isActive: row.is_active,
    revokedAt: row.revoked_at
  };
}

function mapSession(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    deviceId: row.device_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    revokedReason: row.revoked_reason,
    lastUsedAt: row.last_used_at
  };
}

function mapSessionWithDevice(row: SessionRow): SessionWithDevice {
  return {
    ...mapSession(row),
    deviceName: row.device_name ?? null,
    platform: row.platform ?? null
  };
}

function mapRefreshToken(row: RefreshTokenRow): RefreshTokenRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    tokenHash: row.token_hash,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    revokedAt: row.revoked_at,
    replacedByTokenId: row.replaced_by_token_id
  };
}

export class PostgresAuthRepository implements AuthRepository {
  constructor(private readonly pool: pg.Pool) {}

  async findUserByUsername(username: string): Promise<UserRecord | null> {
    const result = await this.pool.query<UserRow>(
      `SELECT id, username, password_hash, full_name, role_code, is_active,
              failed_login_attempts, locked_until, last_login_at
         FROM users
        WHERE username = $1
        LIMIT 1`,
      [username]
    );
    const row = result.rows[0];
    return row ? mapUser(row) : null;
  }

  async findUserById(id: string): Promise<UserRecord | null> {
    const result = await this.pool.query<UserRow>(
      `SELECT id, username, password_hash, full_name, role_code, is_active,
              failed_login_attempts, locked_until, last_login_at
         FROM users
        WHERE id = $1
        LIMIT 1`,
      [id]
    );
    const row = result.rows[0];
    return row ? mapUser(row) : null;
  }

  async registerFailedLogin(
    input: RegisterFailedLoginInput
  ): Promise<RegisterFailedLoginResult> {
    // Incremento y bloqueo atómicos para que solicitudes concurrentes no
    // pierdan intentos ni retrasen el bloqueo.
    const result = await this.pool.query<{
      failed_login_attempts: number;
      locked_until: Date | null;
    }>(
      `UPDATE users
          SET failed_login_attempts = CASE
                WHEN locked_until IS NOT NULL AND locked_until > $2 THEN failed_login_attempts
                WHEN locked_until IS NOT NULL THEN 1
                ELSE failed_login_attempts + 1
              END,
              locked_until = CASE
                WHEN locked_until IS NOT NULL AND locked_until > $2 THEN locked_until
                WHEN (CASE
                        WHEN locked_until IS NOT NULL THEN 1
                        ELSE failed_login_attempts + 1
                      END) >= $3
                  THEN $2 + make_interval(mins => $4::int)
                ELSE NULL
              END
        WHERE id = $1
        RETURNING failed_login_attempts, locked_until`,
      [input.userId, input.now, input.maxFailedAttempts, input.lockMinutes]
    );
    const row = result.rows[0];
    return {
      attempts: row?.failed_login_attempts ?? 0,
      lockedUntil: row?.locked_until ?? null
    };
  }

  async markLoginSuccess(userId: string, now: Date): Promise<void> {
    await this.pool.query(
      `UPDATE users
          SET failed_login_attempts = 0,
              locked_until = NULL,
              last_login_at = $2
        WHERE id = $1`,
      [userId, now]
    );
  }

  async getUserPermissionOverrides(userId: string): Promise<UserPermissionOverride[]> {
    const result = await this.pool.query<{ permission_code: string; granted: boolean }>(
      `SELECT permission_code, granted
         FROM user_permissions
        WHERE user_id = $1`,
      [userId]
    );
    return result.rows.map((row) => ({
      permissionCode: row.permission_code,
      granted: row.granted
    }));
  }

  async findDeviceById(deviceId: string): Promise<DeviceRecord | null> {
    const result = await this.pool.query<DeviceRow>(
      `SELECT id, user_id, name, platform, is_active, revoked_at
         FROM devices
        WHERE id = $1
        LIMIT 1`,
      [deviceId]
    );
    const row = result.rows[0];
    return row ? mapDevice(row) : null;
  }

  async createDevice(input: {
    userId: string;
    name: string | null;
    platform: string;
    now: Date;
  }): Promise<DeviceRecord> {
    const result = await this.pool.query<DeviceRow>(
      `INSERT INTO devices (user_id, name, platform, last_seen_at)
       VALUES ($1, $2, $3, $4)
       RETURNING id, user_id, name, platform, is_active, revoked_at`,
      [input.userId, input.name, input.platform, input.now]
    );
    return mapDevice(result.rows[0]);
  }

  async touchDevice(deviceId: string, now: Date): Promise<void> {
    await this.pool.query(`UPDATE devices SET last_seen_at = $2 WHERE id = $1`, [
      deviceId,
      now
    ]);
  }

  async revokeDevice(input: RevokeDeviceInput): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `UPDATE devices
            SET is_active = false,
                revoked_at = COALESCE(revoked_at, $2)
          WHERE id = $1`,
        [input.deviceId, input.now]
      );
      await client.query(
        `UPDATE auth_sessions
            SET revoked_at = COALESCE(revoked_at, $2),
                revoked_reason = COALESCE(revoked_reason, $3)
          WHERE device_id = $1`,
        [input.deviceId, input.now, input.reason]
      );
      await client.query(
        `UPDATE refresh_tokens
            SET revoked_at = COALESCE(revoked_at, $2)
          WHERE session_id IN (SELECT id FROM auth_sessions WHERE device_id = $1)`,
        [input.deviceId, input.now]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async createSession(input: {
    userId: string;
    deviceId: string | null;
    createdAt: Date;
    expiresAt: Date;
  }): Promise<SessionRecord> {
    const result = await this.pool.query<SessionRow>(
      `INSERT INTO auth_sessions (user_id, device_id, created_at, expires_at)
       VALUES ($1, $2, $3, $4)
       RETURNING ${SESSION_COLUMNS}`,
      [input.userId, input.deviceId, input.createdAt, input.expiresAt]
    );
    return mapSession(result.rows[0]);
  }

  async findSessionById(sessionId: string): Promise<SessionRecord | null> {
    const result = await this.pool.query<SessionRow>(
      `SELECT ${SESSION_COLUMNS} FROM auth_sessions WHERE id = $1 LIMIT 1`,
      [sessionId]
    );
    const row = result.rows[0];
    return row ? mapSession(row) : null;
  }

  async touchSession(sessionId: string, now: Date): Promise<void> {
    await this.pool.query(
      `UPDATE auth_sessions SET last_used_at = $2 WHERE id = $1`,
      [sessionId, now]
    );
  }

  async listSessionsByUser(userId: string): Promise<SessionWithDevice[]> {
    const result = await this.pool.query<SessionRow>(
      `SELECT s.id, s.user_id, s.device_id, s.created_at, s.expires_at,
              s.revoked_at, s.revoked_reason, s.last_used_at,
              d.name AS device_name, d.platform
         FROM auth_sessions s
         LEFT JOIN devices d ON d.id = s.device_id
        WHERE s.user_id = $1
        ORDER BY s.created_at DESC`,
      [userId]
    );
    return result.rows.map(mapSessionWithDevice);
  }

  async revokeSession(input: RevokeSessionInput): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `UPDATE auth_sessions
            SET revoked_at = COALESCE(revoked_at, $2),
                revoked_reason = COALESCE(revoked_reason, $3)
          WHERE id = $1`,
        [input.sessionId, input.now, input.reason]
      );
      if (input.revokeTokens) {
        await client.query(
          `UPDATE refresh_tokens
              SET revoked_at = COALESCE(revoked_at, $2)
            WHERE session_id = $1`,
          [input.sessionId, input.now]
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async createRefreshToken(input: {
    sessionId: string;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<RefreshTokenRecord> {
    const result = await this.pool.query<RefreshTokenRow>(
      `INSERT INTO refresh_tokens (session_id, token_hash, expires_at)
       VALUES ($1, $2, $3)
       RETURNING ${REFRESH_TOKEN_COLUMNS}`,
      [input.sessionId, input.tokenHash, input.expiresAt]
    );
    return mapRefreshToken(result.rows[0]);
  }

  async findRefreshTokenByHash(tokenHash: string): Promise<RefreshTokenRecord | null> {
    const result = await this.pool.query<RefreshTokenRow>(
      `SELECT ${REFRESH_TOKEN_COLUMNS} FROM refresh_tokens WHERE token_hash = $1 LIMIT 1`,
      [tokenHash]
    );
    const row = result.rows[0];
    return row ? mapRefreshToken(row) : null;
  }

  async rotateRefreshToken(
    input: RotateRefreshTokenInput
  ): Promise<RotateRefreshTokenResult> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const inserted = await client.query<RefreshTokenRow>(
        `INSERT INTO refresh_tokens (session_id, token_hash, expires_at)
         VALUES ($1, $2, $3)
         RETURNING ${REFRESH_TOKEN_COLUMNS}`,
        [input.sessionId, input.newTokenHash, input.newExpiresAt]
      );
      const newToken = inserted.rows[0];

      const updated = await client.query(
        `UPDATE refresh_tokens
            SET used_at = $2,
                replaced_by_token_id = $3
          WHERE id = $1
            AND used_at IS NULL
            AND revoked_at IS NULL`,
        [input.currentTokenId, input.now, newToken.id]
      );

      if (!updated.rowCount) {
        await client.query("ROLLBACK");
        return { status: "reuse" };
      }

      await client.query("COMMIT");
      return { status: "rotated", token: mapRefreshToken(newToken) };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async writeAudit(event: AuditEvent): Promise<void> {
    await this.pool.query(
      `INSERT INTO auth_audit_log
         (user_id, session_id, device_id, event, ip_address, user_agent, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        event.userId,
        event.sessionId,
        event.deviceId,
        event.event,
        event.ipAddress,
        event.userAgent,
        event.metadata ?? {}
      ]
    );
  }
}
