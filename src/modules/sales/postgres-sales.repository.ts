import { createHash, randomUUID } from "node:crypto";
import { ApiError } from "../../shared/http/errors.js";
import { activeDevice, transaction, type InventoryDb, type Sql } from "../inventory/inventory-db.js";
import { maxInt } from "../inventory/inventory.schemas.js";
import { conflict, has, type Actor } from "../inventory/inventory.service.js";
import { replayValuation, type LedgerRow } from "../inventory/valuation.js";
import { lockPayment, paymentDetail, paymentHistory, unresolvedPayment, type Method } from "./payment-ledger.js";
import type { HistoryQuery, OpenInput, QuoteInput, ReceivePaymentInput, RefundInput, SaleInput } from "./sales.schemas.js";
import { priceSale, sortItems, type PricedProduct } from "./sales.service.js";

type Kind = "cash.open" | "sale.create" | "payment.receive" | "payment.refund";
type Ack = { status: "confirmed"; operationId: string; kind: Kind; recordedAt: string; journeyId: string;
  saleId?: string; paymentId?: string; totalCents?: number; businessDate?: string;
  refundId?: string; amountCents?: number; method?: Method; receivedAt?: string };
type Receipt = { actor_id: string; device_id: string; payload_hash: string; ack: Ack };
type Journey = { id: string; business_date: string; opened_at: Date };
type Payment = { id: string; journeyId: string; actorId: string; recordedAt: string; method: string; amountCents: number };
type SaleRow = { id: string; journey_id: string; actor_id: string; recorded_at: Date; total_cents: string; payment: Payment | null };
const journeyColumns = "id, business_date::text, opened_at";
const notFound = () => ApiError.notFound("SALE_NOT_FOUND", "Venta no encontrada");
const ackNotFound = () => ApiError.notFound("ACK_NOT_FOUND", "Confirmación no encontrada");
const uuidConflict = () => conflict("OPERATION_UUID_CONFLICT", "UUID ya utilizado con otro contenido o identidad");
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const summary = (s: SaleRow) => ({ saleId: s.id, journeyId: s.journey_id, actorId: s.actor_id,
  recordedAt: s.recorded_at.toISOString(), totalCents: Number(s.total_cents), payment: s.payment });
const saleSelect = `SELECT s.id,s.journey_id,s.actor_id,s.recorded_at,s.total_cents,
  CASE WHEN p.id IS NOT NULL THEN jsonb_build_object('id',p.id,'journeyId',p.journey_id,
  'actorId',p.actor_id,'recordedAt',to_char(p.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'method',p.method,'amountCents',p.amount_cents)
  WHEN rp.id IS NOT NULL THEN jsonb_build_object('id',rp.id,'journeyId',rp.journey_id,'actorId',rp.actor_id,
  'recordedAt',to_char(rp.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'method',rp.method,'amountCents',s.total_cents) END AS payment
  FROM public.sales s LEFT JOIN public.sale_payments p ON p.sale_id=s.id
  LEFT JOIN public.received_payments rp ON rp.id=s.received_payment_id`;

async function requireJourney(db: Sql, id: string) {
  const result = await db.query("SELECT 1 FROM public.cash_journeys WHERE id=$1 AND closed_at IS NULL", [id]);
  if (!result.rowCount) throw conflict("CASH_JOURNEY_NOT_OPEN", "La jornada seleccionada no está abierta");
}

async function pricedProducts(db: Sql, ids: string[]) {
  const { rows } = await db.query<PricedProduct>(`SELECT p.id,p.code,p.name,v.version,v.unit_price_cents,v.promotions
    FROM public.catalog_products p JOIN public.catalog_categories c ON c.id=p.category_id
    CROSS JOIN LATERAL (SELECT version,unit_price_cents,promotions FROM public.catalog_price_versions
      WHERE product_id=p.id ORDER BY version DESC LIMIT 1) v
    WHERE p.id=ANY($1::uuid[]) AND p.is_active AND c.is_active`, [ids]);
  return rows;
}

export class PostgresSalesRepository {
  constructor(private readonly db: InventoryDb) {}

