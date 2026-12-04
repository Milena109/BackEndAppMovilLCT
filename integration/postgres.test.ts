import { randomBytes, randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createDatabaseChecker } from "../src/config/database.js";
import { assertDemoSeedEnvironment, withDemoSeedTransaction } from "../src/db/seed-guards.js";
import { AuthService } from "../src/modules/auth/auth.service.js";
import { MAX_FAILED_LOGIN_ATTEMPTS, LOCK_MINUTES } from "../src/modules/auth/auth.constants.js";
import { PostgresAuthRepository } from "../src/modules/auth/postgres-auth.repository.js";
import { hashRefreshToken } from "../src/modules/auth/token.js";
import { appPool, Fixtures } from "./fixtures.js";

const pool = appPool();
const fixtures = new Fixtures(pool);
const repo = new PostgresAuthRepository(pool);
const service = new AuthService({ repository: repo, config: {
  accessSecret: randomBytes(32).toString("hex"), issuer: "lct-test", audience: "lct-test",
  accessTtlSeconds: 900, refreshTtlDays: 30, maxFailedAttempts: MAX_FAILED_LOGIN_ATTEMPTS, lockMinutes: LOCK_MINUTES
} });
const api = request(createApp({ checkDatabase: createDatabaseChecker(pool), authService: service }));

beforeAll(async () => {
  // Referencias compartidas de solo lectura, nunca cargar o reparar el catálogo con el seed.
  const refs = await pool.query(`SELECT 1 FROM roles, permissions
    WHERE roles.code IN ('admin','worker') AND permissions.code='reports.general'`);
  if (refs.rowCount !== 2) throw new Error("Faltan referencias de prueba: admin, worker y reports.general (ver runbook).");
});
afterEach(() => fixtures.clean());
afterAll(() => pool.end());

it("aplica UNIQUE, FK y CHECK en los usuarios de prueba", async () => {
  const a = await fixtures.worker(), b = await fixtures.worker();
  await expect(pool.query("UPDATE users SET username=$1 WHERE id=$2", [a.username, b.id])).rejects.toMatchObject({ code: "23505" });
  await expect(pool.query("UPDATE users SET role_code=$1 WHERE id=$2", [randomUUID(), a.id])).rejects.toMatchObject({ code: "23503" });
  await expect(pool.query("UPDATE users SET failed_login_attempts=-1 WHERE id=$1", [a.id])).rejects.toMatchObject({ code: "23514" });
});

it("distingue contraseña incorrecta, login activo y cuenta desactivada", async () => {
  const active = await fixtures.worker(), inactive = await fixtures.worker(false);
  await expect(service.login({ ...active, password: randomUUID() })).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
  expect((await repo.findUserById(active.id))?.failedLoginAttempts).toBe(1);
  expect((await service.login(active)).user.id).toBe(active.id);
  expect((await repo.findUserById(active.id))?.failedLoginAttempts).toBe(0);
  await expect(service.login(inactive)).rejects.toMatchObject({ code: "ACCOUNT_DISABLED" });
});

it("resuelve permisos vigentes y exige devices.manage en la ruta protegida", async () => {
  const user = await fixtures.worker();
  const { tokens } = await service.login(user);
  const auth = `Bearer ${tokens.accessToken}`;
  const me = () => api.get("/api/v1/auth/me").set("Authorization", auth).expect(200);
  const base = (await me()).body.user.permissions;
  expect(base).toContain("sales.create");
  expect(base).not.toContain("reports.general");
  await pool.query("INSERT INTO user_permissions (user_id,permission_code,granted) VALUES ($1,'reports.general',true)", [user.id]);
  expect((await me()).body.user.permissions).toContain("reports.general");
  await api.post(`/api/v1/auth/devices/${randomUUID()}/revoke`).set("Authorization", auth).expect(403);
});

it("el mismo dispositivo no se revoca como worker (403) y sí como admin autenticado por HTTP (204)", async () => {
  async function login(role: "worker" | "admin") {
    const { username, password } = await fixtures.user(role);
    const res = await api.post("/api/v1/auth/login").send({ username, password, device: { platform: "android" } }).expect(200);
    expect(res.body.user.role).toBe(role);
    return res.body.tokens.accessToken as string;
  }
  const worker = await login("worker"), admin = await login("admin");
  const deviceId = (await repo.findSessionById(service.verifyAccessToken(worker).sid))?.deviceId;
  if (!deviceId) throw new Error("Falta el dispositivo del trabajador.");
  const revoke = (jwt: string) => api.post(`/api/v1/auth/devices/${deviceId}/revoke`).set("Authorization", `Bearer ${jwt}`);
  await revoke(worker).expect(403);
  expect((await repo.findDeviceById(deviceId))?.isActive).toBe(true);
  await revoke(admin).expect(204);
  expect((await repo.findDeviceById(deviceId))?.isActive).toBe(false);
});

it("dos incrementos concurrentes alcanzan el umbral real y persisten el bloqueo de 15 minutos", async () => {
  const user = await fixtures.worker();
  const now = new Date();
  // Situar el fixture en el borde de la política, sin generar una ráfaga de logins.
  await pool.query("UPDATE users SET failed_login_attempts=$2 WHERE id=$1", [user.id, MAX_FAILED_LOGIN_ATTEMPTS - 2]);
  const fail = () => repo.registerFailedLogin({ userId: user.id, now, maxFailedAttempts: MAX_FAILED_LOGIN_ATTEMPTS, lockMinutes: LOCK_MINUTES });
  const results = await Promise.all([fail(), fail()]);
  results.sort((a, b) => a.attempts - b.attempts);
  const until = new Date(now.getTime() + LOCK_MINUTES * 60_000);
  expect(results).toEqual([{ attempts: MAX_FAILED_LOGIN_ATTEMPTS - 1, lockedUntil: null },
    { attempts: MAX_FAILED_LOGIN_ATTEMPTS, lockedUntil: until }]);
  expect(await repo.findUserById(user.id)).toMatchObject({ failedLoginAttempts: MAX_FAILED_LOGIN_ATTEMPTS, lockedUntil: until });
  await expect(service.login(user).then(() => undefined)).rejects.toMatchObject({ code: "ACCOUNT_LOCKED" });
});

