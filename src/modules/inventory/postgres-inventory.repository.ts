import { ApiError } from "../../shared/http/errors.js";
import { CostGrants, costGrant } from "./cost-grants.js";
import { activeDevice, transaction, type InventoryDb } from "./inventory-db.js";
import { applyMovement, authorizeMovement, conflict, entryCost, movementHash, productNotFound,
  type Actor, type Operation } from "./inventory.service.js";
import { replayValuation, type LedgerRow } from "./valuation.js";

type Receipt = { operation_id: string; product_id: string; version: number; recorded_at: Date };
type Movement = LedgerRow & Omit<Receipt, "recorded_at"> & { actor_id: string; device_id: string;
  recorded_at: string; occurred_at: string; reason: string; cost_grant_id: string | null };
type Product = { id: string; code: string; name: string; category_id: string; is_active: boolean;
  stock_alert_threshold: number; ledger: Movement[] };
type Visibility = { includeInactive: boolean; canReadCost: boolean };
type ListOptions = Visibility & { after?: string; limit: number };
type HistoryOptions = Visibility & { beforeVersion?: number; asOfVersion?: number; limit: number; actorId: string | null };

// One SQL snapshot per read, including all input events needed for exact replay.
const productColumns = "p.id, p.code, p.name, p.category_id, p.is_active, p.stock_alert_threshold";
const withLedger = `SELECT p.*, coalesce((SELECT jsonb_agg(to_jsonb(m) ORDER BY m.version) FROM (
  SELECT operation_id, product_id, actor_id, device_id, version, recorded_at, kind, reason, occurred_at,
    reference_operation_id, stock_before, stock_after, quantity, cost_unit_10000::text, cost_total_cents::text, cost_grant_id
  FROM public.inventory_movements WHERE product_id=p.id
) m), '[]'::jsonb) AS ledger FROM page p ORDER BY p.id`;

function stockView(row: Product, canReadCost: boolean) {
  const latest = row.ledger.at(-1);
  const stock = latest?.stock_after ?? 0;
  const { valuation, unresolvedEntries } = replayValuation(row.ledger);
  return {
    productId: row.id, code: row.code, name: row.name, categoryId: row.category_id, isActive: row.is_active,
    stock, stockAlertThreshold: row.stock_alert_threshold, lowStock: row.is_active && stock <= row.stock_alert_threshold,
    version: latest?.version ?? 0, lastMovementAt: latest ? new Date(latest.recorded_at).toISOString() : null,
    valuationStatus: valuation.status, hasUnresolvedCosts: unresolvedEntries > 0,
    ...(canReadCost ? { valuation } : {})
  };
}

function ack(row: Receipt) {
  return { status: "confirmed" as const, operationId: row.operation_id, productId: row.product_id,
    version: row.version, recordedAt: row.recorded_at.toISOString() };
}

export class PostgresInventoryRepository {
  readonly grants: CostGrants;
  constructor(private readonly db: InventoryDb) { this.grants = new CostGrants(db); }

  async list(options: ListOptions) {
    const { rows } = await this.db.query<Product>(`WITH page AS MATERIALIZED (SELECT ${productColumns}
      FROM public.catalog_products p WHERE ($1 OR p.is_active) AND ($2::uuid IS NULL OR p.id>$2) ORDER BY p.id LIMIT $3)
      ${withLedger}`, [options.includeInactive, options.after ?? null, options.limit + 1]);
    const items = rows.slice(0, options.limit).map(row => stockView(row, options.canReadCost));
    return { items, nextCursor: rows.length > options.limit ? items.at(-1)!.productId : null };
  }

  private async product(productId: string, includeInactive: boolean) {
    const { rows: [row] } = await this.db.query<Product>(`WITH page AS (SELECT ${productColumns}
      FROM public.catalog_products p WHERE p.id=$1 AND ($2 OR p.is_active)) ${withLedger}`, [productId, includeInactive]);
    if (!row) throw productNotFound();
    return row;
  }

  async get(productId: string, options: Visibility) {
    return stockView(await this.product(productId, options.includeInactive), options.canReadCost);
  }

  async history(productId: string, options: HistoryOptions) {
    const { ledger } = await this.product(productId, options.includeInactive);
    const latest = ledger.at(-1)?.version ?? 0;
    const asOfVersion = options.asOfVersion ?? latest;
    if (asOfVersion > latest) throw ApiError.validation("Versión de valoración inexistente");
    const rows = ledger.filter(row => row.version <= asOfVersion);
    const { steps } = replayValuation(rows);
    const items = [];
    for (let index = rows.length - 1; index >= 0 && items.length <= options.limit; index--) {
      const row = rows[index]!, step = steps[index]!;
      if ((options.beforeVersion !== undefined && row.version >= options.beforeVersion) ||
          (options.actorId !== null && row.actor_id !== options.actorId)) continue;
      items.push({ operationId: row.operation_id, productId, version: row.version, recordedAt: new Date(row.recorded_at).toISOString(),
        kind: row.kind, actorId: row.actor_id, deviceId: row.device_id, reason: row.reason, occurredAt: new Date(row.occurred_at).toISOString(),
        referenceOperationId: row.reference_operation_id, quantity: row.quantity, stockBefore: row.stock_before, stockAfter: row.stock_after,
        valuationStatus: step.valuationStatus, entryCostStatus: step.entryCostStatus, completionOperationId: step.completionOperationId,
        ...(options.canReadCost ? { cost: step.cost, valuationBefore: step.valuationBefore, valuationAfter: step.valuationAfter,
          outflowValue10000: step.outflowValue10000, costGrantId: row.cost_grant_id } : {}) });
    }
    return { asOfVersion, items: items.slice(0, options.limit), nextCursor: items[options.limit] ? items[options.limit - 1]!.version : null };
  }

