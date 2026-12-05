import type { Pricing } from "./catalog.schemas.js";

// Called with catalog-validated integers. At most 10,000 * 33 candidates;
// all sums are <= 10,000 * INT_MAX, below Number.MAX_SAFE_INTEGER.
export function cheapestCombination(pricing: Pricing, quantity: number) {
  const packs = [...pricing.promotions, { quantity: 1, priceCents: pricing.unitPriceCents }]
    .sort((a, b) => b.quantity - a.quantity)
    .map(pack => ({ ...pack, cents: BigInt(pack.priceCents) }));
  const totals = new BigInt64Array(quantity + 1);
  const choice = new Uint8Array(quantity + 1);
  for (let units = 1; units <= quantity; units++) {
    let best = BigInt(units) * packs[packs.length - 1]!.cents + 1n;
    for (let i = 0; i < packs.length; i++) {
      const pack = packs[i]!;
      if (pack.quantity > units) continue;
      const candidate = totals[units - pack.quantity]! + pack.cents;
      if (candidate < best) {
        best = candidate;
        choice[units] = i;
      }
    }
    totals[units] = best;
  }

  const counts = packs.map(() => 0);
  for (let units = quantity; units > 0;) {
    const index = choice[units]!;
    counts[index] = counts[index]! + 1;
    units -= packs[index]!.quantity;
  }
  return {
    totalCents: Number(totals[quantity]!),
    breakdown: packs.flatMap((pack, i) => counts[i] ? [{
      kind: pack.quantity === 1 ? "unit" as const : "promotion" as const,
      packQuantity: pack.quantity, packPriceCents: pack.priceCents, count: counts[i]!
    }] : [])
  };
}
