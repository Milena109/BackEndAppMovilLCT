import { describe, expect, it, vi } from "vitest";
import {
  assertDemoSeedEnvironment,
  withDemoSeedTransaction
} from "../src/db/seed-guards.js";

describe("seed demo", () => {
  it("permite ejecutarse en desarrollo sobre lct_dev", () => {
    expect(() =>
      assertDemoSeedEnvironment({ nodeEnv: "development", database: "lct_dev" })
    ).not.toThrow();
  });

  it.each([undefined, "", "production", "test", "staging", "Development"])("rechaza NODE_ENV=%s", (nodeEnv) => {
    expect(() =>
      assertDemoSeedEnvironment({ nodeEnv, database: "lct_dev" })
    ).toThrow(/NODE_ENV=development/);
  });

  it("rechaza bases distintas a lct_dev", () => {
    expect(() =>
      assertDemoSeedEnvironment({ nodeEnv: "development", database: "lct_prod" })
    ).toThrow(/lct_dev/);
  });

  it.each([true, false])("protege las escrituras en la misma transacción (hay cuenta no demo: %s)", async (hasNonDemo) => {
    const statements: string[] = [];
    const client = { query: async (sql: string) => {
      statements.push(sql);
      return { rows: sql.startsWith("SELECT") && hasNonDemo ? [{}] : [] };
    } };
    const writeSeed = vi.fn(async () => { statements.push("escrituras demo"); });
    const transaction = withDemoSeedTransaction(client, writeSeed);

    if (hasNonDemo) {
      await expect(transaction).rejects.toThrow(/cuentas no demo/);
      expect(writeSeed).not.toHaveBeenCalled();
    } else {
      await transaction;
      expect(writeSeed).toHaveBeenCalledWith(client);
    }
    expect(statements).toEqual([
      "BEGIN", "LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE",
      "SELECT 1 FROM users WHERE is_demo = false LIMIT 1",
      ...(hasNonDemo ? ["ROLLBACK"] : ["escrituras demo", "COMMIT"])
    ]);
  });
});
