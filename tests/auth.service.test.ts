import { describe, expect, it } from "vitest";
import type { AuthConfig } from "../src/modules/auth/auth.types.js";
import { AuthService } from "../src/modules/auth/auth.service.js";
import { FakeAuthRepository } from "./support/fake-auth.repository.js";

const BASE_CONFIG: AuthConfig = {
  accessSecret: "test-secret-de-al-menos-32-caracteres-123456",
  accessTtlSeconds: 900,
  refreshTtlDays: 30,
  maxFailedAttempts: 3,
  lockMinutes: 15,
  issuer: "lct-backend",
  audience: "lct-mobile"
};

const fakeHasher = {
  hash: async (password: string) => `argon2id$${password}`,
  verify: async (hashValue: string, password: string) => hashValue === `argon2id$${password}`
};

function setup(configOverride: Partial<AuthConfig> = {}) {
  const repository = new FakeAuthRepository();
  let now = new Date("2026-12-01T12:00:00.000Z");
  let counter = 0;

  const service = new AuthService({
    repository,
    config: { ...BASE_CONFIG, ...configOverride },
    hasher: fakeHasher,
    clock: () => now,
    generateRefreshToken: () => `refresh-${++counter}`
  });

  return {
    repository,
    service,
    setNow: (value: Date) => {
      now = value;
    },
    advanceDays: (days: number) => {
      now = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
    }
  };
}

function seedUser(
  repository: FakeAuthRepository,
  overrides: { role?: "admin" | "worker"; isActive?: boolean; password?: string } = {}
) {
  return repository.addUser({
    username: "admin.demo",
    passwordHash: `argon2id$${overrides.password ?? "secreto"}`,
    fullName: "Administrador Demo",
    role: overrides.role ?? "admin",
    isActive: overrides.isActive ?? true
  });
}

describe("AuthService.login", () => {
  it("autentica credenciales válidas y no guarda el password en claro", async () => {
    const { service, repository } = setup();
    seedUser(repository);

    const result = await service.login({
      username: "  Admin.Demo ",
      password: "secreto",
      device: { name: "Telefono Demo", platform: "android" }
    });

    expect(result.user.username).toBe("admin.demo");
    expect(result.user.role).toBe("admin");
    expect(result.user.permissions).toContain("users.manage");
    expect(result.tokens.accessToken).toBeTypeOf("string");
    expect(result.tokens.refreshToken).toBe("refresh-1");
    expect(repository.refreshTokens[0].tokenHash).not.toBe("refresh-1");
    expect(repository.users[0].passwordHash).toBe("argon2id$secreto");
    expect(repository.audits.some((entry) => entry.event === "login_success")).toBe(true);
  });

  it("rechaza usuario inexistente y contraseña incorrecta", async () => {
    const { service, repository } = setup();
    seedUser(repository);

    await expect(
      service.login({ username: "fantasma", password: "secreto" })
    ).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });

    await expect(
      service.login({ username: "admin.demo", password: "incorrecto" })
    ).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
  });

  it("bloquea la cuenta tras superar el máximo de intentos fallidos", async () => {
    const { service, repository } = setup();
    const user = seedUser(repository);

    await expect(
      service.login({ username: "admin.demo", password: "x" })
    ).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
    await expect(
      service.login({ username: "admin.demo", password: "x" })
    ).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
    await expect(
      service.login({ username: "admin.demo", password: "x" })
    ).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });

    expect(user.failedLoginAttempts).toBe(3);
    expect(user.lockedUntil).not.toBeNull();

    await expect(
      service.login({ username: "admin.demo", password: "secreto" })
    ).rejects.toMatchObject({ code: "ACCOUNT_LOCKED" });
  });

  it("reinicia el contador cuando el bloqueo temporal expiró", async () => {
    const { service, repository, advanceDays } = setup();
    const user = seedUser(repository);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(
        service.login({ username: "admin.demo", password: "x" })
      ).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
    }
    expect(user.lockedUntil).not.toBeNull();

    advanceDays(1);

    await expect(
      service.login({ username: "admin.demo", password: "x" })
    ).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });

    expect(user.failedLoginAttempts).toBe(1);
    expect(user.lockedUntil).toBeNull();
  });

  it("rechaza cuentas desactivadas", async () => {
    const { service, repository } = setup();
    seedUser(repository, { isActive: false });

    await expect(
      service.login({ username: "admin.demo", password: "secreto" })
    ).rejects.toMatchObject({ code: "ACCOUNT_DISABLED" });
  });
});

