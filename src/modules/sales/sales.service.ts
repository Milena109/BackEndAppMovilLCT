import type { Pricing } from "../catalog/catalog.schemas.js";
import { cheapestCombination } from "../catalog/pricing.js";
import { conflict, productNotFound } from "../inventory/inventory.service.js";
import type { QuoteInput, SaleInput } from "./sales.schemas.js";

export type PricedProduct = { id: string; code: string; name: string; version: number;
  unit_price_cents: number; promotions: Pricing["promotions"] };

export function sortItems<T extends { productId: string }>(items: T[]) {
  return [...items].sort((a, b) => a.productId < b.productId ? -1 : a.productId === b.productId ? 0 : 1);
}

export function priceSale(input: QuoteInput | SaleInput, rows: PricedProduct[]) {
  const products = new Map(rows.map(row => [row.id, row]));
  const items = sortItems(input.items).map(item => {
    const product = products.get(item.productId);
    if (!product) throw productNotFound();
    if ("priceVersion" in item && item.priceVersion !== product.version) {
      throw conflict("PRICE_VERSION_CONFLICT", "El precio cambió; vuelva a cotizar");
    }
    const { totalCents, breakdown } = cheapestCombination({ unitPriceCents: product.unit_price_cents,
      promotions: product.promotions }, item.quantity);
    return { productId: product.id, productCode: product.code, productName: product.name, quantity: item.quantity,
      unitPriceCents: product.unit_price_cents, priceVersion: product.version, subtotalCents: totalCents, breakdown };
  });
  // With the schema bounds, 20 * 10,000 * INT_MAX < MAX_SAFE_INTEGER.
  const totalCents = items.reduce((sum, item) => sum + item.subtotalCents, 0);
  if ("totalCents" in input && input.totalCents !== totalCents) {
    throw conflict("SALE_TOTAL_MISMATCH", "El total no coincide con la cotización del servidor");
  }
  return { items, totalCents };
}
