import pg from "pg";
import type { AppEnv } from "./env.js";

const { Pool } = pg;

export type DatabaseChecker = () => Promise<boolean>;

export function createDatabasePool(config: AppEnv): pg.Pool {
  return new Pool({
    user: config.PGUSER,
    host: config.PGHOST,
    port: config.PGPORT,
    database: config.PGDATABASE,
    password: config.PGPASSWORD,
    max: 5,
    connectionTimeoutMillis: 3000,
    application_name: "lct-backend",
    ssl: config.DB_SSL === "true" ? { rejectUnauthorized: true } : undefined
  });
}

export function createDatabaseChecker(pool: pg.Pool): DatabaseChecker {
  return async () => {
    try {
      await pool.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  };
}

export async function closeDatabase(pool: pg.Pool): Promise<void> {
  await pool.end();
}
