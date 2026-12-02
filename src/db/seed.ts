import type pg from "pg";
import { closeDatabase, createDatabasePool } from "../config/database.js";
import { getEnv } from "../config/env.js";
import { argon2PasswordHasher } from "../modules/auth/password.js";
import {
  BASE_ROLES,
  PERMISSIONS,
  PERMISSION_DESCRIPTIONS,
  ROLE_NAMES,
  ROLE_PERMISSIONS
} from "../modules/permissions/permissions.constants.js";
import { assertDemoSeedEnvironment, withDemoSeedTransaction } from "./seed-guards.js";

type SeedUser = {
  username: string;
  fullName: string;
  role: "admin" | "worker";
  passwordHash: string;
};

async function upsertUser(client: pg.PoolClient, user: SeedUser): Promise<void> {
  const result = await client.query(
    `INSERT INTO users (username, password_hash, full_name, role_code, is_active, is_demo)
     VALUES ($1, $2, $3, $4, true, true)
     ON CONFLICT (username) DO UPDATE SET
       password_hash = EXCLUDED.password_hash,
       full_name = EXCLUDED.full_name,
       role_code = EXCLUDED.role_code,
       is_active = true,
       failed_login_attempts = 0,
       locked_until = NULL,
       updated_at = now()
     WHERE users.is_demo = true
     RETURNING id`,
    [user.username, user.passwordHash, user.fullName, user.role]
  );

  if (result.rowCount !== 1) {
    throw new Error(
      `No se pudo sembrar la cuenta demo ${user.username} sin modificar una cuenta real.`
    );
  }
}

async function writeDemoSeed(client: pg.PoolClient, adminHash: string, workerHash: string) {
  for (const role of BASE_ROLES) {
    await client.query(
      `INSERT INTO roles (code, name)
       VALUES ($1, $2)
       ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name`,
      [role, ROLE_NAMES[role]]
    );
  }

  for (const permission of PERMISSIONS) {
    await client.query(
      `INSERT INTO permissions (code, description)
       VALUES ($1, $2)
       ON CONFLICT (code) DO UPDATE SET description = EXCLUDED.description`,
      [permission, PERMISSION_DESCRIPTIONS[permission]]
    );
  }

  await client.query("DELETE FROM role_permissions");
  for (const role of BASE_ROLES) {
    for (const permission of ROLE_PERMISSIONS[role]) {
      await client.query(
        `INSERT INTO role_permissions (role_code, permission_code) VALUES ($1, $2)`,
        [role, permission]
      );
    }
  }

  await upsertUser(client, {
    username: "admin.demo",
    fullName: "Administrador Demo",
    role: "admin",
    passwordHash: adminHash
  });
  await upsertUser(client, {
    username: "worker.demo",
    fullName: "Trabajador Demo",
    role: "worker",
    passwordHash: workerHash
  });
}

async function main(): Promise<void> {
  const env = getEnv();
  const adminPassword = env.SEED_ADMIN_PASSWORD;
  const workerPassword = env.SEED_WORKER_PASSWORD;

  assertDemoSeedEnvironment({
    nodeEnv: process.env.NODE_ENV,
    database: env.PGDATABASE
  });

  if (!adminPassword || !workerPassword) {
    throw new Error(
      "Configure SEED_ADMIN_PASSWORD y SEED_WORKER_PASSWORD en el .env local antes de ejecutar el seed."
    );
  }

  const pool = createDatabasePool(env);

  try {
    const adminHash = await argon2PasswordHasher.hash(adminPassword);
    const workerHash = await argon2PasswordHasher.hash(workerPassword);

    const client = await pool.connect();
    try {
      await withDemoSeedTransaction(client, (connection) =>
        writeDemoSeed(connection, adminHash, workerHash)
      );
    } finally {
      client.release();
    }

    console.info("Seed completado: roles, permisos y cuentas demo ficticias.");
    console.info("Usuarios demo: admin.demo (admin), worker.demo (worker).");
  } finally {
    await closeDatabase(pool);
  }
}

main().catch((error: unknown) => {
  console.error("Seed falló:", error instanceof Error ? error.message : "error desconocido");
  process.exitCode = 1;
});