  async lookupAck(operationId: string, actor: Actor) {
    const device = await activeDevice(this.db, actor);
    const { rows: [row] } = await this.db.query<Receipt>(`SELECT operation_id, product_id, version, recorded_at
      FROM public.inventory_movements WHERE operation_id=$1 AND actor_id=$2 AND device_id=$3 AND kind<>'sale'`, [operationId, actor.user.id, device]);
    if (!row) throw ApiError.notFound("ACK_NOT_FOUND", "Confirmación no encontrada");
    return ack(row);
  }

  async record(productId: string, input: Operation, actor: Actor) {
    return transaction(this.db, async client => {
      // Serialize UUID globally, then product versions, then any worker grant.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))", [input.operationId]);
      const deviceId = await activeDevice(client, actor);
      const hash = movementHash(productId, actor.user.id, deviceId, input);
      const { rows: [prior] } = await client.query<Receipt & { payload_hash: string; actor_id: string; device_id: string }>(`SELECT
        operation_id, product_id, version, recorded_at, payload_hash, actor_id, device_id
        FROM public.inventory_movements WHERE operation_id=$1`, [input.operationId]);
      if (prior) {
        if (prior.actor_id !== actor.user.id || prior.device_id !== deviceId || prior.payload_hash !== hash) {
          throw conflict("OPERATION_UUID_CONFLICT", "UUID ya utilizado con otro contenido o identidad");
        }
        return { replay: true, ack: ack(prior) };
      }
      if ((await client.query("SELECT 1 FROM public.commercial_receipts WHERE operation_id=$1", [input.operationId])).rowCount) {
        throw conflict("OPERATION_UUID_CONFLICT", "UUID ya utilizado con otro contenido o identidad");
      }
      authorizeMovement(input, actor.user);
      const product = await client.query<{ is_active: boolean }>(`SELECT is_active FROM public.catalog_products WHERE id=$1 FOR NO KEY UPDATE`, [productId]);
      const { unit, cents } = entryCost(input);
      const grant = unit !== null || cents !== null ? await costGrant(client, actor, "grantId" in input ? input.grantId : undefined) : null;
      const completion = input.kind === "costCompletion";
      if (!product.rows[0] || (!completion && !product.rows[0].is_active)) throw productNotFound();
      const { rows: [latest] } = await client.query<{ version: number; stock: number }>(`SELECT version, stock_after AS stock
        FROM public.inventory_movements WHERE product_id=$1 ORDER BY version DESC LIMIT 1`, [productId]);
      const before = latest ?? { version: 0, stock: 0 };
      const after = applyMovement(before, input);
      if (input.referenceOperationId) {
        const { rows: [ref] } = await client.query<{ kind: string; has_cost: boolean; completed: boolean }>(`SELECT m.kind,
          num_nonnulls(m.cost_unit_10000,m.cost_total_cents)>0 AS has_cost,
          EXISTS(SELECT 1 FROM public.inventory_movements c WHERE c.kind='costCompletion' AND c.reference_operation_id=m.operation_id) AS completed
          FROM public.inventory_movements m WHERE m.product_id=$1 AND m.operation_id=$2`, [productId, input.referenceOperationId]);
        if (completion) {
          if (!ref || !["purchase", "production"].includes(ref.kind)) {
            throw ApiError.notFound("COST_ENTRY_NOT_FOUND", "No se encontró la entrada de compra o producción");
          }
          if (ref.has_cost || ref.completed) throw conflict("ENTRY_COST_ALREADY_RECORDED", "La entrada ya tiene costo registrado");
        } else if (!ref) throw ApiError.validation("La referencia no identifica un movimiento anterior del producto");
      }
      await activeDevice(client, actor);
      const inserted = await client.query<Receipt>(`INSERT INTO public.inventory_movements (
        operation_id, payload_hash, product_id, actor_id, device_id, session_id, version, kind, reason,
        occurred_at, reference_operation_id, quantity, stock_before, stock_after, cost_unit_10000,
        cost_total_cents, cost_grant_id, cost_grant_mode, recorded_at
      ) SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,coalesce($10::timestamptz,statement_timestamp()),$11,$12,$13,$14,$15,$16,$17,$18,
        statement_timestamp() WHERE $19::timestamptz IS NULL OR $19::timestamptz > statement_timestamp()
        RETURNING operation_id, product_id, version, recorded_at`, [input.operationId, hash, productId, actor.user.id,
        deviceId, actor.sessionId, after.version, input.kind, input.reason, completion ? null : input.occurredAt,
        input.referenceOperationId ?? null, completion ? 0 : input.quantity, before.stock, after.stock, after.unit, after.cents,
        grant?.id ?? null, grant?.mode ?? null, grant?.expiresAt ?? null]);
      if (!inserted.rows[0]) throw ApiError.forbidden("COST_GRANT_REQUIRED", "Se requiere autorización de costo vigente");
      return { replay: false, ack: ack(inserted.rows[0]) };
    });
  }
}

export type InventoryRepository = Pick<PostgresInventoryRepository, "list" | "get" | "history" | "record" | "lookupAck"> & {
  grants: Pick<CostGrants, "mine" | "list" | "create" | "revoke">;
};
