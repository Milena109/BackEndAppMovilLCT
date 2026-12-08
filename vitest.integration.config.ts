import { defineConfig } from "vitest/config";
import { connectionOptions } from "./integration/config.js";

// Incluso una invocación directa debe traer un entorno de app completo y aislado.
connectionOptions("app", process.env);
export default defineConfig({ envDir: false, test: { include: ["integration/postgres.test.ts", "integration/catalog.test.ts", "integration/inventory.test.ts", "integration/sales.test.ts", "integration/stage5.test.ts"] } });
