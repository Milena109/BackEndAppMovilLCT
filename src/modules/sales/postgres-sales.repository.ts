import { createHash, randomUUID } from "node:crypto";
import { ApiError } from "../../shared/http/errors.js";
import { activeDevice, transaction, type InventoryDb, type Sql } from "../inventory/inventory-db.js";
import { maxInt } from "../inventory/inventory.schemas.js";
import { conflict, has, type Actor } from "../inventory/inventory.service.js";
import { replayValuation, type LedgerRow } from "../inventory/valuation.js";
import { lockPayment, paymentDetail, paymentHistory, unresolvedPayment, type Method } from "./payment-ledger.js";
import type { AnnulmentDecisionInput, AnnulmentQuery, AnnulmentRequestInput, HistoryQuery, OpenInput, QuoteInput,
  ReceivePaymentInput, RefundInput, SaleInput, SaleReturnInput } from "./sales.schemas.js";
import { priceSale, sortItems, type PricedProduct } from "./sales.service.js";

type Kind = "cash.open" | "sale.create" | "payment.receive" | "payment.refund" | "annulment.request" |
  "annulment.approve" | "annulment.reject" | "sale.return";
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
  // El bloqueo compartido impide cerrar la jornada entre la validación y el
  // registro; el cierre toma FOR UPDATE y espera a las operaciones en curso.
  const result = await db.query("SELECT 1 FROM public.cash_journeys WHERE id=$1 AND closed_at IS NULL FOR SHARE", [id]);
  if (!result.rowCount) throw conflict("CASH_JOURNEY_NOT_OPEN", "La jornada seleccionada no está abierta");
}

const REASON_LABELS: Record<string, string> = {
  wrong_record: "Registro equivocado", customer_cancelled: "Cliente canceló la compra",
  wrong_product: "Producto incorrecto", wrong_quantity: "Cantidad incorrecta",
  wrong_payment_method: "Método de pago incorrecto", duplicate_sale: "Venta duplicada", other: "Otro"
};

function refundReason(reason: string, notes?: string | null) {
  const label = REASON_LABELS[reason] ?? "Anulación";
  return (notes ? `${label}: ${notes}` : label).slice(0, 500);
}

