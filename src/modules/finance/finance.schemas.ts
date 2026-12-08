import { z } from "zod";
import { auditReason, id, operationId } from "../inventory/inventory.schemas.js";

const cents = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const queryLimit = z.string().regex(/^[1-9]\d{0,2}$/).transform(Number).pipe(z.number().max(100))
  .optional().transform(value => value ?? 30);

export const financeMovementSchema = z.strictObject({
  operationId,
  journeyId: id,
  kind: z.enum(["income", "expense", "owner_contribution", "owner_withdrawal"]),
  categoryId: id.optional(),
  concept: auditReason,
  amountCents: cents,
  method: z.enum(["cash", "transfer", "other"])
});

export const financeHistoryQuery = z.strictObject({ journeyId: id.optional(), limit: queryLimit });
export const financeCategoriesQuery = z.strictObject({ kind: z.enum(["income", "expense"]).optional() });

export type FinanceMovementInput = z.infer<typeof financeMovementSchema>;
export type FinanceHistoryQuery = z.infer<typeof financeHistoryQuery>;
export type FinanceCategoriesQuery = z.infer<typeof financeCategoriesQuery>;