describe("AuthService.refresh", () => {
  it("rota el refresh token e invalida el anterior", async () => {
    const { service, repository } = setup();
    seedUser(repository);

    const login = await service.login({ username: "admin.demo", password: "secreto" });
    const refreshed = await service.refresh({ refreshToken: login.tokens.refreshToken });

    expect(refreshed.tokens.refreshToken).not.toBe(login.tokens.refreshToken);
    expect(refreshed.tokens.refreshToken).toBe("refresh-2");
    expect(repository.refreshTokens[0].usedAt).not.toBeNull();
  });

  it("detecta reutilización de refresh token y revoca la sesión", async () => {
    const { service, repository } = setup();
    seedUser(repository);

    const login = await service.login({ username: "admin.demo", password: "secreto" });
    await service.refresh({ refreshToken: login.tokens.refreshToken });

    await expect(
      service.refresh({ refreshToken: login.tokens.refreshToken })
    ).rejects.toMatchObject({ code: "REFRESH_TOKEN_REUSED" });

    expect(repository.sessions[0].revokedReason).toBe("refresh_token_reuse");
    expect(repository.audits.some((entry) => entry.event === "refresh_reuse_detected")).toBe(true);
  });

  it("no amplía la vigencia máxima de la familia de 30 días", async () => {
    const { service, repository, advanceDays } = setup();
    seedUser(repository);

    const login = await service.login({ username: "admin.demo", password: "secreto" });
    const familyStart = new Date("2026-12-01T12:00:00.000Z");
    const maxExpiry = new Date(familyStart.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();

    advanceDays(10);
    const refreshed = await service.refresh({ refreshToken: login.tokens.refreshToken });

    expect(refreshed.tokens.refreshTokenExpiresAt).toBe(maxExpiry);
  });
});

describe("AuthService sesiones y permisos", () => {
  it.each([
    ["sin sesión", "SESSION_INVALID"],
    ["otro titular", "SESSION_INVALID"],
    ["expirada", "SESSION_EXPIRED"],
    ["cuenta inactiva", "ACCOUNT_DISABLED"]
  ])("no autoriza el contexto: %s", async (state, code) => {
    const { service, repository } = setup();
    const user = seedUser(repository, { isActive: state !== "cuenta inactiva" });
    const session = await repository.createSession({
      userId: state === "otro titular" ? "otro-usuario-ficticio" : user.id,
      deviceId: null,
      createdAt: new Date("2026-11-30T12:00:00Z"),
      expiresAt: new Date(state === "expirada" ? "2026-12-01T12:00:00Z" : "2026-12-02T12:00:00Z")
    });
    const sid = state === "sin sesión" ? "sesión-ausente" : session.id;
    await expect(service.getCurrentUser(user.id, sid)).rejects.toMatchObject({ code });
  });

  it("cierra la sesión en logout y luego rechaza /me", async () => {
    const { service, repository } = setup();
    const user = seedUser(repository);

    const login = await service.login({ username: "admin.demo", password: "secreto" });
    const sessionId = service.verifyAccessToken(login.tokens.accessToken).sid;

    await expect(service.getCurrentUser(user.id, sessionId)).resolves.toMatchObject({
      username: "admin.demo"
    });

    await service.logout(user.id, sessionId);

    await expect(service.getCurrentUser(user.id, sessionId)).rejects.toMatchObject({
      code: "SESSION_REVOKED"
    });
  });

  it("aplica permisos personalizados por usuario", async () => {
    const { service, repository } = setup();
    const user = seedUser(repository, { role: "worker" });

    repository.overrides[user.id] = [
      { permissionCode: "users.manage", granted: true },
      { permissionCode: "sales.create", granted: false }
    ];

    const result = await service.login({ username: "admin.demo", password: "secreto" });

    expect(result.user.permissions).toContain("users.manage");
    expect(result.user.permissions).not.toContain("sales.create");
  });

  it("revoca el dispositivo y sus sesiones", async () => {
    const { service, repository } = setup();
    seedUser(repository);

    const login = await service.login({
      username: "admin.demo",
      password: "secreto",
      device: { name: "Telefono", platform: "android" }
    });
    const deviceId = repository.devices[0].id;

    await service.revokeDevice(deviceId);

    expect(repository.devices[0].isActive).toBe(false);
    await expect(
      service.refresh({ refreshToken: login.tokens.refreshToken })
    ).rejects.toMatchObject({ code: "SESSION_REVOKED" });
  });
});