it("dos incrementos concurrentes conservan ambos intentos", async () => {
  const { id: userId } = await fixtures.worker();
  const fail = () => repo.registerFailedLogin({ userId, now: new Date(), maxFailedAttempts: 10, lockMinutes: 15 });
  const results = await Promise.all([fail(), fail()]);
  expect(results.map(r => r.attempts).sort()).toEqual([1, 2]);
  expect((await repo.findUserById(userId))?.failedLoginAttempts).toBe(2);
});

it("dos rotaciones simultáneas confirman un reemplazo y revierten la inserción perdedora", async () => {
  const { tokens } = await service.login(await fixtures.worker());
  const current = await repo.findRefreshTokenByHash(hashRefreshToken(tokens.refreshToken));
  if (!current) throw new Error("Falta el token inicial del fixture.");
  const rotate = () => repo.rotateRefreshToken({ currentTokenId: current.id, sessionId: current.sessionId,
    newTokenHash: hashRefreshToken(randomUUID()), now: new Date(), newExpiresAt: current.expiresAt });
  const rotations = await Promise.all([rotate(), rotate()]);
  expect(rotations.map(r => r.status).sort()).toEqual(["reuse", "rotated"]);
  const winner = rotations.find(r => r.status === "rotated")!;
  const original = await repo.findRefreshTokenByHash(current.tokenHash);
  expect(original?.replacedByTokenId).toBe(winner.token.id);
  const family = await pool.query("SELECT id FROM refresh_tokens WHERE session_id=$1", [current.sessionId]);
  expect(family.rows.map(r => r.id).sort()).toEqual([current.id, winner.token.id].sort());
});

it("un refresh ya rotado revoca inmediatamente la familia y el acceso vigente, sin logout", async () => {
  const user = await fixtures.worker();
  const first = (await service.login(user)).tokens;
  const next = (await service.refresh({ refreshToken: first.refreshToken })).tokens;
  const { sid } = service.verifyAccessToken(next.accessToken);
  expect((await service.getCurrentUser(user.id, sid)).id).toBe(user.id);
  const refresh = (refreshToken: string) => service.refresh({ refreshToken }).then(() => undefined);
  await expect(refresh(first.refreshToken)).rejects.toMatchObject({ code: "REFRESH_TOKEN_REUSED" });
  expect((await repo.findSessionById(sid))?.revokedReason).toBe("refresh_token_reuse");
  for (const token of [first, next]) {
    expect((await repo.findRefreshTokenByHash(hashRefreshToken(token.refreshToken)))?.revokedAt).toBeInstanceOf(Date);
  }
  await expect(service.getCurrentUser(user.id, sid)).rejects.toMatchObject({ code: "SESSION_REVOKED" });
  await expect(refresh(next.refreshToken)).rejects.toMatchObject({ code: "SESSION_REVOKED" });
});

it("logout persiste la revocación de sesión y refresh y cierra el acceso", async () => {
  const { tokens } = await service.login(await fixtures.worker());
  const auth = `Bearer ${tokens.accessToken}`;
  await api.post("/api/v1/auth/logout").set("Authorization", auth).expect(204);
  const session = await repo.findSessionById(service.verifyAccessToken(tokens.accessToken).sid);
  expect(session?.revokedReason).toBe("logout");
  expect((await repo.findRefreshTokenByHash(hashRefreshToken(tokens.refreshToken)))?.revokedAt).toBeInstanceOf(Date);
  await api.get("/api/v1/auth/me").set("Authorization", auth).expect(401);
});

it("revocar el dispositivo revoca sus sesiones y sus refresh persistidos", async () => {
  const user = await fixtures.worker();
  const first = await service.login({ ...user, device: { platform: "android" } });
  const sid = service.verifyAccessToken(first.tokens.accessToken).sid;
  const deviceId = (await repo.findSessionById(sid))?.deviceId;
  if (!deviceId) throw new Error("Falta el dispositivo del fixture.");
  const second = await service.login({ ...user, device: { deviceId } });
  await service.revokeDevice(deviceId);
  expect((await repo.findDeviceById(deviceId))?.isActive).toBe(false);
  for (const { tokens } of [first, second]) {
    const token = await repo.findRefreshTokenByHash(hashRefreshToken(tokens.refreshToken));
    expect(token?.revokedAt).toBeInstanceOf(Date);
    expect((await repo.findSessionById(service.verifyAccessToken(tokens.accessToken).sid))?.revokedReason).toBe("admin_revoked");
  }
});

it("la guarda transaccional del seed rechaza cuentas no demo sin ejecutar el escritor", async () => {
  expect(() => assertDemoSeedEnvironment({ nodeEnv: "test", database: "lct_test" })).toThrow();
  await fixtures.worker(false);
  const client = await pool.connect();
  const write = vi.fn(async () => {});
  try {
    await expect(withDemoSeedTransaction(client, write)).rejects.toThrow(/cuentas no demo/);
    expect(write).not.toHaveBeenCalled();
  } finally { client.release(); }
});
