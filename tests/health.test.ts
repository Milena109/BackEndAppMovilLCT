import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";

describe("GET /health", () => {
  it("responde 200 cuando la base de datos está disponible", async () => {
    const app = createApp({ checkDatabase: async () => true });

    const response = await request(app).get("/health");

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      status: "ok",
      checks: {
        database: "up"
      }
    });
  });

  it("responde 503 cuando la base de datos no está disponible", async () => {
    const app = createApp({ checkDatabase: async () => false });

    const response = await request(app).get("/health");

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      status: "degraded",
      checks: {
        database: "down"
      }
    });
  });

  it("responde 503 sin filtrar detalles cuando el checker lanza excepción", async () => {
    const fakeSecret = ["PGPASSWORD", "demo"].join("=");
    const app = createApp({
      checkDatabase: async () => {
        throw new Error(`${fakeSecret} host=127.0.0.1 user=lct_app`);
      }
    });

    const response = await request(app).get("/health");
    const body = JSON.stringify(response.body);

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      status: "degraded",
      checks: {
        database: "down"
      }
    });
    expect(body).not.toContain("PGPASSWORD");
    expect(body).not.toContain("password");
    expect(body).not.toContain("DATABASE_URL");
    expect(body).not.toContain("127.0.0.1");
    expect(body).not.toContain("lct_app");
    expect(body).not.toContain("demo");
  });
});