async function restoreStock(db: Sql, saleId: string, items: { product_id: string; quantity: number }[],
  reason: string, actor: Actor, device: string, at: Date) {
  if (!items.length) return;
  const ids = items.map(item => item.product_id).sort();
  await db.query("SELECT id FROM public.catalog_products WHERE id=ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE", [ids]);
  // La referencia debe ser el movimiento de salida original de la venta, no la venta.
  const { rows: origins } = await db.query<{ product_id: string; movement_id: string }>(
    "SELECT product_id,movement_id FROM public.sale_items WHERE sale_id=$1", [saleId]);
  const origin = new Map(origins.map(row => [row.product_id, row.movement_id]));
  for (const item of items) {
    const { rows: [latest] } = await db.query<{ version: number; stock_after: number }>(`SELECT version,stock_after
      FROM public.inventory_movements WHERE product_id=$1 ORDER BY version DESC LIMIT 1`, [item.product_id]);
    const version = latest?.version ?? 0, stock = latest?.stock_after ?? 0;
    if (version >= maxInt) throw conflict("INVENTORY_LIMIT", "Límite de versiones de inventario alcanzado");
    const movementId = randomUUID();
    await db.query(`INSERT INTO public.inventory_movements (operation_id,payload_hash,product_id,actor_id,device_id,
      session_id,version,kind,reason,occurred_at,quantity,stock_before,stock_after,recorded_at,reference_operation_id,
      ledger_format)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'surplus',$8,$9,$10,$11,$12,$9,$13,1)`,
    [movementId, hash(["return-movement-v1", saleId, item.product_id]), item.product_id, actor.user.id, device,
      actor.sessionId, version + 1, reason, at, item.quantity, stock, stock + item.quantity,
      origin.get(item.product_id) ?? null]);
  }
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

  requestAnnulment(saleId: string, input: AnnulmentRequestInput, actor: Actor) {
    return this.record("annulment.request", input.operationId, [saleId, input.reason, input.notes ?? null], actor,
      async (db, device, at) => {
        const { rows: [sale] } = await db.query<{ actor_id: string; journey_id: string }>("SELECT actor_id,journey_id FROM public.sales WHERE id=$1",
          [saleId]);
        if (!sale) throw notFound();
        if (actor.user.role !== "admin" && sale.actor_id !== actor.user.id) {
          throw ApiError.forbidden("FORBIDDEN", "Solo puede solicitar la anulación de sus propias ventas");
        }
        const { rows: [payment] } = await db.query<{ amount_cents: string; refunded_cents: string }>(`SELECT
          p.amount_cents::text,coalesce((SELECT sum(amount_cents) FROM public.received_payment_refunds
            WHERE payment_id=p.id),0)::text AS refunded_cents
          FROM public.sales s JOIN public.received_payments p ON p.id=s.received_payment_id WHERE s.id=$1`, [saleId]);
        if (!payment) throw conflict("SALE_NOT_CONFIRMED", "La venta no tiene un cobro confirmado");
        if (Number(payment.refunded_cents) >= Number(payment.amount_cents)) {
          throw conflict("SALE_ALREADY_RETURNED", "La venta ya fue devuelta en su totalidad");
        }
        await db.query(`INSERT INTO public.sale_annulment_requests (id,sale_id,requested_by,device_id,session_id,
          reason,notes,status,requested_at) VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8)`,
        [input.operationId, saleId, actor.user.id, device, actor.sessionId, input.reason, input.notes ?? null, at]);
        return { journeyId: sale.journey_id, requestId: input.operationId, saleId, status: "pending" as const, reason: input.reason };
      });
  }

  decideAnnulment(requestId: string, input: AnnulmentDecisionInput, actor: Actor) {
    if (actor.user.role !== "admin" || !has(actor.user, "cancellations.authorize")) {
      throw ApiError.forbidden("FORBIDDEN", "Solo un administrador autorizado decide las anulaciones");
    }
    const { action } = input;
    const kind = action === "approve" ? "annulment.approve" : "annulment.reject";
    const restock = input.action === "approve" ? [...input.restock].sort((a, b) => a.productId.localeCompare(b.productId)) : [];
    const fingerprintContent = [requestId, action, input.notes ?? null, ...(action === "approve" ? [restock] : [])];
    return this.record(kind, input.operationId, fingerprintContent, actor,
      async (db, device, at) => {
        const { rows: [request] } = await db.query<{ id: string; sale_id: string; status: string; reason: string;
          notes: string | null; received_payment_id: string; journey_id: string }>(`SELECT r.id,r.sale_id,r.status,r.reason,r.notes,
          s.received_payment_id,s.journey_id FROM public.sale_annulment_requests r JOIN public.sales s ON s.id=r.sale_id
          WHERE r.id=$1 FOR UPDATE OF r`, [requestId]);
        if (!request) throw ApiError.notFound("ANNULMENT_NOT_FOUND", "Solicitud de anulación no encontrada");
        if (request.status !== "pending") throw conflict("ANNULMENT_NOT_PENDING", "La solicitud ya fue resuelta");
        if (action === "reject") {
          await db.query(`UPDATE public.sale_annulment_requests SET status='rejected',decided_by=$2,decided_at=$3,
            decision_notes=$4 WHERE id=$1`, [requestId, actor.user.id, at, input.notes ?? null]);
          return { journeyId: request.journey_id, requestId, saleId: request.sale_id, status: "rejected" as const };
        }
        const paymentId = request.received_payment_id;
        await lockPayment(db, paymentId);
        const { rows: [payment] } = await db.query<{ method: Method; amount_cents: string; refunded_cents: string }>(
          `SELECT p.method,p.amount_cents::text,coalesce((SELECT sum(amount_cents) FROM public.received_payment_refunds
            WHERE payment_id=p.id),0)::text AS refunded_cents FROM public.received_payments p WHERE p.id=$1`, [paymentId]);
        const amountCents = Number(payment.amount_cents) - Number(payment.refunded_cents);
        if (amountCents <= 0) throw conflict("SALE_ALREADY_RETURNED", "La venta ya fue devuelta en su totalidad");
        const { rows: priorReturn } = await db.query("SELECT 1 FROM public.sale_returns WHERE sale_id=$1",
          [request.sale_id]);
        if (priorReturn.length) {
          throw conflict("SALE_HAS_RETURNS", "La venta ya tiene devoluciones parciales; regístrelas como devolución");
        }
        const { rows: items } = await db.query<{ product_id: string; quantity: number; subtotal_cents: string }>(
          "SELECT product_id,quantity,subtotal_cents::text FROM public.sale_items WHERE sale_id=$1 ORDER BY product_id",
          [request.sale_id]);
        const sold = new Map(items.map(item => [item.product_id, item.quantity]));
        const quantities = new Map(restock.map(item => [item.productId, item.quantity]));
        for (const { productId, quantity } of restock) {
          const maximum = sold.get(productId);
          if (maximum === undefined) throw conflict("SALE_ITEM_NOT_FOUND", "El producto no pertenece a la venta");
          if (quantity > maximum) throw conflict("RESTOCK_EXCEEDS_SOLD_QUANTITY", "La cantidad a reincorporar supera la vendida");
        }
        const reason = refundReason(request.reason, request.notes);
        await db.query(`INSERT INTO public.received_payment_refunds (id,payment_id,actor_id,device_id,session_id,
          recorded_at,amount_cents,reason) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [input.operationId, paymentId, actor.user.id, device, actor.sessionId, at, amountCents, reason]);
        const returnId = randomUUID();
        await db.query(`INSERT INTO public.sale_returns (id,sale_id,request_id,refund_id,actor_id,device_id,session_id,
          recorded_at,amount_cents,reason,kind) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'annulment')`,
        [returnId, request.sale_id, requestId, input.operationId, actor.user.id, device, actor.sessionId, at,
          amountCents, reason]);
        // Keep complete financial return lines; inventory movements record exact restored quantities.
        for (const item of items) {
          await db.query(`INSERT INTO public.sale_return_items (return_id,product_id,quantity,sellable,subtotal_cents)
            VALUES ($1,$2,$3,$4,$5)`, [returnId, item.product_id, item.quantity,
            quantities.get(item.product_id) === item.quantity, Number(item.subtotal_cents)]);
        }
        await restoreStock(db, request.sale_id, restock.map(({ productId, quantity }) => ({ product_id: productId, quantity })),
          "Anulación de venta", actor, device, at);
        await db.query(`UPDATE public.sale_annulment_requests SET status='approved',decided_by=$2,decided_at=$3,
          decision_notes=$4 WHERE id=$1`, [requestId, actor.user.id, at, input.notes ?? null]);
        return { journeyId: request.journey_id, requestId, saleId: request.sale_id, status: "approved" as const, refundId: input.operationId,
          amountCents, method: payment.method, restoredItems: restock.length };
      });
  }

  returnSale(saleId: string, input: SaleReturnInput, actor: Actor) {
    if (actor.user.role !== "admin" || !has(actor.user, "cancellations.authorize")) {
      throw ApiError.forbidden("FORBIDDEN", "Solo un administrador autorizado registra devoluciones");
    }
    const sorted = [...input.items].sort((a, b) => a.productId.localeCompare(b.productId));
    return this.record("sale.return", input.operationId, [saleId, input.reason, sorted], actor,
      async (db, device, at) => {
        const { rows: [sale] } = await db.query<{ received_payment_id: string; journey_id: string }>(
          "SELECT received_payment_id,journey_id FROM public.sales WHERE id=$1", [saleId]);
        if (!sale) throw notFound();
        await lockPayment(db, sale.received_payment_id);
        const { rows: [payment] } = await db.query<{ method: Method; amount_cents: string; refunded_cents: string }>(
          `SELECT p.method,p.amount_cents::text,coalesce((SELECT sum(amount_cents) FROM public.received_payment_refunds
            WHERE payment_id=p.id),0)::text AS refunded_cents FROM public.received_payments p WHERE p.id=$1`,
          [sale.received_payment_id]);
        const balance = Number(payment.amount_cents) - Number(payment.refunded_cents);
        const { rows: lines } = await db.query<{ product_id: string; quantity: number; subtotal_cents: string;
          returned: boolean }>(`SELECT si.product_id,si.quantity,si.subtotal_cents::text,
          EXISTS(SELECT 1 FROM public.sale_return_items ri JOIN public.sale_returns r ON r.id=ri.return_id
            WHERE r.sale_id=si.sale_id AND ri.product_id=si.product_id) AS returned
          FROM public.sale_items si WHERE si.sale_id=$1 ORDER BY si.product_id`, [saleId]);
        const byProduct = new Map(lines.map(line => [line.product_id, line]));
        let amountCents = 0;
        const restored: { product_id: string; quantity: number }[] = [];
        for (const item of sorted) {
          const line = byProduct.get(item.productId);
          if (!line) throw conflict("SALE_ITEM_NOT_FOUND", "El producto no pertenece a la venta");
          if (line.returned) throw conflict("SALE_ITEM_ALREADY_RETURNED", "El producto ya fue devuelto");
          amountCents += Number(line.subtotal_cents);
          if (item.sellable) restored.push({ product_id: line.product_id, quantity: line.quantity });
        }
        if (amountCents > balance) {
          throw conflict("REFUND_EXCEEDS_BALANCE", "La devolución supera el saldo disponible del cobro");
        }
        const reason = input.reason;
        await db.query(`INSERT INTO public.received_payment_refunds (id,payment_id,actor_id,device_id,session_id,
          recorded_at,amount_cents,reason) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [input.operationId, sale.received_payment_id, actor.user.id, device, actor.sessionId, at, amountCents, reason]);
        const returnId = randomUUID();
        await db.query(`INSERT INTO public.sale_returns (id,sale_id,refund_id,actor_id,device_id,session_id,
          recorded_at,amount_cents,reason,kind) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'partial')`,
        [returnId, saleId, input.operationId, actor.user.id, device, actor.sessionId, at, amountCents, reason]);
        for (const item of sorted) {
          const line = byProduct.get(item.productId)!;
          await db.query(`INSERT INTO public.sale_return_items (return_id,product_id,quantity,sellable,subtotal_cents)
            VALUES ($1,$2,$3,$4,$5)`, [returnId, item.productId, line.quantity, item.sellable,
            Number(line.subtotal_cents)]);
        }
        await restoreStock(db, saleId, restored, "Devolución de venta en buen estado", actor, device, at);
        return { journeyId: sale.journey_id, saleId, returnId, refundId: input.operationId, amountCents, method: payment.method,
          restoredItems: restored.length, balanceCents: balance - amountCents };
      });
  }

  async annulmentRequests(input: AnnulmentQuery, actor: Actor) {
    const admin = actor.user.role === "admin";
    const { rows } = await this.db.query(`SELECT r.id AS "requestId",r.sale_id AS "saleId",r.reason,r.notes,
      r.status,r.requested_at AS "requestedAt",r.decided_at AS "decidedAt",r.decision_notes AS "decisionNotes",
      r.requested_by AS "requestedBy",u.username AS "requestedByName"
      FROM public.sale_annulment_requests r JOIN public.users u ON u.id=r.requested_by
      WHERE ($1::boolean OR r.requested_by=$2) AND ($3::text IS NULL OR r.status=$3)
      ORDER BY r.requested_at DESC,r.id DESC LIMIT 50`,
    [admin, actor.user.id, input.status ?? null]);
    return { items: rows.map(row => ({ ...row, requestedAt: row.requestedAt.toISOString(),
      decidedAt: row.decidedAt?.toISOString() ?? null })) };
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
  "lookupAck" | "history" | "detail" | "receivePayment" | "refundPayment" | "paymentHistory" | "paymentDetail" |
  "requestAnnulment" | "decideAnnulment" | "returnSale" | "annulmentRequests">;
