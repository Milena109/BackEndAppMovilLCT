import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { childEnvironment, requireTest } from "./config.js";

requireTest(process.env); // Vitest aún no ha podido fijar NODE_ENV por defecto.
const operation = process.argv[2];
if (!["app", "catalog", "sales", "stage5", "migrator", "prepare"].includes(operation) || process.argv.length !== 3) {
  throw new Error("Perfil no permitido.");
}
const root = new URL("../", import.meta.url);
const file = parseEnv(readFileSync(new URL(".env.test", root), "utf8"));
const profile = operation === "app" || operation === "catalog" || operation === "sales" || operation === "stage5" ? "app" : "migrator";
const args = profile === "app" ? ["node_modules/vitest/vitest.mjs", "run", "--config", "vitest.integration.config.ts",
  ...(operation === "catalog" || operation === "sales" || operation === "stage5" ? [`integration/${operation}.test.ts`] : [])] :
  ["--import", "tsx", operation === "migrator" ? "integration/migrate.ts" : "integration/prepare.ts"];
const result = spawnSync(process.execPath, args, { cwd: fileURLToPath(root),
  env: childEnvironment(profile, file, process.env), stdio: "inherit", shell: false });
process.exitCode = result.status ?? 1;
