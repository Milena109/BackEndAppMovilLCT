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

  it("registra un dispositivo móvil sin ID y solo permite reutilizar el ID a su dueño", async () => {
    const { app, repository } = buildApp();
    const login = (body: object) => request(app).post("/api/v1/auth/login").send(body);
    const owner = { username: "worker.demo", password: "secreto" };
    const mobile = { name: "Telefono Demo", platform: "android" };

    const first = await login({ ...owner, device: mobile });
    expect(first.status).toBe(200);
    const deviceId = first.body.deviceId;
    expect(deviceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(repository.devices).toMatchObject([
      { ...mobile, id: deviceId, userId: first.body.user.id }
    ]);

    const reuse = await login({ ...owner, device: { deviceId } });
    expect(reuse.status).toBe(200);
    expect(reuse.body.deviceId).toBe(deviceId);

    const foreign = await login({ username: "admin.demo", password: "secreto", device: { deviceId } });
    expect(foreign.status).toBe(400);
    expect(foreign.body.error.code).toBe("BAD_REQUEST");
    expect(foreign.body).not.toHaveProperty("deviceId");
    expect(repository.devices).toHaveLength(1);
    expect(repository.sessions.map((session) => session.deviceId)).toEqual([deviceId, deviceId]);
  });

  it("rechaza un nuevo login con un dispositivo revocado", async () => {
    const { app } = buildApp();
    const credentials = { username: "admin.demo", password: "secreto" };
    const first = await request(app).post("/api/v1/auth/login").send({
      ...credentials,
      device: { name: "Telefono Demo", platform: "ios" }
    });
    expect(first.status).toBe(200);
    const { deviceId, tokens } = first.body;

    const revocation = await request(app)
      .post(`/api/v1/auth/devices/${deviceId}/revoke`)
      .set("Authorization", `Bearer ${tokens.accessToken}`);
    expect(revocation.status).toBe(204);

    const retry = await request(app).post("/api/v1/auth/login").send({
      ...credentials,
      device: { deviceId }
    });
    expect(retry.status).toBe(403);
    expect(retry.body.error.code).toBe("DEVICE_REVOKED");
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

  it("devuelve un ID nulo al iniciar sesión sin dispositivo", async () => {
    const { app } = buildApp();

    const login = await request(app)
      .post("/api/v1/auth/login")
      .send({ username: "admin.demo", password: "secreto" });
    expect(login.status).toBe(200);
    expect(login.body.deviceId).toBeNull();
  });

  it("POST /refresh rota el token sin devolver el ID del dispositivo", async () => {
    const { app } = buildApp();

    const login = await request(app).post("/api/v1/auth/login").send({
      username: "admin.demo",
      password: "secreto",
      device: { name: "Telefono Demo", platform: "android" }
    });

    const response = await request(app)
      .post("/api/v1/auth/refresh")
      .send({ refreshToken: login.body.tokens.refreshToken });

    expect(response.status).toBe(200);
    expect(response.body).not.toHaveProperty("deviceId");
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
