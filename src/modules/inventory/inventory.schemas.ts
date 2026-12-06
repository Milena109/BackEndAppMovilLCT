import { z } from "zod";

export const maxInt = 2147483647;
const version = z.number().int().min(0).max(maxInt);
export const id = z.uuid().transform(value => value.toLowerCase());
export const operationId = z.uuidv4().transform(value => value.toLowerCase());
const costAmount = z.string().regex(/^[1-9][0-9]{0,14}$/);
const cost = z.union([
  z.strictObject({ unitCost10000: costAmount }),
  z.strictObject({ totalCostCents: costAmount })
]);
const dateTime = z.iso.datetime({ offset: true }).refine(value =>
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value))).transform(value => new Date(value).toISOString());
export const auditReason = z.string().trim().min(1).max(500).refine(value => !value.includes("\0"));
const base = {
  operationId,
  occurredAt: dateTime,
  quantity: z.number().int().min(1).max(maxInt),
  reason: auditReason,
  referenceOperationId: operationId.optional()
};
export const movementSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...base, kind: z.literal("opening"), expectedVersion: z.literal(0), cost }),
  z.strictObject({ ...base, kind: z.enum(["purchase", "production"]), cost: cost.optional(), grantId: operationId.optional() })
    .refine(input => !input.grantId || input.cost !== undefined, { message: "grantId requiere costo" }),
  z.strictObject({ ...base, kind: z.enum(["damage", "expiry", "loss"]) }),
  z.strictObject({ ...base, kind: z.literal("shortage"), expectedVersion: version, pendingReviewed: z.literal(true) }),
  z.strictObject({ ...base, kind: z.literal("surplus"), expectedVersion: version, pendingReviewed: z.literal(true), cost })
]);
export const completionSchema = z.strictObject({ operationId, reason: auditReason, cost, grantId: operationId.optional() });
export const grantSchema = z.discriminatedUnion("mode", [
  z.strictObject({ grantId: operationId, mode: z.enum(["permanent", "singleUse"]), reason: auditReason }),
  z.strictObject({ grantId: operationId, mode: z.literal("temporary"), reason: auditReason, expiresAt: dateTime })
]);
export const revokeGrantSchema = z.strictObject({ reason: auditReason });

const queryInt = z.string().regex(/^[1-9][0-9]{0,9}$/).transform(Number);
const limit = queryInt.pipe(z.number().int().max(200)).optional().transform(value => value ?? 50);
export const visibilityFields = { includeInactive: z.enum(["true", "false"]).optional().transform(value => value === "true") };
export const stockQuery = z.strictObject(visibilityFields);
export const listQuery = z.strictObject({ ...visibilityFields, limit, after: id.optional() });
export const historyQuery = z.strictObject({ ...visibilityFields, limit, beforeVersion: queryInt.pipe(version.min(1)).optional(),
  asOfVersion: queryInt.pipe(version.min(1)).optional() });
export type MovementInput = z.infer<typeof movementSchema>;
export type CompletionInput = z.infer<typeof completionSchema>;
export type GrantInput = z.infer<typeof grantSchema>;
