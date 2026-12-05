import { describe, expect, it } from "vitest";
import { parseEnv } from "../src/config/env.js";

const validEnv = {
  PGUSER: "lct_app",
  PGHOST: "127.0.0.1",
  PGPORT: "5432",
  PGDATABASE: "lct_dev",
  PGPASSWORD: "",
  JWT_ACCESS_SECRET: "x".repeat(48)
};

describe("parseEnv", () => {
  it("acepta la configuración local permitida", () => {
    expect(parseEnv(validEnv)).toMatchObject({
      PGUSER: "lct_app",
      PGHOST: "127.0.0.1",
      PGPORT: 5432,
      PGDATABASE: "lct_dev",
      PGPASSWORD: "",
      HOST: "127.0.0.1",
      DB_SSL: "false",
      JWT_ISSUER: "lct-backend",
      JWT_AUDIENCE: "lct-mobile"
    });
  });

  it("acepta un HOST explícito para pruebas en red local", () => {
    expect(parseEnv({ ...validEnv, HOST: "0.0.0.0" }).HOST).toBe("0.0.0.0");
  });

  it("rechaza el usuario postgres", () => {
    expect(() => parseEnv({ ...validEnv, PGUSER: "postgres" })).toThrow();
  });

  it("rechaza host no local", () => {
    expect(() => parseEnv({ ...validEnv, PGHOST: "localhost" })).toThrow();
  });

  it("rechaza puerto distinto", () => {
    expect(() => parseEnv({ ...validEnv, PGPORT: "5433" })).toThrow();
  });

  it("rechaza base distinta", () => {
    expect(() => parseEnv({ ...validEnv, PGDATABASE: "postgres" })).toThrow();
  });

  it("rechaza un secreto JWT ausente o demasiado corto", () => {
    expect(() => parseEnv({ ...validEnv, JWT_ACCESS_SECRET: "" })).toThrow();
    expect(() => parseEnv({ ...validEnv, JWT_ACCESS_SECRET: "corto" })).toThrow();
  });
});
