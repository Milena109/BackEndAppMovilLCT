import { isEntry } from "./inventory.service.js";

type Exact = { n: bigint; d: bigint };
const zero: Exact = { n: 0n, d: 1n };
function ratio(n: bigint, d: bigint): Exact {
  let a = n, b = d;
  while (b !== 0n) [a, b] = [b, a % b];
  return { n: n / a, d: d / a };
}
const wire = (value: Exact | null) => value === null ? null : {
  numerator: value.n.toString(), denominator: value.d.toString()
};

export type LedgerRow = {
  operation_id: string; kind: string; stock_before: number; stock_after: number; quantity: number;
  reference_operation_id: string | null; cost_unit_10000: string | null; cost_total_cents: string | null;
};

const inputOf = (row: LedgerRow) => row.cost_unit_10000 !== null ? { unitCost10000: row.cost_unit_10000 } :
  row.cost_total_cents !== null ? { totalCostCents: row.cost_total_cents } : null;

export function project(value: Exact | null, stock: number) {
  const average = value === null || stock === 0 ? null : ratio(value.n, value.d * BigInt(stock));
  const q = average ? average.n / average.d : 0n;
  const twice = average ? 2n * (average.n % average.d) : 0n;
  const rounded = !average || twice === average.d ? null : q + (twice > average.d ? 1n : 0n);
  return {
    status: value === null ? "provisional" : "known",
    totalValue10000: value?.d === 1n ? value.n.toString() : null,
    exactValue10000: wire(value),
    average: average === null ? null : {
      exactUnitCost10000: wire(average), unitCost10000: rounded?.toString() ?? null,
      residualValue10000: rounded === null || value?.d !== 1n ? null : (value.n - rounded * BigInt(stock)).toString()
    }
  };
}

// Replay in central version order. A completion supplies the missing input at
// the original entry, but remains a separate, quantity-neutral audit event.
export function replayValuation(rows: LedgerRow[]) {
  const completions = new Map(rows.filter(row => row.kind === "costCompletion").map(row => [row.reference_operation_id, row]));
  const targets = new Map(rows.map(row => [row.operation_id, row]));
  let value: Exact | null = zero;
  let unresolvedEntries = 0;
  const steps = rows.map(row => {
    const before = value;
    const entry = isEntry(row.kind);
    const completion = row.kind === "costCompletion";
    const amendment = entry ? completions.get(row.operation_id) : undefined;
    const input = inputOf(amendment ?? row);
    const quantity = completion ? targets.get(row.reference_operation_id!)!.quantity : row.quantity;
    const total = input === null ? null : "unitCost10000" in input ? BigInt(input.unitCost10000!) * BigInt(quantity) :
      BigInt(input.totalCostCents!) * 100n;
    let outflow: Exact | null = null;
    if (entry) {
      if (total === null) unresolvedEntries++;
      value = before !== null && total !== null ? ratio(before.n + total * before.d, before.d) : null;
    } else if (!completion) {
      outflow = before === null ? null : ratio(before.n * BigInt(quantity), before.d * BigInt(row.stock_before));
      // Depletion establishes an exact zero balance, not a known historical outflow.
      value = row.stock_after === 0 ? zero : before === null ? null :
        ratio(before.n * BigInt(row.stock_after), before.d * BigInt(row.stock_before));
    }
    return {
      valuationStatus: before === null || value === null ? "provisional" : "known",
      entryCostStatus: entry ? total === null ? "pending" : amendment ? "completed" : "recorded" : null,
      completionOperationId: amendment?.operation_id ?? null,
      cost: input === null ? null : { input, entryValue10000: total!.toString(), average: project({ n: total!, d: 1n }, quantity).average },
      valuationBefore: project(before, row.stock_before), valuationAfter: project(value, row.stock_after),
      outflowValue10000: wire(outflow)
    };
  });
  return { valuation: project(value, rows.at(-1)?.stock_after ?? 0), unresolvedEntries, steps };
}
