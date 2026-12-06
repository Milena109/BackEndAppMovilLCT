import { randomUUID } from "node:crypto";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { AuthServiceContract } from "../src/modules/auth/auth.types.js";
import { movementSchema } from "../src/modules/inventory/inventory.schemas.js";
import { applyMovement, authorizeMovement, movementHash } from "../src/modules/inventory/inventory.service.js";
import { replayValuation } from "../src/modules/inventory/valuation.js";
import type { InventoryRepository } from "../src/modules/inventory/postgres-inventory.repository.js";
import { ROLE_PERMISSIONS } from "../src/modules/permissions/permissions.constants.js";

const product = randomUUID(), actor = randomUUID(), session = randomUUID(), device = randomUUID();
const route = `/api/v1/inventory/products/${product}/movements`;
const at = "2026-12-05T10:00:00.000Z";
const base = { operationId: randomUUID(), occurredAt: at, quantity: 120, reason: "Lote" };
const production = { ...base, kind: "production", cost: { totalCostCents: "850" } };
const waste = { ...base, kind: "damage", quantity: 1 };
const adjustment = { ...base, kind: "shortage", quantity: 1, expectedVersion: 1, pendingReviewed: true };

const row = (kind: string, stock_before: number, stock_after: number, unit: string | null = null, cents: string | null = null) => ({
  operation_id: randomUUID(), kind, stock_before, stock_after, quantity: Math.abs(stock_after - stock_before),
  cost_unit_10000: unit, cost_total_cents: cents, reference_operation_id: null as string | null
});

it("conserva valores grandes y fracciones exactas entre salidas, entradas y agotamiento", () => {
  const rows = [row("production", 0, 120, null, "850"), row("damage", 120, 119),
    row("purchase", 119, 131, "999999999999999"), row("shortage", 131, 0)];
  const result = replayValuation(rows);
  expect(result.steps[0]!.valuationAfter).toMatchObject({ totalValue10000: "85000", average: { unitCost10000: "708", residualValue10000: "40" } });
  expect(result.steps[1]!.outflowValue10000).toEqual({ numerator: "2125", denominator: "3" });
  expect(result.steps[3]!.outflowValue10000).toEqual({ numerator: "36000000000252839", denominator: "3" });
  expect(result.valuation.exactValue10000).toEqual({ numerator: "0", denominator: "1" });
  expect(replayValuation([row("production", 0, 8, null, "1")]).valuation.average).toMatchObject({ unitCost10000: null,
    exactUnitCost10000: { numerator: "25", denominator: "2" } });
});

it("propaga costos pendientes, incluso con múltiples entradas, y conserva la salida histórica al agotar", () => {
  const first = row("purchase", 0, 2), second = row("production", 2, 3);
  const rows = [first, second, row("damage", 3, 0), row("purchase", 0, 1, "7")];
  const one = { ...row("costCompletion", 1, 1, "2"), reference_operation_id: first.operation_id };
  const two = { ...row("costCompletion", 1, 1, "3"), reference_operation_id: second.operation_id };
  expect(replayValuation([...rows, one])).toMatchObject({ unresolvedEntries: 1, valuation: { totalValue10000: "7" },
    steps: [{}, {}, { outflowValue10000: null }, {}, {}] });
  expect(replayValuation([...rows, one, two]).steps[2]!.outflowValue10000).toEqual({ numerator: "7", denominator: "1" });
  const b = applyMovement({ version: 1, stock: 1 }, movementSchema.parse(waste));
  expect(() => applyMovement(b, movementSchema.parse(waste))).toThrow(expect.objectContaining({ code: "INSUFFICIENT_STOCK" }));
  expect(() => applyMovement(b, movementSchema.parse(adjustment))).toThrow(expect.objectContaining({ code: "INVENTORY_VERSION_CONFLICT" }));
  expect(() => applyMovement(b, movementSchema.parse({ ...production, kind: "opening", expectedVersion: 0 })))
    .toThrow(expect.objectContaining({ code: "OPENING_ALREADY_PASSED" }));
});

it("vincula la huella a contenido, producto y actor/dispositivo y canonicaliza fecha/espacios", () => {
  const original = movementSchema.parse(production);
  const equivalent = movementSchema.parse({ cost: production.cost, ...base, kind: production.kind,
    occurredAt: "2026-12-05T05:00:00-05:00", operationId: base.operationId.toUpperCase(), reason: " Lote " });
  const hash = movementHash(product, actor, device, original);
  expect(hash).toMatch(/^[a-f0-9]{64}$/);
  expect(movementHash(product, actor, device, equivalent)).toBe(hash);
  for (const changed of [movementHash(randomUUID(), actor, device, original), movementHash(product, randomUUID(), device, original),
    movementHash(product, actor, randomUUID(), original), movementHash(product, actor, device, { ...original, quantity: 121 })]) {
    expect(changed).not.toBe(hash);
  }
});

