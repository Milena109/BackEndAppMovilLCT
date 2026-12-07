import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { openSchema, quoteSchema, receivePaymentSchema, refundSchema, saleSchema } from "../src/modules/sales/sales.schemas.js";
import { priceSale } from "../src/modules/sales/sales.service.js";

const productId = randomUUID();
const row = { id: productId, code: "F1", name: "Fixture", version: 10, unit_price_cents: 100,
  promotions: [{ quantity: 3, priceCents: 200 }, { quantity: 4, priceCents: 250 }] };

it("permite abrir caja con cero centavos sin aceptar importes inválidos", () => {
  const input = { operationId: randomUUID(), initialCashCents: 0 };
  expect(openSchema.parse(input)).toEqual(input);
  for (const initialCashCents of [-1, 0.5, "0", Number.MAX_SAFE_INTEGER + 1]) {
    expect(openSchema.safeParse({ ...input, initialCashCents }).success).toBe(false);
  }
});

it("elige dos paquetes de tres cuando tomar el paquete mayor primero cuesta más", () => {
  const quote = quoteSchema.parse({ items: [{ productId, quantity: 6 }] });
  expect(priceSale(quote, [row])).toMatchObject({ totalCents: 400, items: [{ priceVersion: 10, subtotalCents: 400,
    breakdown: [{ kind: "promotion", packQuantity: 3, packPriceCents: 200, count: 2 }] }] });
});

it("normaliza UUID y rechaza datos de precio, tiempo o método no autorizados", () => {
  const input = { operationId: randomUUID(), journeyId: randomUUID(), totalCents: 100,
    items: [{ productId: productId.toUpperCase(), priceVersion: 10, quantity: 1 }] };
  expect(saleSchema.parse(input).items[0]?.productId).toBe(productId);
  expect(saleSchema.safeParse({ ...input, occurredAt: "2026-12-01T01:20:00Z" }).success).toBe(false);
  expect(saleSchema.safeParse({ ...input, payment: { method: "unknown", amountCents: 100 } }).success).toBe(false);
  expect(saleSchema.safeParse({ ...input, items: [{ ...input.items[0], subtotalCents: 100 }] }).success).toBe(false);
  expect(quoteSchema.safeParse({ items: [{ productId, quantity: 1 }, { productId: productId.toUpperCase(), quantity: 1 }] }).success).toBe(false);
});

it("conciliación Stage 4 normaliza fecha UTC y rechaza importes o procedencia inválidos", () => {
  const input = { operationId: randomUUID(), journeyId: randomUUID(), method: "cash", amountCents: 15,
    receivedAt: "2026-12-06T10:00:00Z" };
  expect(receivePaymentSchema.parse(input).receivedAt).toBe("2026-12-06T10:00:00.000Z");
  for (const fields of [{ receivedAt: "2026-12-06T05:00:00-05:00" }, { receivedAt: "2026-02-30T10:00:00Z" },
    { amountCents: 0 }, { amountCents: 1.5 }, { amountCents: Number.MAX_SAFE_INTEGER + 1 }, { method: "card" },
    { deviceId: randomUUID() }]) {
    expect(receivePaymentSchema.safeParse({ ...input, ...fields }).success).toBe(false);
  }
});

it("conciliación Stage 4 exige motivo y deriva el método de devolución en el servidor", () => {
  const input = { operationId: randomUUID(), amountCents: 15, reason: " Devolución acordada " };
  expect(refundSchema.parse(input).reason).toBe("Devolución acordada");
  for (const fields of [{ reason: "  " }, { reason: "\0" }, { reason: "x".repeat(501) }, { amountCents: 0 }, { method: "cash" }]) {
    expect(refundSchema.safeParse({ ...input, ...fields }).success).toBe(false);
  }
});
