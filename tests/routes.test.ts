import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";

describe("rutas placeholder y 404", () => {
  const app = createApp({ checkDatabase: async () => true });

  it("responde 404 JSON para rutas inexistentes", async () => {
    const response = await request(app).get("/ruta-inexistente");

    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      error: {
        code: "NOT_FOUND",
        message: "Ruta no encontrada"
      }
    });
  });

  it("responde 501 para /api/v1/auth sin servicio configurado", async () => {
    const response = await request(app).post("/api/v1/auth/login").send({});

    expect(response.status).toBe(501);
    expect(response.body.error.code).toBe("NOT_IMPLEMENTED");
  });

  it("responde 501 para GET /api/users", async () => {
    const response = await request(app).get("/api/users");

    expect(response.status).toBe(501);
    expect(response.body.error.code).toBe("NOT_IMPLEMENTED");
  });

  it("responde 501 para GET /api/permissions", async () => {
    const response = await request(app).get("/api/permissions");

    expect(response.status).toBe(501);
    expect(response.body.error.code).toBe("NOT_IMPLEMENTED");
  });
});
