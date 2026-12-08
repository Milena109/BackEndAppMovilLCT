import { z } from "zod";
import { auditReason, id, operationId } from "../inventory/inventory.schemas.js";

const integerCents = z.number().int().max(Number.MAX_SAFE_INTEGER);
const queryLimit = z.string().regex(/^[1-9]\d{0,2}$/).transform(Number).pipe(z.number().max(100))
  .optional().transform(value => value ?? 30);
const slotTime = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/);

export const cashMovementSchema = z.strictObject({
  operationId,
  kind: z.enum(["deposit", "withdrawal"]),
  amountCents: integerCents.min(1),
  reason: auditReason
});

export const cashCutSchema = z.strictObject({
  operationId,
  kind: z.enum(["partial", "final"]),
  slotTime: slotTime.optional(),
  isManual: z.boolean().optional().default(false),
  countedCashCents: integerCents.min(0),
  remainingCashCents: integerCents.min(0),
  justification: auditReason.optional()
}).refine((value) => value.countedCashCents >= value.remainingCashCents, {
  message: "El fondo que permanece no puede ser mayor al efectivo contado", path: ["remainingCashCents"]
});

export const cashCloseSchema = z.strictObject({
  operationId,
  countedCashCents: integerCents.min(0),
  justification: auditReason.optional()
});

export const cashHistoryQuery = z.strictObject({ limit: queryLimit });

export type CashMovementInput = z.infer<typeof cashMovementSchema>;
export type CashCutInput = z.infer<typeof cashCutSchema>;
export type CashCloseInput = z.infer<typeof cashCloseSchema>;
export type CashHistoryQuery = z.infer<typeof cashHistoryQuery>;
export type CashJourneyId = z.infer<typeof id>;
