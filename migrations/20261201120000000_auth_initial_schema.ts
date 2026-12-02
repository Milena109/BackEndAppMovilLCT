import type { MigrationBuilder } from "node-pg-migrate";

/**
 * Esquema inicial de autenticación, autorización y auditoría (incremento 2).
 *
 * Crea usuarios, roles, permisos por rol, permisos personalizados por usuario,
 * dispositivos, sesiones, refresh tokens con familia y bitácora de auditoría.
 * Los datos de referencia (roles, permisos, cuentas demo) se cargan con el
 * seed idempotente, no en esta migración.
 */
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable("roles", {
    code: { type: "text", primaryKey: true },
    name: { type: "text", notNull: true },
    created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") }
  });
  pgm.addConstraint("roles", "roles_code_check", {
    check: "code IN ('admin','worker')"
  });

  pgm.createTable("permissions", {
    code: { type: "text", primaryKey: true },
    description: { type: "text" },
    created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") }
  });

  pgm.createTable("role_permissions", {
    role_code: {
      type: "text",
      notNull: true,
      references: "roles",
      onDelete: "CASCADE"
    },
    permission_code: {
      type: "text",
      notNull: true,
      references: "permissions",
      onDelete: "CASCADE"
    },
    created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") }
  });
  pgm.addConstraint("role_permissions", "role_permissions_pkey", {
    primaryKey: ["role_code", "permission_code"]
  });

  pgm.createTable("users", {
    id: {
      type: "uuid",
      primaryKey: true,
      default: pgm.func("gen_random_uuid()")
    },
    username: { type: "text", notNull: true, unique: true },
    password_hash: { type: "text", notNull: true },
    full_name: { type: "text" },
    role_code: { type: "text", notNull: true, references: "roles" },
    is_active: { type: "boolean", notNull: true, default: true },
    failed_login_attempts: { type: "integer", notNull: true, default: 0 },
    locked_until: { type: "timestamptz" },
    last_login_at: { type: "timestamptz" },
    created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
    updated_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") }
  });
  pgm.addConstraint("users", "users_username_not_blank", {
    check: "length(btrim(username)) > 0"
  });
  pgm.addConstraint("users", "users_failed_login_attempts_non_negative", {
    check: "failed_login_attempts >= 0"
  });

  pgm.createTable("user_permissions", {
    user_id: {
      type: "uuid",
      notNull: true,
      references: "users",
      onDelete: "CASCADE"
    },
    permission_code: {
      type: "text",
      notNull: true,
      references: "permissions",
      onDelete: "CASCADE"
    },
    granted: { type: "boolean", notNull: true },
    granted_by: { type: "uuid", references: "users", onDelete: "SET NULL" },
    created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
    updated_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") }
  });
  pgm.addConstraint("user_permissions", "user_permissions_pkey", {
    primaryKey: ["user_id", "permission_code"]
  });

  pgm.createTable("devices", {
    id: {
      type: "uuid",
      primaryKey: true,
      default: pgm.func("gen_random_uuid()")
    },
    user_id: {
      type: "uuid",
      notNull: true,
      references: "users",
      onDelete: "CASCADE"
    },
    name: { type: "text" },
    platform: { type: "text", notNull: true, default: "unknown" },
    is_active: { type: "boolean", notNull: true, default: true },
    revoked_at: { type: "timestamptz" },
    last_seen_at: { type: "timestamptz" },
    created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") }
  });
  pgm.addConstraint("devices", "devices_platform_check", {
    check: "platform IN ('android','ios','unknown')"
  });

  pgm.createTable("auth_sessions", {
    id: {
      type: "uuid",
      primaryKey: true,
      default: pgm.func("gen_random_uuid()")
    },
    user_id: {
      type: "uuid",
      notNull: true,
      references: "users",
      onDelete: "CASCADE"
    },
    device_id: { type: "uuid", references: "devices", onDelete: "SET NULL" },
    created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
    expires_at: { type: "timestamptz", notNull: true },
    revoked_at: { type: "timestamptz" },
    revoked_reason: { type: "text" },
    last_used_at: { type: "timestamptz" }
  });
  pgm.addConstraint("auth_sessions", "auth_sessions_expiry_after_creation", {
    check: "expires_at > created_at"
  });

  pgm.createTable("refresh_tokens", {
    id: {
      type: "uuid",
      primaryKey: true,
      default: pgm.func("gen_random_uuid()")
    },
    session_id: {
      type: "uuid",
      notNull: true,
      references: "auth_sessions",
      onDelete: "CASCADE"
    },
    token_hash: { type: "text", notNull: true, unique: true },
    created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") },
    expires_at: { type: "timestamptz", notNull: true },
    used_at: { type: "timestamptz" },
    revoked_at: { type: "timestamptz" },
    replaced_by_token_id: {
      type: "uuid",
      references: "refresh_tokens",
      onDelete: "SET NULL"
    }
  });

  pgm.createTable("auth_audit_log", {
    id: { type: "bigserial", primaryKey: true },
    user_id: { type: "uuid", references: "users", onDelete: "SET NULL" },
    session_id: { type: "uuid" },
    device_id: { type: "uuid" },
    event: { type: "text", notNull: true },
    ip_address: { type: "text" },
    user_agent: { type: "text" },
    metadata: { type: "jsonb", notNull: true, default: pgm.func("'{}'::jsonb") },
    created_at: { type: "timestamptz", notNull: true, default: pgm.func("now()") }
  });

  pgm.createIndex("devices", ["user_id"]);
  pgm.createIndex("auth_sessions", ["user_id"]);
  pgm.createIndex("auth_sessions", ["device_id"]);
  pgm.createIndex("auth_sessions", ["expires_at"]);
  pgm.createIndex("refresh_tokens", ["session_id"]);
  pgm.createIndex("refresh_tokens", ["expires_at"]);
  pgm.createIndex("auth_audit_log", ["user_id", "created_at"]);
  pgm.createIndex("auth_audit_log", ["event", "created_at"]);

  pgm.sql(`
    CREATE OR REPLACE FUNCTION set_updated_at()
    RETURNS trigger AS $$
    BEGIN
      NEW.updated_at = now();
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
  `);

  pgm.sql(`
    CREATE TRIGGER users_set_updated_at
    BEFORE UPDATE ON users
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();
  `);

  pgm.sql(`
    CREATE TRIGGER user_permissions_set_updated_at
    BEFORE UPDATE ON user_permissions
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable("auth_audit_log");
  pgm.dropTable("refresh_tokens");
  pgm.dropTable("auth_sessions");
  pgm.dropTable("devices");
  pgm.dropTable("user_permissions");
  pgm.dropTable("users");
  pgm.dropTable("role_permissions");
  pgm.dropTable("permissions");
  pgm.dropTable("roles");
  pgm.sql("DROP FUNCTION IF EXISTS set_updated_at() CASCADE;");
}
