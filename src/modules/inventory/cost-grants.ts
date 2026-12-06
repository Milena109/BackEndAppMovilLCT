import { ApiError } from "../../shared/http/errors.js";
import { activeDevice, transaction, type InventoryDb, type Sql } from "./inventory-db.js";
import type { GrantInput } from "./inventory.schemas.js";
import { conflict, has, type Actor } from "./inventory.service.js";

type Mode = GrantInput["mode"];
type GrantRow = {
  id: string; worker_id: string; mode: Mode; granted_by: string; granted_device_id: string;
  granted_at: Date; expires_at: Date | null; reason: string; status: "active" | "expired" | "revoked" | "consumed";
  revoked_at: Date | null; revoked_by: string | null; revoked_device_id: string | null; revoked_reason: string | null;
  used_at: Date | null; used_operation_id: string | null;
};
const grantSql = `SELECT g.id, g.worker_id, g.mode, g.granted_by, g.granted_device_id, g.granted_at, g.expires_at, g.reason,
  r.revoked_at, r.revoked_by, r.revoked_device_id, r.reason AS revoked_reason,
  m.recorded_at AS used_at, m.operation_id AS used_operation_id,
  CASE WHEN r.grant_id IS NOT NULL THEN 'revoked' WHEN m.operation_id IS NOT NULL THEN 'consumed'
       WHEN g.expires_at <= statement_timestamp() THEN 'expired' ELSE 'active' END AS status
  FROM public.inventory_cost_grants g LEFT JOIN public.inventory_cost_grant_revocations r ON r.grant_id=g.id
  LEFT JOIN public.inventory_movements m ON m.cost_grant_id=g.id AND m.cost_grant_mode='singleUse'`;

const summary = (row: GrantRow) => ({ grantId: row.id, mode: row.mode, status: row.status, expiresAt: row.expires_at });
const audit = (row: GrantRow) => ({ ...summary(row), workerId: row.worker_id, grantedAt: row.granted_at,
  grantedBy: row.granted_by, grantedDeviceId: row.granted_device_id, reason: row.reason,
  revocation: row.revoked_at === null ? null : { actorId: row.revoked_by, deviceId: row.revoked_device_id,
    at: row.revoked_at, reason: row.revoked_reason },
  consumption: row.used_at === null ? null : { operationId: row.used_operation_id, at: row.used_at }
});

function admin(actor: Actor) {
  if (actor.user.role !== "admin" || !has(actor.user, "permissions.manage")) {
    throw ApiError.forbidden("FORBIDDEN", "No tiene permiso para administrar autorizaciones de costo");
  }
}

async function lockWorker(db: Sql, workerId: string) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 1))", [workerId]);
}

async function find(db: Sql, workerId: string, grantId: string) {
  const { rows: [row] } = await db.query<GrantRow>(`${grantSql} WHERE g.worker_id=$1 AND g.id=$2`, [workerId, grantId]);
  return row;
}

export async function costGrant(db: Sql, actor: Actor, grantId: string | undefined) {
  if (actor.user.role === "admin") {
    if (grantId) throw ApiError.validation("Un administrador no usa una autorización de trabajador");
    return null;
  }
  if (!grantId) throw ApiError.forbidden("COST_GRANT_REQUIRED", "Se requiere autorización de costo vigente");
  await lockWorker(db, actor.user.id);
  await activeDevice(db, actor);
  const grant = await find(db, actor.user.id, grantId);
  if (grant?.status !== "active") throw ApiError.forbidden("COST_GRANT_REQUIRED", "Se requiere autorización de costo vigente");
  return { id: grant.id, mode: grant.mode, expiresAt: grant.expires_at };
}

export class CostGrants {
  constructor(private readonly db: InventoryDb) {}

  async mine(actor: Actor) {
    await activeDevice(this.db, actor);
    const { rows } = await this.db.query<GrantRow>(`${grantSql} WHERE g.worker_id=$1 ORDER BY g.granted_at DESC,g.id DESC`, [actor.user.id]);
    return { adminWrite: actor.user.role === "admin" && has(actor.user, "inventory.cost.write"),
      grants: actor.user.role === "worker" ? rows.filter(row => row.status === "active").map(summary) : [] };
  }

  async list(workerId: string, actor: Actor) {
    admin(actor);
    await activeDevice(this.db, actor);
    const { rows } = await this.db.query<GrantRow>(`${grantSql} WHERE g.worker_id=$1 ORDER BY g.granted_at DESC,g.id DESC`, [workerId]);
    return { items: rows.map(audit) };
  }

  async create(workerId: string, input: GrantInput, actor: Actor) {
    admin(actor);
    return transaction(this.db, async client => {
      await lockWorker(client, workerId);
      const device = await activeDevice(client, actor);
      const worker = await client.query("SELECT id FROM public.users WHERE id=$1 AND role_code='worker' AND is_active", [workerId]);
      if (!worker.rowCount) throw ApiError.notFound("WORKER_NOT_FOUND", "Trabajador activo no encontrado");
      const inserted = await client.query(`INSERT INTO public.inventory_cost_grants
        (id,worker_id,mode,granted_by,granted_device_id,granted_at,expires_at,reason)
        SELECT $1,$2,$3,$4,$5,statement_timestamp(),$6::timestamptz,$7
        WHERE $6::timestamptz IS NULL OR $6::timestamptz > statement_timestamp()
        ON CONFLICT (id) DO NOTHING`, [input.grantId, workerId, input.mode, actor.user.id, device,
        "expiresAt" in input ? input.expiresAt : null, input.reason]);
      if (!inserted.rowCount) {
        if ("expiresAt" in input && (await client.query("SELECT 1 WHERE $1::timestamptz <= statement_timestamp()", [input.expiresAt])).rowCount) {
          throw ApiError.validation("El vencimiento debe ser posterior a la hora del servidor");
        }
        throw conflict("COST_GRANT_ID_CONFLICT", "Identificador de autorización ya utilizado");
      }
      return audit((await find(client, workerId, input.grantId))!);
    });
  }

  async revoke(workerId: string, grantId: string, reason: string, actor: Actor) {
    admin(actor);
    return transaction(this.db, async client => {
      await lockWorker(client, workerId);
      const device = await activeDevice(client, actor);
      const grant = await find(client, workerId, grantId);
      if (!grant) throw ApiError.notFound("COST_GRANT_NOT_FOUND", "Autorización no encontrada");
      if (grant.status === "revoked") return audit(grant);
      if (grant.status !== "active") throw conflict("COST_GRANT_NOT_ACTIVE", "La autorización ya no está vigente");
      const inserted = await client.query(`INSERT INTO public.inventory_cost_grant_revocations
        (grant_id,revoked_by,revoked_device_id,reason,revoked_at)
        SELECT $1,$2,$3,$4,statement_timestamp() WHERE $5::timestamptz IS NULL OR $5::timestamptz > statement_timestamp()`,
        [grantId, actor.user.id, device, reason, grant.expires_at]);
      if (!inserted.rowCount) throw conflict("COST_GRANT_NOT_ACTIVE", "La autorización ya no está vigente");
      return audit((await find(client, workerId, grantId))!);
    });
  }
}