  async quote(input: QuoteInput) {
    return priceSale(input, await pricedProducts(this.db, input.items.map(item => item.productId)));
  }

  async currentJourney() {
    const { rows: [row] } = await this.db.query<Journey>(`SELECT ${journeyColumns} FROM public.cash_journeys WHERE closed_at IS NULL`);
    return { journey: row ? { journeyId: row.id, status: "open" as const, businessDate: row.business_date,
      openedAt: row.opened_at.toISOString() } : null };
  }

  open(input: OpenInput, actor: Actor) {
    return this.record("cash.open", input.operationId, input.initialCashCents, actor, async (db, device, at) => {
      const { rows: [row] } = await db.query<Journey>(`INSERT INTO public.cash_journeys
        (id,business_date,initial_cash_cents,opened_by,device_id,opened_at)
        VALUES ($1,($2::timestamptz AT TIME ZONE 'America/Guayaquil')::date,$3,$4,$5,$2)
        ON CONFLICT DO NOTHING RETURNING ${journeyColumns}`,
      [input.operationId, at, input.initialCashCents, actor.user.id, device]);
      if (!row) throw conflict("CASH_JOURNEY_ALREADY_OPEN", "Ya existe una jornada abierta; consulte la jornada común");
      return { journeyId: row.id, businessDate: row.business_date };
    });
  }

