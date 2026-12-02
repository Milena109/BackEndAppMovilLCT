import { randomUUID } from "node:crypto";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { AuthService } from "../src/modules/auth/auth.service.js";
import type { AuthConfig } from "../src/modules/auth/auth.types.js";
import { ApiError } from "../src/shared/http/errors.js";
import { FakeAuthRepository } from "./support/fake-auth.repository.js";

const CONFIG: AuthConfig = {
  accessSecret: "test-secret-de-al-menos-32-caracteres-123456",
  accessTtlSeconds: 900,
  refreshTtlDays: 30,
  maxFailedAttempts: 5,
  lockMinutes: 15,
  issuer: "lct-backend",
  audience: "lct-mobile"
};

const fakeHasher = {
  hash: async (password: string) => `argon2id$${password}`,
  verify: async (hashValue: string, password: string) => hashValue === `argon2id$${password}`
};

function buildApp() {
  const repository = new FakeAuthRepository();
  repository.addUser({
    username: "admin.demo",
    passwordHash: "argon2id$secreto",
    fullName: "Administrador Demo",
    role: "admin"
  });
  repository.addUser({
    username: "worker.demo",
    passwordHash: "argon2id$secreto",
    fullName: "Trabajador Demo",
    role: "worker"
  });

  let counter = 0;
  const service = new AuthService({
    repository,
    config: CONFIG,
    hasher: fakeHasher,
    clock: () => new Date("2026-12-01T12:00:00.000Z"),
    generateRefreshToken: () => `refresh-${++counter}`
  });

  return { app: createApp({ checkDatabase: async () => true, authService: service }), repository, service };
}

describe("POST /api/v1/auth/login", () => {
  it("inicia sesión con credenciales válidas", async () => {
    const { app } = buildApp();

    const response = await request(app).post("/api/v1/auth/login").send({
      username: "admin.demo",
      password: "secreto",
      device: { name: "Telefono Demo", platform: "android" }
    });

    expect(response.status).toBe(200);
    expect(response.body.user).toMatchObject({ username: "admin.demo", role: "admin" });
    expect(response.body.user.permissions).toContain("users.manage");
    expect(response.body.tokens.accessToken).toBeTypeOf("string");
    expect(response.body.tokens.refreshToken).toBe("refresh-1");
  });

  it("responde 401 con credenciales incorrectas", async () => {
    const { app } = buildApp();

    const response = await request(app)
      .post("/api/v1/auth/login")
      .send({ username: "admin.demo", password: "incorrecto" });

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe("INVALID_CREDENTIALS");
  });

  it("responde 400 si faltan campos obligatorios", async () => {
    const { app } = buildApp();

    const response = await request(app)
      .post("/api/v1/auth/login")
      .send({ username: "admin.demo" });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("responde 400 ante JSON mal formado", async () => {
    const { app } = buildApp();

    const response = await request(app)
      .post("/api/v1/auth/login")
      .set("Content-Type", "application/json")
      .send("{ esto no es json");

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe("BAD_REQUEST");
  });
});

describe("sesiones protegidas", () => {
  it.each([
    ["get", "/me"],
    ["post", "/logout"],
    ["get", "/sessions"],
    ["post", `/sessions/${randomUUID()}/revoke`],
    ["post", `/devices/${randomUUID()}/revoke`]
  ] as const)("%s %s se detiene si el guard no confirma la sesión solicitante", async (method, path) => {
    const { app, service } = buildApp();
    const claims = { sub: randomUUID(), sid: randomUUID(), typ: "access", role: "admin", username: "admin.demo" } as const;
    vi.spyOn(service, "verifyAccessToken").mockReturnValue(claims);
    const guard = vi.spyOn(service, "getCurrentUser").mockRejectedValue(
      ApiError.unauthorized("SESSION_INVALID", "Sesión no válida")
    );
    const operations = [
      vi.spyOn(service, "logout"), vi.spyOn(service, "listSessions"),
      vi.spyOn(service, "revokeOwnSession"), vi.spyOn(service, "revokeDevice")
    ];

    const response = await request(app)[method](`/api/v1/auth${path}`).set("Authorization", "Bearer fixture");
    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe("SESSION_INVALID");
    expect(guard).toHaveBeenCalledExactlyOnceWith(claims.sub, claims.sid);
    for (const operation of operations) expect(operation).not.toHaveBeenCalled();
  });

  it("GET /me exige autenticación", async () => {
    const { app } = buildApp();

    const response = await request(app).get("/api/v1/auth/me");

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe("MISSING_TOKEN");
  });

  it("GET /me devuelve el usuario autenticado", async () => {
    const { app, repository } = buildApp();

    const login = await request(app)
      .post("/api/v1/auth/login")
      .send({ username: "admin.demo", password: "secreto" });

    const permissions = vi.spyOn(repository, "getUserPermissionOverrides");
    const response = await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${login.body.tokens.accessToken}`);

    expect(response.status).toBe(200);
    expect(response.body.user.username).toBe("admin.demo");
    expect(permissions).toHaveBeenCalledTimes(1);
  });

  it("POST /refresh rota el token", async () => {
    const { app } = buildApp();

    const login = await request(app)
      .post("/api/v1/auth/login")
      .send({ username: "admin.demo", password: "secreto" });

    const response = await request(app)
      .post("/api/v1/auth/refresh")
      .send({ refreshToken: login.body.tokens.refreshToken });

    expect(response.status).toBe(200);
    expect(response.body.tokens.refreshToken).not.toBe(login.body.tokens.refreshToken);
  });

  it("un trabajador no puede revocar dispositivos", async () => {
    const { app, repository } = buildApp();

    const login = await request(app)
      .post("/api/v1/auth/login")
      .send({ username: "worker.demo", password: "secreto" });

    const permissions = vi.spyOn(repository, "getUserPermissionOverrides");
    const response = await request(app)
      .post(`/api/v1/auth/devices/${randomUUID()}/revoke`)
      .set("Authorization", `Bearer ${login.body.tokens.accessToken}`);

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe("FORBIDDEN");
    expect(permissions).toHaveBeenCalledTimes(1);
  });
});
