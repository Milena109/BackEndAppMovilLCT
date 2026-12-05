import { z } from "zod";

export const envSchema = z.object({
  PGUSER: z.literal("lct_app"),
  PGHOST: z.literal("127.0.0.1"),
  PGPORT: z.coerce.number().int().refine((value) => value === 5432, {
    message: "PGPORT debe ser 5432"
  }),
  PGDATABASE: z.literal("lct_dev"),
  PGPASSWORD: z.string(),
  HOST: z.string().min(1).optional().default("127.0.0.1"),
  DB_SSL: z
    .enum(["true", "false"])
    .optional()
    .default("false"),
  JWT_ACCESS_SECRET: z
    .string()
    .min(32, "JWT_ACCESS_SECRET debe tener al menos 32 caracteres"),
  JWT_ISSUER: z
    .string()
    .min(1)
    .optional()
    .default("lct-backend"),
  JWT_AUDIENCE: z
    .string()
    .min(1)
    .optional()
    .default("lct-mobile"),
  SEED_ADMIN_PASSWORD: z.string().optional(),
  SEED_WORKER_PASSWORD: z.string().optional()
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
    HOST: source.HOST,
    DB_SSL: source.DB_SSL,
    JWT_ACCESS_SECRET: source.JWT_ACCESS_SECRET ?? "",
    JWT_ISSUER: source.JWT_ISSUER,
    JWT_AUDIENCE: source.JWT_AUDIENCE,
    SEED_ADMIN_PASSWORD: source.SEED_ADMIN_PASSWORD,
    SEED_WORKER_PASSWORD: source.SEED_WORKER_PASSWORD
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
