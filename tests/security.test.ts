import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { errorHandler } from "../src/shared/http/error-handler.js";

const SENSITIVE_VALUES = ["PGPASSWORD", "password", "DATABASE_URL", "127.0.0.1", "lct_app"];

describe("seguridad de respuestas", () => {
  it("health y rutas no exponen datos sensibles", async () => {
    const app = createApp({ checkDatabase: async () => false });

    const health = await request(app).get("/health");
    const missing = await request(app).get("/no-existe");
    const bodies = [JSON.stringify(health.body), JSON.stringify(missing.body)];

    for (const body of bodies) {
      for (const value of SENSITIVE_VALUES) {
        expect(body).not.toContain(value);
      }
    }
  });

  it("el manejador de errores no expone detalles internos", async () => {
    const fakeSecret = ["PGPASSWORD", "demo"].join("=");
    const fakeUrl = ["postgres", "://lct_app:demo@127.0.0.1/lct_dev"].join("");
    const app = express();
    app.get("/boom", () => {
      throw new Error(`${fakeSecret} DATABASE_URL=${fakeUrl}`);
    });
    app.use(errorHandler);

    const response = await request(app).get("/boom");
    const body = JSON.stringify(response.body);

    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      error: {
        code: "INTERNAL_SERVER_ERROR",
        message: "Error interno del servidor"
      }
    });
    const fakeUrlScheme = ["postgres", "://"].join("");
    for (const value of [...SENSITIVE_VALUES, "demo", fakeUrlScheme]) {
      expect(body).not.toContain(value);
    }
  });
});