function setup(role: "worker" | "admin", ...overrides: string[]) {
  const auth = {
    verifyAccessToken: vi.fn(() => ({ sub: actor, sid: session, role: "admin", typ: "access", username: "fixture" })),
    getCurrentUser: vi.fn(async () => ({ id: actor, username: "fixture", fullName: null, role,
      permissions: [...ROLE_PERMISSIONS[role], ...overrides], isActive: true }))
  } as unknown as AuthServiceContract;
  const ack = { status: "confirmed" as const, operationId: base.operationId, productId: product, version: 1, recordedAt: at };
  const repo = { list: vi.fn(), get: vi.fn(), history: vi.fn(async () => ({ items: [], nextCursor: null, asOfVersion: 0 })),
    record: vi.fn(async (_product, input, originalActor) => { authorizeMovement(input, originalActor.user); return { replay: false, ack }; }),
    lookupAck: vi.fn(async () => ack), grants: { mine: vi.fn(), list: vi.fn(), create: vi.fn(), revoke: vi.fn() } } satisfies InventoryRepository;
  const api = request(createApp({ checkDatabase: async () => true, authService: auth, inventoryRepository: repo }));
  return { api, repo, ack, post: (body: object) => api.post(route).set("Authorization", "Bearer fixture").send(body) };
}

it("exige sesión y separa costo, ajustes administrativos y visibilidad de historial", async () => {
  const w = setup("worker", "inventory.adjust", "audit.read");
  await w.api.post(route).send(waste).expect(401);
  await w.post({ ...production, cost: undefined }).expect(201);
  await w.post(adjustment).expect(403);
  await w.post({ ...production, kind: "opening", expectedVersion: 0 }).expect(403);
  await w.post(waste).expect(201);
  await w.api.get(route).set("Authorization", "Bearer fixture").expect("Cache-Control", "no-store").expect(200);
  expect(w.repo.history).toHaveBeenCalledWith(product, expect.objectContaining({ actorId: actor, canReadCost: false }));
  await w.api.get(`${route}?includeInactive=true`).set("Authorization", "Bearer fixture").expect(403);

  const writer = setup("worker", "inventory.cost.write");
  await writer.post(production).expect(201);
  writer.repo.record.mockResolvedValueOnce({ replay: true, ack: writer.ack });
  expect((await writer.post(production).expect(200)).body).toEqual(writer.ack);
  const ackRoute = `/api/v1/inventory/acks/${base.operationId}`;
  await w.api.get(ackRoute).expect(401);
  expect((await w.api.get(ackRoute).set("Authorization", "Bearer fixture").expect(200)).body).toEqual(w.ack);
  await w.api.post(`${route}/${base.operationId}/cost-completion`).set("Authorization", "Bearer fixture")
    .send({ operationId: randomUUID(), reason: "Costo comprobado", cost: production.cost }).expect(201);
  const admin = setup("admin");
  await admin.post(adjustment).expect(201);
  await admin.api.get(`${route}?includeInactive=true&beforeVersion=2&limit=1`).set("Authorization", "Bearer fixture").expect(200);
  expect(admin.repo.history).toHaveBeenCalledWith(product, { actorId: null, includeInactive: true, beforeVersion: 2, limit: 1, canReadCost: true });
});

it("rechaza cantidades, fecha, UUID, costos o campos inválidos sin invocar persistencia", async () => {
  const admin = setup("admin");
  for (const body of [{ ...production, quantity: 1.5 }, { ...production, quantity: 0 }, { ...production, quantity: 2147483648 },
    { ...production, operationId: "invalid" }, { ...production, cost: undefined, grantId: randomUUID() }, { ...production, cost: { totalCostCents: 850 } },
    { ...production, cost: { totalCostCents: "0" } }, { ...production, cost: { totalCostCents: "850", unitCost10000: "708" } },
    { ...waste, actorId: actor }, { ...adjustment, pendingReviewed: false }, { ...adjustment, expectedVersion: undefined }, { ...adjustment, kind: "surplus" },
    { ...production, occurredAt: "2026-12-05T10:00:00" }, { ...production, reason: " " }]) {
    await admin.post(body).expect(400);
  }
  expect(admin.repo.record).not.toHaveBeenCalled();
});
