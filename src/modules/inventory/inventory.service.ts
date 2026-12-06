import { createHash } from "node:crypto";
import { ApiError } from "../../shared/http/errors.js";
import type { AuthenticatedUser } from "../auth/auth.types.js";
import type { Permission } from "../permissions/permissions.constants.js";
import { maxInt, type CompletionInput, type MovementInput } from "./inventory.schemas.js";

export type Actor = { user: AuthenticatedUser; sessionId: string };
export const has = (user: AuthenticatedUser, permission: Permission) => user.permissions.includes(permission);
export const conflict = (code: string, message: string) => new ApiError(409, code, message);
export const productNotFound = () => ApiError.notFound("PRODUCT_NOT_FOUND", "Producto no encontrado");

export type Completion = CompletionInput & { kind: "costCompletion"; referenceOperationId: string };
export type Operation = MovementInput | Completion;
export const isEntry = (kind: string) => ["opening", "purchase", "production", "surplus"].includes(kind);

export function authorizeMovement(input: Operation, user: AuthenticatedUser) {
  const adminOnly = "expectedVersion" in input;
  const permission = adminOnly ? "inventory.adjust" : input.kind === "costCompletion" ? null :
    isEntry(input.kind) ? "inventory.entry.create" : "inventory.waste.create";
  if ((adminOnly && user.role !== "admin") || (permission !== null && !has(user, permission)) ||
      (user.role === "admin" && "cost" in input && input.cost && !has(user, "inventory.cost.write"))) {
    throw ApiError.forbidden("FORBIDDEN", "No tiene permiso para esta operación");
  }
}

export function entryCost(input: Operation) {
  const cost = "cost" in input ? input.cost : undefined;
  return {
    unit: cost && "unitCost10000" in cost ? cost.unitCost10000 : null,
    cents: cost && "totalCostCents" in cost ? cost.totalCostCents : null
  };
}

export function movementHash(productId: string, actorId: string, deviceId: string, input: Operation) {
  const { unit, cents } = entryCost(input);
  if (input.kind === "costCompletion") return createHash("sha256").update(JSON.stringify([
    "inventory-completion-v1", input.operationId, productId, actorId, deviceId, input.referenceOperationId,
    input.reason, unit, cents, input.grantId ?? null
  ])).digest("hex");
  // Version this canonical encoding independently of the product version.
  return createHash("sha256").update(JSON.stringify([
    "inventory-movement-v1", input.operationId, productId, actorId, deviceId, input.kind, input.quantity,
    input.reason, input.occurredAt, input.referenceOperationId ?? null,
    "expectedVersion" in input ? input.expectedVersion : null, "pendingReviewed" in input ? input.pendingReviewed : null,
    unit, cents, ...("grantId" in input && input.grantId ? [input.grantId] : [])
  ])).digest("hex");
}

export type Balance = { version: number; stock: number };

export function applyMovement(balance: Balance, input: Operation) {
  if (input.kind === "opening" && balance.version !== 0) {
    throw conflict("OPENING_ALREADY_PASSED", "La apertura solo se registra como primer movimiento");
  }
  if ("expectedVersion" in input && input.expectedVersion !== balance.version) {
    throw conflict("INVENTORY_VERSION_CONFLICT", "El inventario cambió; revise el conteo antes de ajustar");
  }
  const { unit, cents } = entryCost(input);
  const stock = balance.stock + (input.kind === "costCompletion" ? 0 : isEntry(input.kind) ? input.quantity : -input.quantity);
  if (stock < 0) throw conflict("INSUFFICIENT_STOCK", "Existencias insuficientes para el movimiento");
  if (stock > maxInt || balance.version >= maxInt) {
    throw conflict("INVENTORY_LIMIT", "El movimiento excede los límites de inventario");
  }
  return { unit, cents, stock, version: balance.version + 1 };
}
