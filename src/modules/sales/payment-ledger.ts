import { ApiError } from "../../shared/http/errors.js";
import type { Sql } from "../inventory/inventory-db.js";
import { conflict } from "../inventory/inventory.service.js";
import type { HistoryQuery } from "./sales.schemas.js";

export type Method = "cash" | "transfer" | "other";
type PaymentRow = { id: string; journey_id: string; actor_id: string; device_id: string; session_id: string;
  received_at: Date; recorded_at: Date; method: Method; amount_cents: string; refunded_cents: string; sale_id: string | null };
const notFound = () => ApiError.notFound("PAYMENT_NOT_FOUND", "Cobro no encontrado");
const totals = `FROM public.received_payments p LEFT JOIN public.sales s ON s.received_payment_id=p.id
  CROSS JOIN LATERAL (SELECT coalesce(sum(amount_cents),0) AS refunded_cents
    FROM public.received_payment_refunds WHERE payment_id=p.id) r`;
const columns = `p.id,p.journey_id,p.actor_id,p.device_id,p.session_id,p.received_at,p.recorded_at,p.method,p.amount_cents,
  r.refunded_cents,s.id AS sale_id`;

function summary(p: PaymentRow) {
  const amountCents = Number(p.amount_cents), refundedCents = Number(p.refunded_cents);
  const balanceCents = amountCents - refundedCents;
  return { paymentId: p.id, journeyId: p.journey_id, actorId: p.actor_id, deviceId: p.device_id, sessionId: p.session_id,
    receivedAt: p.received_at.toISOString(), recordedAt: p.recorded_at.toISOString(), method: p.method,
    amountCents, refundedCents, balanceCents, saleId: p.sale_id,
    status: p.sale_id ? "resolved" : balanceCents === 0 ? "refunded" : refundedCents > 0 ? "partially_refunded" : "pending" };
}

// Shared by sale and refund, after the operation UUID lock and before reading the ledger.
// Two-int advisory locks are a separate key space from the existing UUID (bigint) locks.
export async function lockPayment(db: Sql, paymentId: string) {
  await db.query("SELECT pg_advisory_xact_lock(40104, hashtext($1::text))", [paymentId]);
}

export async function unresolvedPayment(db: Sql, paymentId: string, actorScope: string | null) {
  const { rows: [row] } = await db.query<PaymentRow>(`SELECT ${columns} ${totals}
    WHERE p.id=$1 AND ($2::uuid IS NULL OR p.actor_id=$2)`, [paymentId, actorScope]);
  if (!row) throw notFound();
  if (row.sale_id) throw conflict("PAYMENT_ALREADY_RESOLVED", "El cobro ya está vinculado a una venta confirmada");
  const payment = summary(row);
  if (payment.balanceCents === 0) throw conflict("PAYMENT_FULLY_REFUNDED", "El cobro fue devuelto en su totalidad");
  return payment;
}

export async function paymentHistory(db: Sql, input: HistoryQuery, actorScope: string | null) {
  const { rows } = await db.query<PaymentRow>(`SELECT ${columns} ${totals}
    WHERE ($1::uuid IS NULL OR p.actor_id=$1)
    AND ($2::uuid IS NULL OR (p.recorded_at,p.id)<(SELECT recorded_at,id FROM public.received_payments
      WHERE id=$2 AND ($1::uuid IS NULL OR actor_id=$1))) ORDER BY p.recorded_at DESC,p.id DESC LIMIT $3`,
  [actorScope, input.before ?? null, input.limit + 1]);
  const items = rows.slice(0, input.limit).map(summary);
  return { items, nextCursor: rows.length > input.limit ? items.at(-1)!.paymentId : null };
}

export async function paymentDetail(db: Sql, id: string, actorScope: string | null) {
  // One statement: the totals, status and refund history describe the same snapshot.
  const { rows: [row] } = await db.query<PaymentRow & { refunds: unknown[] }>(`SELECT ${columns},
    coalesce((SELECT jsonb_agg(jsonb_build_object('refundId', f.id, 'actorId', f.actor_id,
      'deviceId', f.device_id, 'sessionId', f.session_id, 'method', p.method, 'amountCents', f.amount_cents,
      'recordedAt', to_char(f.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'reason', f.reason)
      ORDER BY f.recorded_at,f.id) FROM public.received_payment_refunds f WHERE f.payment_id=p.id),'[]'::jsonb) AS refunds
    ${totals} WHERE p.id=$1 AND ($2::uuid IS NULL OR p.actor_id=$2)`, [id, actorScope]);
  if (!row) throw notFound();
  return { ...summary(row), refunds: row.refunds };
}