  create(input: SaleInput, actor: Actor) {
    const sorted = sortItems(input.items);
    const paymentId = "paymentId" in input ? input.paymentId : undefined;
    const canonical = [input.journeyId, sorted.map(i => [i.productId, i.quantity, i.priceVersion]), input.totalCents,
      paymentId ?? ("payment" in input && input.payment ? [input.payment.method, input.payment.amountCents] : null)];
    return this.record("sale.create", input.operationId, canonical, actor, async (db, device, at) => {
      if (!paymentId) throw conflict("PAYMENT_REQUIRED", "Registre primero el cobro recibido y envíe paymentId");
      await requireJourney(db, input.journeyId);
      const scope = actor.user.role === "admin" && has(actor.user, "sales.read.all") ? null : actor.user.id;
      const payment = await unresolvedPayment(db, paymentId, scope);
      if (payment.journeyId !== input.journeyId) throw conflict("PAYMENT_JOURNEY_MISMATCH", "El cobro pertenece a otra jornada");
      const ids = sorted.map(item => item.productId);
      // Same product lock as inventory and catalog. Read versions in a new statement after waiting.
      await db.query("SELECT id FROM public.catalog_products WHERE id=ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE", [ids]);
      const { items, totalCents } = priceSale(input, await pricedProducts(db, ids));
      if (payment.balanceCents !== totalCents) {
        throw conflict("PAYMENT_AMOUNT_MISMATCH", "El saldo del cobro debe coincidir exactamente con el total cotizado");
      }
      const { rows } = await db.query<LedgerRow & { product_id: string; version: number }>(`SELECT product_id,version,
        operation_id,kind,stock_before,stock_after,quantity,reference_operation_id,cost_unit_10000::text,cost_total_cents::text
        FROM public.inventory_movements WHERE product_id=ANY($1::uuid[]) ORDER BY product_id,version`, [ids]);
      const ledger = new Map<string, typeof rows>();
      for (const row of rows) {
        const history = ledger.get(row.product_id);
        if (history) history.push(row);
        else ledger.set(row.product_id, [row]);
      }
      await db.query(`INSERT INTO public.sales (id,journey_id,actor_id,device_id,recorded_at,total_cents,received_payment_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`, [input.operationId, input.journeyId, actor.user.id, device, at, totalCents, paymentId]);
      for (const item of items) {
        const history = ledger.get(item.productId) ?? [];
        const latest = history.at(-1);
        const stock = latest?.stock_after ?? 0, version = latest?.version ?? 0;
        if (stock < item.quantity) throw conflict("INSUFFICIENT_STOCK", "Existencias insuficientes para confirmar la venta");
        if (version >= maxInt) throw conflict("INVENTORY_LIMIT", "Límite de versiones de inventario alcanzado");
        // This UUID is an internal movement ID, not another client operation.
        const movementId = randomUUID();
        const outflow: LedgerRow = { operation_id: movementId, kind: "sale", stock_before: stock, stock_after: stock - item.quantity,
          quantity: item.quantity, reference_operation_id: null, cost_unit_10000: null, cost_total_cents: null };
        const step = replayValuation([...history, outflow]).steps.at(-1)!;
        const historicalCost = step.outflowValue10000 ? JSON.stringify({ status: "known",
          exactUnitCost10000: step.valuationBefore.average!.exactUnitCost10000, exactTotalCost10000: step.outflowValue10000 }) : null;
        await db.query(`INSERT INTO public.inventory_movements (operation_id,payload_hash,product_id,actor_id,device_id,session_id,
          version,kind,reason,occurred_at,quantity,stock_before,stock_after,recorded_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,'sale','Venta directa',$8,$9,$10,$11,$8)`,
        [movementId, hash(["sale-movement-v1", input.operationId, item.productId]), item.productId, actor.user.id, device,
          actor.sessionId, version + 1, at, item.quantity, stock, outflow.stock_after]);
        await db.query(`INSERT INTO public.sale_items (sale_id,product_id,product_code,product_name,price_version,unit_price_cents,
          quantity,subtotal_cents,breakdown,movement_id,historical_cost) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [input.operationId, item.productId, item.productCode, item.productName, item.priceVersion, item.unitPriceCents,
          item.quantity, item.subtotalCents, JSON.stringify(item.breakdown), movementId, historicalCost]);
      }
      return { journeyId: input.journeyId, saleId: input.operationId, totalCents, paymentId };
    }, paymentId);
  }

  receivePayment(input: ReceivePaymentInput, actor: Actor) {
    const { operationId, journeyId, method, amountCents, receivedAt } = input;
    return this.record("payment.receive", operationId, [journeyId, method, amountCents, receivedAt], actor, async (db, device, at) => {
      await requireJourney(db, journeyId);
      await db.query(`INSERT INTO public.received_payments
        (id,journey_id,actor_id,device_id,session_id,received_at,recorded_at,method,amount_cents) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [operationId, journeyId, actor.user.id, device, actor.sessionId, receivedAt, at, method, amountCents]);
      return { journeyId, paymentId: operationId, method, amountCents, receivedAt };
    });
  }

  refundPayment(paymentId: string, input: RefundInput, actor: Actor) {
    if (actor.user.role !== "admin" || !has(actor.user, "sales.payments.refund")) {
      throw ApiError.forbidden("FORBIDDEN", "Solo un administrador autorizado puede registrar devoluciones");
    }
    const { operationId, amountCents, reason } = input;
    return this.record("payment.refund", operationId, [paymentId, amountCents, reason], actor, async (db, device, at) => {
      const payment = await unresolvedPayment(db, paymentId, null);
      await requireJourney(db, payment.journeyId);
      if (amountCents > payment.balanceCents) throw conflict("REFUND_EXCEEDS_BALANCE", "La devolución supera el saldo del cobro");
      await db.query(`INSERT INTO public.received_payment_refunds
        (id,payment_id,actor_id,device_id,session_id,recorded_at,amount_cents,reason) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [operationId, paymentId, actor.user.id, device, actor.sessionId, at, amountCents, reason]);
      return { journeyId: payment.journeyId, paymentId, refundId: operationId, method: payment.method, amountCents };
    }, paymentId);
  }

  async paymentHistory(input: HistoryQuery, scope: string | null, actor: Actor) {
    await activeDevice(this.db, actor);
    return paymentHistory(this.db, input, scope);
  }

  async paymentDetail(id: string, scope: string | null, actor: Actor) {
    await activeDevice(this.db, actor);
    return paymentDetail(this.db, id, scope);
  }

  private record(kind: Kind, operationId: string, content: unknown, actor: Actor,
    write: (db: Sql, device: string, at: Date) => Promise<Omit<Ack, "status" | "operationId" | "kind" | "recordedAt">>,
    paymentLockId?: string) {
    return transaction(this.db, async db => {
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))", [operationId]);
      const device = await activeDevice(db, actor);
      const fingerprint = hash(["commercial-v1", kind, operationId, actor.user.id, device, content]);
      const { rows: [prior] } = await db.query<Receipt>(`SELECT actor_id,device_id,payload_hash,ack
        FROM public.commercial_receipts WHERE operation_id=$1`, [operationId]);
      if (prior) {
        if (prior.actor_id !== actor.user.id || prior.device_id !== device || prior.payload_hash !== fingerprint) throw uuidConflict();
        return { replay: true, ack: prior.ack };
      }
      if ((await db.query("SELECT 1 FROM public.inventory_movements WHERE operation_id=$1", [operationId])).rowCount) {
        throw uuidConflict();
      }
      if (paymentLockId) await lockPayment(db, paymentLockId);
      const { rows: [time] } = await db.query<{ at: Date }>("SELECT statement_timestamp() AS at");
      const at = time!.at;
      const result = await write(db, device, at);
      await activeDevice(db, actor);
      const ack: Ack = { status: "confirmed", kind, operationId, recordedAt: at.toISOString(), ...result };
      await db.query(`INSERT INTO public.commercial_receipts (operation_id,actor_id,device_id,payload_hash,ack)
        VALUES ($1,$2,$3,$4,$5)`, [operationId, actor.user.id, device, fingerprint, JSON.stringify(ack)]);
      return { replay: false, ack };
    });
  }

  async lookupAck(operationId: string, actor: Actor) {
    const device = await activeDevice(this.db, actor);
    const { rows: [row] } = await this.db.query<Pick<Receipt, "ack">>(`SELECT ack FROM public.commercial_receipts
      WHERE operation_id=$1 AND actor_id=$2 AND device_id=$3`, [operationId, actor.user.id, device]);
    if (!row) throw ackNotFound();
    return row.ack;
  }

  async history(input: HistoryQuery, actorId: string | null) {
    const { rows } = await this.db.query<SaleRow>(`${saleSelect} WHERE ($1::uuid IS NULL OR s.actor_id=$1)
      AND ($2::uuid IS NULL OR (s.recorded_at,s.id)<(SELECT recorded_at,id FROM public.sales WHERE id=$2
        AND ($1::uuid IS NULL OR actor_id=$1))) ORDER BY s.recorded_at DESC,s.id DESC LIMIT $3`,
    [actorId, input.before ?? null, input.limit + 1]);
    const items = rows.slice(0, input.limit).map(summary);
    return { items, nextCursor: rows.length > input.limit ? items.at(-1)!.saleId : null };
  }

  async detail(id: string, actorId: string | null, canReadCost: boolean) {
    const { rows: [row] } = await this.db.query<SaleRow>(`${saleSelect} WHERE s.id=$1 AND ($2::uuid IS NULL OR s.actor_id=$2)`, [id, actorId]);
    if (!row) throw notFound();
    const { rows: items } = await this.db.query<{ subtotalCents: string } & Record<string, unknown>>(`SELECT product_id AS "productId",product_code AS "productCode",
      product_name AS "productName",quantity,price_version AS "priceVersion",unit_price_cents AS "unitPriceCents",
      subtotal_cents::text AS "subtotalCents",breakdown,movement_id AS "movementId"
      ${canReadCost ? `,coalesce(historical_cost,'{"status":"provisional","exactUnitCost10000":null,"exactTotalCost10000":null}'::jsonb) AS "historicalCost"` : ""}
      FROM public.sale_items WHERE sale_id=$1 ORDER BY product_id`, [id]);
    return { ...summary(row), items: items.map(item => ({ ...item, subtotalCents: Number(item.subtotalCents) })) };
  }
}

export type SalesRepository = Pick<PostgresSalesRepository, "quote" | "currentJourney" | "open" | "create" |
  "lookupAck" | "history" | "detail" | "receivePayment" | "refundPayment" | "paymentHistory" | "paymentDetail">;
