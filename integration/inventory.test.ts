import { randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import request from "supertest";
import { afterAll, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { AuthService } from "../src/modules/auth/auth.service.js";
import { PostgresAuthRepository } from "../src/modules/auth/postgres-auth.repository.js";
import { movementSchema } from "../src/modules/inventory/inventory.schemas.js";
import type { Actor } from "../src/modules/inventory/inventory.service.js";
import { PostgresInventoryRepository } from "../src/modules/inventory/postgres-inventory.repository.js";
import { ROLE_PERMISSIONS } from "../src/modules/permissions/permissions.constants.js";
import { appPool, Fixtures } from "./fixtures.js";

const pool = appPool();
afterAll(() => pool.end());

it("persiste el libro y el ACK atómicamente con la matriz de la app, sin fixtures confirmados", async () => {
  const client = await pool.connect(); // Guarded physical connection; no migrator credential.
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    // Exercise real SQL, constraints and rollback, sandboxing repository COMMIT
    // at a savepoint so the append-only fixtures never persist. This single-client
    // test does not prove concurrency across physical transactions.
    const query = ((sql: string, values?: unknown[]) => {
      switch (sql) {
        case "BEGIN ISOLATION LEVEL READ COMMITTED": return client.query("SAVEPOINT inv_write");
        case "COMMIT": return client.query("RELEASE SAVEPOINT inv_write");
        case "ROLLBACK": return client.query("ROLLBACK TO SAVEPOINT inv_write").then(() => client.query("RELEASE SAVEPOINT inv_write"));
        default: return client.query(sql, values);
      }
    }) as Pool["query"];
    const repo = new PostgresInventoryRepository({ query, connect: async () => ({ query, release: () => {} }) });

    async function fixtureActor(role: "admin" | "worker"): Promise<Actor & { deviceId: string }> {
      const id = randomUUID(), username = `it.${id}`;
      await client.query(`INSERT INTO public.users (id,username,password_hash,role_code,is_active,is_demo)
        VALUES ($1,$2,$3,$4,true,false)`, [id, username, "unused-rollback-fixture", role]);
      const { rows: [device] } = await client.query(`INSERT INTO public.devices (user_id,platform,last_seen_at)
        VALUES ($1,'android',clock_timestamp()) RETURNING id`, [id]);
      const { rows: [session] } = await client.query(`INSERT INTO public.auth_sessions (user_id,device_id,created_at,expires_at)
        VALUES ($1,$2,clock_timestamp(),clock_timestamp()+interval '5 minutes') RETURNING id`, [id, device.id]);
      return { user: { id, username, role, fullName: null, isActive: true, permissions: [...ROLE_PERMISSIONS[role]] },
        deviceId: device.id, sessionId: session.id };
    }

    const admin = await fixtureActor("admin"), worker = await fixtureActor("worker");
    const { rows: [category] } = await client.query(
      "INSERT INTO public.catalog_categories (name,created_by,updated_by) VALUES ($1,$2,$2) RETURNING id", [`Fixture ${randomUUID()}`, admin.user.id]);
    const { rows: [product] } = await client.query(`INSERT INTO public.catalog_products
      (category_id,code,name,stock_alert_threshold,created_by,updated_by)
      VALUES ($1,$2,'Fixture',120,$3,$3) RETURNING id`, [category.id, randomUUID(), admin.user.id]);
    const id = product.id as string;
    const visible = { includeInactive: false, canReadCost: true };
    const workerView = { ...visible, canReadCost: false };
    const base = { occurredAt: "2026-12-01T10:00:00Z", reason: "Fixture" };
    const opening = movementSchema.parse({ ...base, kind: "opening", expectedVersion: 0, operationId: randomUUID(),
      quantity: 120, cost: { totalCostCents: "850" } });
    expect(await repo.get(id, visible)).toMatchObject({ version: 0, stock: 0, lowStock: true });
    const initial = await repo.record(id, opening, admin);
    expect(initial).toMatchObject({ replay: false, ack: { status: "confirmed", version: 1, operationId: opening.operationId } });
    expect(await repo.get(id, visible)).toMatchObject({ version: 1, stock: 120, lowStock: true,
      valuation: { status: "known", totalValue10000: "85000", average: { unitCost10000: "708", residualValue10000: "40" } } });

    const purchase = movementSchema.parse({ ...base, kind: "purchase", operationId: randomUUID(), quantity: 2,
      cost: { unitCost10000: "1000" }, referenceOperationId: opening.operationId });
    // Force a DB check failure on INSERT, not a preflight schema rejection.
    await expect(repo.record(id, { ...purchase, reason: "" }, admin)).rejects.toMatchObject({ code: "23514" });
    expect(await repo.get(id, visible)).toMatchObject({ stock: 120, version: 1 });
    await repo.record(id, purchase, admin);
    expect(await repo.get(id, visible)).toMatchObject({ stock: 122, lowStock: false, version: 2,
      valuation: { totalValue10000: "87000", average: { unitCost10000: "713", residualValue10000: "14" } } });
    expect(await repo.record(id, opening, admin)).toEqual({ replay: true, ack: initial.ack });
    await expect(repo.record(id, { ...opening, quantity: 119 }, admin)).rejects.toMatchObject({ code: "OPERATION_UUID_CONFLICT" });
    await expect(repo.record(id, opening, worker)).rejects.toMatchObject({ code: "OPERATION_UUID_CONFLICT" });

    const waste = movementSchema.parse({ ...base, kind: "expiry", operationId: randomUUID(), quantity: 3 });
    const adjustment = movementSchema.parse({ ...base, kind: "surplus", operationId: randomUUID(), quantity: 1,
      expectedVersion: 2, pendingReviewed: true, cost: { unitCost10000: "500" } });
    await expect(repo.record(id, { ...waste, quantity: 123 }, worker)).rejects.toMatchObject({ code: "INSUFFICIENT_STOCK" });
    await repo.record(id, waste, worker);
    await expect(repo.record(id, adjustment, admin)).rejects.toMatchObject({ code: "INVENTORY_VERSION_CONFLICT" });
    await repo.record(id, movementSchema.parse({ ...adjustment, expectedVersion: 3 }), admin);
    expect(await repo.get(id, visible)).toMatchObject({ stock: 120, version: 4,
      valuation: { status: "known", totalValue10000: null, exactValue10000: { numerator: "5207000", denominator: "61" } } });
    expect(await repo.get(id, workerView)).not.toHaveProperty("valuation");
    const list = await repo.list({ ...visible, after: id, limit: 1 });
    expect(list.items.some(item => item.productId === id)).toBe(false);
    const own = await repo.history(id, { ...workerView, actorId: worker.user.id, limit: 1 });
    expect(own).toMatchObject({ items: [{ actorId: worker.user.id, deviceId: worker.deviceId, stockBefore: 122,
      stockAfter: 119, version: 3 }], nextCursor: null });
    expect(own.items[0]).not.toHaveProperty("cost");
    const historic = await repo.history(id, { ...visible, actorId: null, limit: 1, beforeVersion: 3 });
    expect(historic).toMatchObject({ items: [{ version: 2, referenceOperationId: opening.operationId,
      cost: { input: { unitCost10000: "1000" }, entryValue10000: "2000" } }], nextCursor: 2 });

    await client.query("UPDATE public.catalog_products SET is_active=false WHERE id=$1", [id]);
    await expect(repo.get(id, visible)).rejects.toMatchObject({ code: "PRODUCT_NOT_FOUND" });
    await expect(repo.record(id, { ...waste, operationId: randomUUID() }, worker)).rejects.toMatchObject({ code: "PRODUCT_NOT_FOUND" });
    expect(await repo.record(id, opening, admin)).toEqual({ replay: true, ack: initial.ack });
    expect(await repo.get(id, { ...visible, includeInactive: true })).toMatchObject({ stock: 120, lowStock: false });
    await client.query("SAVEPOINT denied");
    await expect(client.query("DELETE FROM public.inventory_movements WHERE operation_id=$1", [opening.operationId]))
      .rejects.toMatchObject({ code: "42501" });
    await client.query("ROLLBACK TO SAVEPOINT denied");
  } finally {
    try { await client.query("ROLLBACK"); }
    finally { client.release(true); }
  }
});

// These are real commits with uniquely named fictitious fixtures. The app
// credentials deliberately have no DELETE privilege on the ledger/grants.
it("confirma carreras en conexiones físicas distintas y recupera ACK con app, conexión y sesión nuevas", async () => {
  const fixtures = new Fixtures(pool);
  const [adminCredentials, workerCredentials, otherCredentials] = await Promise.all([
    fixtures.user("admin"), fixtures.worker(), fixtures.worker()
  ]);
  const config = { accessSecret: randomBytes(32).toString("hex"), issuer: "lct-test-inventory", audience: "lct-test-inventory",
    accessTtlSeconds: 900, refreshTtlDays: 30, maxFailedAttempts: 10, lockMinutes: 15 };
  const application = (db: Pool) => {
    const auth = new AuthService({ repository: new PostgresAuthRepository(db), config });
    const repo = new PostgresInventoryRepository(db);
    return { auth, repo, api: request(createApp({ checkDatabase: async () => true, authService: auth, inventoryRepository: repo })) };
  };
  const writer = appPool();
  let recovered: { operationId: string; productId: string; version: number; recordedAt: string; status: "confirmed" } | undefined;
  let originDevice: string | undefined;
  try {
    const { auth, repo, api } = application(writer);
    const login = async (credentials: typeof adminCredentials) => {
      const result = await auth.login({ ...credentials, device: { platform: "android" } });
      const token = result.tokens.accessToken;
      return { token: `Bearer ${token}`, actor: { user: result.user, sessionId: auth.verifyAccessToken(token).sid }, deviceId: result.deviceId! };
    };
    const admin = await login(adminCredentials), worker = await login(workerCredentials), other = await login(otherCredentials);
    originDevice = worker.deviceId;
    const { rows: [category] } = await writer.query<{ id: string }>(`INSERT INTO public.catalog_categories
      (name,created_by,updated_by) VALUES($1,$2,$2) RETURNING id`, [`Fixture inventory ${randomUUID()}`, admin.actor.user.id]);
    const product = async () => (await writer.query<{ id: string }>(`INSERT INTO public.catalog_products
      (category_id,code,name,stock_alert_threshold,created_by,updated_by) VALUES($1,$2,'Fixture inventory',0,$3,$3) RETURNING id`,
      [category!.id, randomUUID(), admin.actor.user.id])).rows[0]!.id;
    const a = await product(), b = await product();
    const root = "/api/v1/inventory";
    const grants = `${root}/workers/${worker.actor.user.id}/cost-grants`;
    const at = "2026-12-01T10:00:00.000Z";
    const entry = { kind: "purchase", quantity: 5, reason: "Fixture", occurredAt: at, operationId: randomUUID() };
    const cost = { totalCostCents: "4" };
    const visible = { includeInactive: false, canReadCost: true };
    const loss = { kind: "loss", quantity: 3, reason: "Fixture", occurredAt: at };

    type Write = (repo: PostgresInventoryRepository) => Promise<unknown>;
    const race = async (first: Write, second: Write) => {
      const left = await writer.connect(), right = await writer.connect();
      try {
        const backend = async (client: typeof left) => (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
        expect(await backend(left)).not.toBe(await backend(right));
        let beginCount = 0, open!: () => void;
        const barrier = new Promise<void>(resolve => { open = resolve; });
        const isolatedRepo = (client: typeof left) => {
          const query = (async (sql: string, args?: unknown[]) => {
            const result = await client.query(sql, args);
            if (sql.startsWith("BEGIN")) { if (++beginCount === 2) open(); await barrier; }
            return result;
          }) as Pool["query"];
          return new PostgresInventoryRepository({ query, connect: async () => ({ query, release: () => {} }) });
        };
        const results = await Promise.allSettled([first(isolatedRepo(left)), second(isolatedRepo(right))]);
        expect(beginCount).toBe(2);
        return results;
      } finally { left.release(true); right.release(true); }
    };
    const put = (id: string, data: unknown, actor = worker.actor): Write => store => store.record(id, movementSchema.parse(data), actor);
    const same = await race(put(a, entry, other.actor), put(a, entry, other.actor));
    expect(same).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "fulfilled", value: expect.objectContaining({ replay: false }) }),
      expect.objectContaining({ status: "fulfilled", value: expect.objectContaining({ replay: true }) })
    ]));
    const firstAck = await repo.lookupAck(entry.operationId, other.actor);
    expect(same.every(result => result.status === "fulfilled" && (result.value as { ack: unknown }).ack &&
      JSON.stringify((result.value as { ack: unknown }).ack) === JSON.stringify(firstAck))).toBe(true);
    expect(await repo.get(a, visible)).toMatchObject({ stock: 5, version: 1, valuationStatus: "provisional" });

    const reused = randomUUID();
    const different = await race(put(b, { ...entry, operationId: reused, quantity: 2 }), put(b, { ...entry, operationId: reused, quantity: 3 }));
    expect(different.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(different.find(r => r.status === "rejected")).toMatchObject({ reason: { code: "OPERATION_UUID_CONFLICT" } });
    expect(await repo.get(b, visible)).toMatchObject({ version: 1 });
    const losses = [randomUUID(), randomUUID()];
    const competing = await race(put(a, { ...loss, operationId: losses[0] }), put(a, { ...loss, operationId: losses[1] }));
    expect(competing.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(competing.find(r => r.status === "rejected")).toMatchObject({ reason: { code: "INSUFFICIENT_STOCK" } });
    await expect(repo.lookupAck(losses[competing.findIndex(r => r.status === "rejected")]!, worker.actor))
      .rejects.toMatchObject({ code: "ACK_NOT_FOUND" });
    expect(await repo.get(a, visible)).toMatchObject({ stock: 2, version: 2 });

    const issue = (mode: string, grantId: string, expiresAt?: string) => api.post(grants).set("Authorization", admin.token)
      .send({ mode, grantId, expiresAt, reason: "Fixture" });
    const completionPath = `${root}/products/${a}/movements/${entry.operationId}/cost-completion`;
    const completion = { operationId: randomUUID(), reason: "Factura", cost, grantId: randomUUID() };
    await api.post(completionPath).set("Authorization", worker.token).send(completion).expect(403);
    await api.post(grants).set("Authorization", worker.token).send({ grantId: randomUUID(), mode: "permanent", reason: "Fixture" }).expect(403);
    await issue("singleUse", completion.grantId).expect(201);
    const losing = { ...entry, operationId: randomUUID(), cost, grantId: completion.grantId };
    // A failing INSERT rolls the full transaction back and leaves the grant usable.
    await expect(repo.record(a, { ...movementSchema.parse(losing), reason: "" }, worker.actor)).rejects.toMatchObject({ code: "23514" });
    expect(await repo.grants.mine(worker.actor)).toMatchObject({ grants: [{ grantId: completion.grantId }] });
    await api.post(completionPath).set("Authorization", other.token).send(completion).expect(403);
    const complete = (body: typeof completion): Write => store => store.record(a, { ...body, kind: "costCompletion",
      referenceOperationId: entry.operationId }, worker.actor);
    // Compete across products, so the per-worker lock (not the per-product lock) arbitrates.
    const crossProduct: Write = store => store.record(b, { ...completion, operationId: losing.operationId, kind: "costCompletion",
      referenceOperationId: reused }, worker.actor);
    const single = await race(complete(completion), crossProduct);
    expect(single.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(single.find(r => r.status === "rejected")).toMatchObject({ reason: { code: "COST_GRANT_REQUIRED" } });
    recovered = (single.find(r => r.status === "fulfilled") as PromiseFulfilledResult<{ ack: typeof firstAck }>).value.ack;
    expect(await (recovered.productId === a ? complete(completion) : crossProduct)(repo)).toEqual({ replay: true, ack: recovered });
    expect(await repo.grants.mine(worker.actor)).toMatchObject({ grants: [] });
    expect(await repo.grants.list(worker.actor.user.id, admin.actor)).toMatchObject({ items: [{ status: "consumed",
      consumption: { operationId: recovered.operationId } }] });
    const permanent = randomUUID();
    await issue("permanent", permanent).expect(201);
    await writer.query("INSERT INTO public.user_permissions(user_id,permission_code,granted) VALUES ($1,'inventory.entry.create',false)",
      [worker.actor.user.id]);
    await api.post(`${root}/products/${b}/movements`).set("Authorization", worker.token)
      .send({ ...entry, operationId: randomUUID(), cost, grantId: permanent }).expect(403);
    if (recovered.productId === b) await api.post(completionPath).set("Authorization", worker.token)
      .send({ ...completion, grantId: permanent }).expect(201);
    await api.post(completionPath).set("Authorization", worker.token)
      .send({ ...completion, operationId: randomUUID(), grantId: permanent }).expect(409);
    expect(await repo.get(a, visible)).toMatchObject({ stock: 2, version: 3, hasUnresolvedCosts: false,
      valuation: { status: "known", totalValue10000: "160" } });
    expect(await repo.history(a, { ...visible, actorId: null, limit: 5 })).toMatchObject({ items: [
      { kind: "costCompletion", quantity: 0, stockBefore: 2, stockAfter: 2 },
      { kind: "loss", outflowValue10000: { numerator: "240", denominator: "1" } },
      { kind: "purchase", entryCostStatus: "completed" }
    ] });
    expect(await repo.history(a, { ...visible, actorId: null, limit: 5, asOfVersion: 2 })).toMatchObject({ items: [
      { kind: "loss", valuationStatus: "provisional", outflowValue10000: null }, { kind: "purchase", entryCostStatus: "pending" }
    ] });
    const own = (await api.get(`${root}/products/${a}/movements`).set("Authorization", worker.token).expect(200)).body;
    expect(own.items.every((row: object) => !("cost" in row) && !("outflowValue10000" in row))).toBe(true);
    const revoke = `${grants}/${permanent}/revoke`;
    expect((await api.post(revoke).set("Authorization", admin.token).send({ reason: "Retiro" }).expect(200)).body)
      .toMatchObject({ status: "revoked", revocation: { reason: "Retiro", actorId: admin.actor.user.id } });
    expect((await api.post(completionPath).set("Authorization", worker.token)
      .send({ ...completion, operationId: randomUUID(), grantId: permanent }).expect(403)).body.error.code).toBe("COST_GRANT_REQUIRED");
    const temp = randomUUID();
    const dbTime = async () => (await writer.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now;
    await issue("temporary", temp, new Date((await dbTime()).getTime() - 1000).toISOString()).expect(400);
    const until = new Date((await dbTime()).getTime() + 1000).toISOString();
    await issue("temporary", temp, until).expect(201);
    await writer.query("SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM ($1::timestamptz - clock_timestamp()))) + 0.05)", [until]);
    expect(await repo.grants.list(worker.actor.user.id, admin.actor)).toMatchObject({ items: expect.arrayContaining([
      expect.objectContaining({ grantId: temp, status: "expired", expiresAt: new Date(until) })
    ]) });
    expect((await api.post(completionPath).set("Authorization", worker.token)
      .send({ ...completion, operationId: randomUUID(), grantId: temp }).expect(403)).body.error.code).toBe("COST_GRANT_REQUIRED");
  } finally { await writer.end(); }

  const reader = appPool();
  try {
    expect(recovered).toBeDefined();
    const { api, auth } = application(reader);
    const root = "/api/v1/inventory";
    const path = `${root}/acks/${recovered!.operationId}`;
    const login = async (credentials: typeof workerCredentials, deviceId?: string) => {
      const result = await auth.login({ ...credentials, device: { platform: "android", ...(deviceId ? { deviceId } : {}) } });
      return `Bearer ${result.tokens.accessToken}`;
    };
    await api.get(path).expect(401);
    await api.get(path).set("Authorization", await login(workerCredentials)).expect(404);
    await api.get(path).set("Authorization", await login(otherCredentials)).expect(404);
    await api.get(path).set("Authorization", await login(adminCredentials)).expect(404);
    const origin = await login(workerCredentials, originDevice);
    expect((await api.get(path).set("Authorization", origin).expect("Cache-Control", "no-store").expect(200)).body).toEqual(recovered);
    await auth.revokeDevice(originDevice!);
    await api.get(path).set("Authorization", origin).expect(401);
  } finally { await reader.end(); }
}, 25_000);

it("recupera el ACK del POST duplicado con una sola fila de historial", async () => {
  // Real commits to lct_test only: the immutable ledger retains this synthetic fixture.
  const actor = await new Fixtures(pool).user("admin");
  const config = { accessSecret: randomBytes(32).toString("hex"), issuer: "lct-test-ack", audience: "lct-test-ack",
    accessTtlSeconds: 900, refreshTtlDays: 30, maxFailedAttempts: 10, lockMinutes: 15 };
  const session = async (db: Pool, deviceId?: string) => {
    const auth = new AuthService({ repository: new PostgresAuthRepository(db), config });
    const login = await auth.login({ ...actor, device: { platform: "android", ...(deviceId ? { deviceId } : {}) } });
    return { api: request(createApp({ checkDatabase: async () => true, authService: auth,
      inventoryRepository: new PostgresInventoryRepository(db) })), token: `Bearer ${login.tokens.accessToken}`,
      deviceId: login.deviceId!, sid: auth.verifyAccessToken(login.tokens.accessToken).sid };
  };
  const origin = await session(pool);
  const category = await pool.query<{ id: string }>(`INSERT INTO public.catalog_categories
    (name,created_by,updated_by) VALUES ($1,$2,$2) RETURNING id`, [`Fixture ACK ${randomUUID()}`, actor.id]);
  const product = await pool.query<{ id: string }>(`INSERT INTO public.catalog_products
    (category_id,code,name,stock_alert_threshold,created_by,updated_by) VALUES ($1,$2,'Fixture ACK',0,$3,$3) RETURNING id`,
    [category.rows[0]!.id, randomUUID(), actor.id]);
  const productId = product.rows[0]!.id, operationId = randomUUID();
  const path = `/api/v1/inventory/products/${productId}`, movements = `${path}/movements`;
  const body = { operationId, kind: "purchase", quantity: 5, occurredAt: "2026-12-01T10:00:00Z", reason: "Fixture ACK" };
  expect((await origin.api.get(path).set("Authorization", origin.token).expect(200)).body).toMatchObject({ version: 0, stock: 0 });
  const first = (await origin.api.post(movements).set("Authorization", origin.token).send(body).expect(201)).body;
  expect(first).toMatchObject({ status: "confirmed", productId, operationId, version: 1, recordedAt: expect.any(String) });

  const reader = appPool();
  try {
    const retry = await session(reader, origin.deviceId);
    expect(retry.deviceId).toBe(origin.deviceId);
    expect(retry.sid).not.toBe(origin.sid);
    expect((await retry.api.post(movements).set("Authorization", retry.token).send(body).expect(200)).body).toEqual(first);
    expect((await retry.api.get(`/api/v1/inventory/acks/${operationId}`).set("Authorization", retry.token).expect(200)).body).toEqual(first);
    const history = (await retry.api.get(movements).set("Authorization", retry.token).expect(200)).body;
    expect(history.items).toHaveLength(1);
    expect(history).toMatchObject({ nextCursor: null, asOfVersion: 1, items: [
      { productId, operationId, actorId: actor.id, deviceId: origin.deviceId, version: 1, quantity: 5, stockBefore: 0, stockAfter: 5 }
    ] });
    expect((await retry.api.get(path).set("Authorization", retry.token).expect(200)).body).toMatchObject({ version: 1, stock: 5 });
    const count = await reader.query(`SELECT count(product_id)::int AS total FROM public.inventory_movements WHERE product_id=$1`, [productId]);
    expect(count.rows).toEqual([{ total: 1 }]);
  } finally { await reader.end(); }
});
