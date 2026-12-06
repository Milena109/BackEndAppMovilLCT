import type { Pool, PoolClient } from "pg";
import { ApiError } from "../../shared/http/errors.js";
import type { Actor } from "./inventory.service.js";

export type InventoryDb = { query: Pool["query"]; connect(): Promise<Pick<PoolClient, "query" | "release">> };
export type Sql = Pick<PoolClient, "query">;

export async function transaction<T>(db: InventoryDb, work: (client: Sql) => Promise<T>) {
  const client = await db.connect();
  let discard = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); }
    catch { discard = true; }
    throw error;
  } finally {
    client.release(discard);
  }
}

export async function activeDevice(db: Sql, actor: Actor) {
  const { rows: [session] } = await db.query<{ device_id: string }>(`SELECT s.device_id
    FROM public.auth_sessions s JOIN public.devices d ON d.id=s.device_id AND d.user_id=s.user_id
    JOIN public.users u ON u.id=s.user_id
    WHERE s.id=$1 AND s.user_id=$2 AND u.is_active AND u.role_code=$3
      AND s.revoked_at IS NULL AND s.expires_at>statement_timestamp() AND d.is_active AND d.revoked_at IS NULL`,
    [actor.sessionId, actor.user.id, actor.user.role]);
  if (!session) throw ApiError.forbidden("ACTIVE_DEVICE_REQUIRED", "Se requiere una sesión con dispositivo activo");
  return session.device_id;
}
