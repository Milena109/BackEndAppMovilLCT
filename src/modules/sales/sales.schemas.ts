import { z } from "zod";
import { MAX_QUANTITY } from "../catalog/catalog.schemas.js";
import { id, maxInt, operationId } from "../inventory/inventory.schemas.js";

const integerCents = z.number().int().max(Number.MAX_SAFE_INTEGER);
const cents = integerCents.min(1);
const line = z.strictObject({ productId: id, quantity: z.number().int().min(1).max(MAX_QUANTITY) });
const lines = <T extends typeof line | typeof versionedLine>(schema: T) => z.array(schema).min(1).max(20)
  .refine(items => new Set(items.map(item => item.productId)).size === items.length, "No repita productos");
const versionedLine = line.extend({ priceVersion: z.number().int().min(1).max(maxInt) });
const method = z.enum(["cash", "transfer", "other"]);
const payment = z.strictObject({ method, amountCents: cents });

export const quoteSchema = z.strictObject({ items: lines(line) });
const saleFields = { operationId, journeyId: id, items: lines(versionedLine), totalCents: cents };
export const saleSchema = z.union([
  z.strictObject({ ...saleFields, paymentId: operationId }),
  // Only used to replay receipts issued before reconciliation.
  z.strictObject({ ...saleFields, payment: payment.optional() })
]);
export const receivePaymentSchema = z.strictObject({ operationId, journeyId: id, method, amountCents: cents,
  receivedAt: z.union([z.iso.datetime({ precision: 0 }), z.iso.datetime({ precision: 3 })])
    .transform(value => new Date(value).toISOString()) });
export const refundSchema = z.strictObject({ operationId, amountCents: cents,
  reason: z.string().trim().min(1).max(500).refine(value => !value.includes("\0"), "Motivo inválido") });
export const openSchema = z.strictObject({ operationId, initialCashCents: integerCents.min(0) });
export const ANNULMENT_REASONS = ["wrong_record", "customer_cancelled", "wrong_product", "wrong_quantity",
  "wrong_payment_method", "duplicate_sale", "other"] as const;
const text = z.string().trim().min(1).max(500).refine(value => !value.includes("\0"), "Texto inválido");
export const annulmentRequestSchema = z.strictObject({ operationId, reason: z.enum(ANNULMENT_REASONS),
  notes: text.optional() }).refine(input => input.reason !== "other" || input.notes !== undefined,
  { message: "Explique el motivo en Otro", path: ["notes"] });
export const annulmentDecisionSchema = z.strictObject({ operationId, notes: text.optional() });
export const annulmentApprovalSchema = annulmentDecisionSchema.extend({
  restock: z.array(line).max(20)
    .refine(items => new Set(items.map(item => item.productId)).size === items.length, "No repita productos"),
});
export const annulmentQuery = z.strictObject({ status: z.enum(["pending", "approved", "rejected"]).optional() });
export const saleReturnSchema = z.strictObject({ operationId, reason: text,
  items: z.array(z.strictObject({ productId: id, sellable: z.boolean() })).min(1).max(20)
    .refine(items => new Set(items.map(item => item.productId)).size === items.length, "No repita productos") });
export const historyQuery = z.strictObject({ before: id.optional(), limit: z.string().regex(/^[1-9]\d{0,2}$/)
  .transform(Number).pipe(z.number().max(100)).optional().default(30) });

export type QuoteInput = z.infer<typeof quoteSchema>;
export type SaleInput = z.infer<typeof saleSchema>;
export type ReceivePaymentInput = z.infer<typeof receivePaymentSchema>;
export type RefundInput = z.infer<typeof refundSchema>;
export type OpenInput = z.infer<typeof openSchema>;
export type HistoryQuery = z.infer<typeof historyQuery>;
export type AnnulmentRequestInput = z.infer<typeof annulmentRequestSchema>;
export type AnnulmentDecisionInput =
  | ({ action: "approve" } & z.infer<typeof annulmentApprovalSchema>)
  | ({ action: "reject" } & z.infer<typeof annulmentDecisionSchema>);
export type AnnulmentQuery = z.infer<typeof annulmentQuery>;
export type SaleReturnInput = z.infer<typeof saleReturnSchema>;
