import { createHash } from "node:crypto";
import { activeDevice, transaction, type InventoryDb, type Sql } from "../modules/inventory/inventory-db.js";
import { conflict, type Actor } from "../modules/inventory/inventory.service.js";

export type RecordedAck = { status: "confirmed"; operationId: string; kind: string; recordedAt: string };

/**
 * Confirmación idempotente compartida por los módulos comerciales de la
 * etapa 5. Reutiliza `commercial_receipts` con el mismo esquema de huella que
 * Ventas, de modo que un reintento con el mismo UUID e idéntico contenido
 * devuelve el ACK original y un UUID reutilizado con otro contenido falla.
 */
export function recordOperation<T extends Record<string, unknown>>(db: InventoryDb, kind: string,
  operationId: string, content: unknown, actor: Actor,
  write: (db: Sql, device: string, at: Date) => Promise<T>) {
  return transaction(db, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))", [operationId]);
    const device = await activeDevice(client, actor);
    const fingerprint = createHash("sha256").update(JSON.stringify([
      "commercial-v1", kind, operationId, actor.user.id, device, content
    ])).digest("hex");
    const { rows: [prior] } = await client.query<{ actor_id: string; device_id: string; payload_hash: string;
      ack: RecordedAck }>("SELECT actor_id,device_id,payload_hash,ack FROM public.commercial_receipts WHERE operation_id=$1",
    [operationId]);
    if (prior) {
      if (prior.actor_id !== actor.user.id || prior.device_id !== device || prior.payload_hash !== fingerprint) {
        throw conflict("OPERATION_UUID_CONFLICT", "UUID ya utilizado con otro contenido o identidad");
      }
      return { replay: true, ack: prior.ack };
    }
    await client.query("SELECT 1 FROM public.inventory_movements WHERE operation_id=$1", [operationId])
      .then(result => { if (result.rowCount) throw conflict("OPERATION_UUID_CONFLICT",
        "UUID ya utilizado con otro contenido o identidad"); });
    const { rows: [clock] } = await client.query<{ at: Date }>("SELECT statement_timestamp() AS at");
    const at = clock!.at;
    const result = await write(client, device, at);
    await client.query(`INSERT INTO public.commercial_receipts (operation_id,actor_id,device_id,payload_hash,ack)
      VALUES ($1,$2,$3,$4,$5)`, [operationId, actor.user.id, device, fingerprint,
      JSON.stringify({ status: "confirmed", kind, operationId, recordedAt: at.toISOString(), ...result })]);
    return { replay: false, ack: { status: "confirmed" as const, kind, operationId, recordedAt: at.toISOString(), ...result } };
  });
}

export async function requireOpenJourney(db: Sql, journeyId: string) {
  const result = await db.query("SELECT 1 FROM public.cash_journeys WHERE id=$1 AND closed_at IS NULL FOR SHARE",
    [journeyId]);
  if (!result.rowCount) throw conflict("CASH_JOURNEY_NOT_OPEN", "La jornada seleccionada no está abierta");
}
