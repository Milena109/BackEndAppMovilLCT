import type { ZodType } from "zod";
import { ApiError } from "./errors.js";

export function parseBody<T>(schema: ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    const details = result.error.issues.map((issue) => ({
      field: issue.path.length > 0 ? issue.path.join(".") : undefined,
      message: issue.message
    }));
    throw ApiError.validation("Datos inválidos", details);
  }
  return result.data;
}
