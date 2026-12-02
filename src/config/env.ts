import { z } from "zod";

export const envSchema = z.object({
  PGUSER: z.literal("lct_app"),
  PGHOST: z.literal("127.0.0.1"),
  PGPORT: z.coerce.number().int().refine((value) => value === 5432, {
    message: "PGPORT debe ser 5432"
  }),
  PGDATABASE: z.literal("lct_dev"),
  PGPASSWORD: z.string(),
  DB_SSL: z
    .enum(["true", "false"])
    .optional()
    .default("false")
});

export type AppEnv = z.infer<typeof envSchema>;

export function loadEnvFile(filePath = ".env"): void {
  try {
    process.loadEnvFile(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw error;
    }
  }
}

export function parseEnv(source: NodeJS.ProcessEnv): AppEnv {
  return envSchema.parse({
    PGUSER: source.PGUSER,
    PGHOST: source.PGHOST,
    PGPORT: source.PGPORT,
    PGDATABASE: source.PGDATABASE,
    PGPASSWORD: source.PGPASSWORD ?? "",
    DB_SSL: source.DB_SSL
  });
}

let cachedEnv: AppEnv | undefined;

export function getEnv(): AppEnv {
  if (!cachedEnv) {
    loadEnvFile();
    process.env.TZ = "America/Guayaquil";
    cachedEnv = parseEnv(process.env);
  }
  return cachedEnv;
}

export const env: AppEnv = new Proxy({} as AppEnv, {
  get(_target, prop: string | symbol) {
    const value = getEnv()[prop as keyof AppEnv];
    return value;
  }
}) as AppEnv;
