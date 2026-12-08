import { randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import request from "supertest";
import { afterAll, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { AuthService } from "../src/modules/auth/auth.service.js";
import { argon2PasswordHasher } from "../src/modules/auth/password.js";
import { PostgresAuthRepository } from "../src/modules/auth/postgres-auth.repository.js";
import { PostgresCatalogRepository } from "../src/modules/catalog/postgres-catalog.repository.js";
import { PostgresCashRepository } from "../src/modules/cash/postgres-cash.repository.js";
import { PostgresFinanceRepository } from "../src/modules/finance/postgres-finance.repository.js";
import { PostgresInventoryRepository } from "../src/modules/inventory/postgres-inventory.repository.js";
import { PostgresSalesRepository } from "../src/modules/sales/postgres-sales.repository.js";
import { appPool } from "./fixtures.js";

const pool = appPool();
afterAll(() => pool.end());

it("etapa 5: cierra caja con diferencia justificada y anula con devolución y reposición explícita", async () => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const query = ((sql: string, values?: unknown[]) => {
      switch (sql) {
        case "BEGIN ISOLATION LEVEL READ COMMITTED": return client.query("SAVEPOINT stage5");
        case "COMMIT": return client.query("RELEASE SAVEPOINT stage5");
        case "ROLLBACK": return client.query("ROLLBACK TO SAVEPOINT stage5")
          .then(() => client.query("RELEASE SAVEPOINT stage5"));
        default: return client.query(sql, values);
      }
    }) as Pool["query"];
    const db = { query, connect: async () => ({ query, release: () => {} }) } as unknown as Pool;
    const auth = new AuthService({ repository: new PostgresAuthRepository(db), config: {
      accessSecret: randomBytes(32).toString("hex"), issuer: "lct-it-stage5", audience: "lct-it-stage5",
      accessTtlSeconds: 900, refreshTtlDays: 30, maxFailedAttempts: 5, lockMinutes: 5 } });
    const api = request(createApp({ checkDatabase: async () => true, authService: auth,
      catalogRepository: new PostgresCatalogRepository(db), inventoryRepository: new PostgresInventoryRepository(db),
      salesRepository: new PostgresSalesRepository(db), cashRepository: new PostgresCashRepository(db),
      financeRepository: new PostgresFinanceRepository(db) }));
    const root = "/api/v1", password = randomUUID();
    const passwordHash = await argon2PasswordHasher.hash(password);
    const account = async (role: "admin" | "worker") => {
      const id = randomUUID(), username = `it.${id}`;
      await client.query("INSERT INTO public.users (id,username,password_hash,role_code,is_active,is_demo) VALUES ($1,$2,$3,$4,true,false)",
        [id, username, passwordHash, role]);
      return { id, username, password };
    };
    const login = async (user: Awaited<ReturnType<typeof account>>) => `Bearer ${(await auth.login({ username: user.username,
      password: user.password, device: { platform: "android" } })).tokens.accessToken}`;
    const admin = await account("admin"), worker = await account("worker");
    const adminToken = await login(admin), workerToken = await login(worker);
    const post = (path: string, body: unknown, token = workerToken) => api.post(root + path)
      .set("Authorization", token).send(body as object);
    const get = (path: string, token = workerToken) => api.get(root + path).set("Authorization", token);
    const { rows: [category] } = await client.query<{ id: string }>(
      "INSERT INTO public.catalog_categories (name,created_by,updated_by) VALUES ($1,$2,$2) RETURNING id",
      [`Fixture ${randomUUID()}`, admin.id]);
    const catalog = new PostgresCatalogRepository(db);
    const product = await catalog.createProduct({ categoryId: category!.id, name: "Pan de prueba", stockAlertThreshold: 0,
      pricing: { unitPriceCents: 15, promotions: [{ quantity: 2, priceCents: 25 }] } }, admin.id);
    await post(`/inventory/products/${product.id}/movements`, { operationId: randomUUID(), kind: "opening",
      expectedVersion: 0, reason: "Fixture", quantity: 120, occurredAt: "2026-12-07T10:00:00Z",
      cost: { totalCostCents: "850" } }, adminToken).expect(201);
    const categories = (await get("/finance/categories").expect(200)).body.items as
      { id: string; kind: string; name: string }[];
    const expenseCategory = categories.find(item => item.kind === "expense")!;
    const incomeCategory = categories.find(item => item.kind === "income")!;

    const open = { operationId: randomUUID(), initialCashCents: 3000 };
    await post("/cash/journeys", open, workerToken).expect(201);
    await post("/finance/movements", { operationId: randomUUID(), journeyId: open.operationId, kind: "expense",
      categoryId: expenseCategory.id, concept: "Compra de insumos", amountCents: 500, method: "cash" }).expect(201);
    await post("/finance/movements", { operationId: randomUUID(), journeyId: open.operationId, kind: "income",
      categoryId: incomeCategory.id, concept: "Ingreso adicional", amountCents: 200, method: "cash" }).expect(201);
    await post(`/cash/journeys/${open.operationId}/movements`, { operationId: randomUUID(), kind: "deposit",
      amountCents: 100, reason: "Depósito al banco" }).expect(201);
    expect((await get(`/cash/journeys/${open.operationId}/summary`).expect(200)).body).toMatchObject({
      status: "open", initialCashCents: 3000, expected: { cashCents: 2600, transferCents: 0, otherCents: 0 } });
    expect((await post(`/cash/journeys/${open.operationId}/close`, { operationId: randomUUID(),
      countedCashCents: 2600 }).expect(201)).body).toMatchObject({ expectedCashCents: 2600, differenceCents: 0,
      status: "provisional" });
    expect((await post(`/cash/journeys/${open.operationId}/close`, { operationId: randomUUID(),
      countedCashCents: 2600 })).body.error.code).toBe("CASH_JOURNEY_ALREADY_CLOSED");
    expect((await post("/finance/movements", { operationId: randomUUID(), journeyId: open.operationId, kind: "income",
      categoryId: incomeCategory.id, concept: "Tardío", amountCents: 1, method: "cash" })).body.error.code)
      .toBe("CASH_JOURNEY_NOT_OPEN");

    const second = { operationId: randomUUID(), initialCashCents: 0 };
    await post("/cash/journeys", second, adminToken).expect(201);
    const other = await catalog.createProduct({ categoryId: category!.id, name: "Torta de prueba", stockAlertThreshold: 0,
      pricing: { unitPriceCents: 50, promotions: [] } }, admin.id);
    await post(`/inventory/products/${other.id}/movements`, { operationId: randomUUID(), kind: "opening",
      expectedVersion: 0, reason: "Fixture", quantity: 10, occurredAt: "2026-12-07T10:00:00Z",
      cost: { totalCostCents: "200" } }, adminToken).expect(201);
    const sold = [{ productId: product.id, quantity: 7 }, { productId: other.id, quantity: 2 }];
    const quote = (await post("/sales/quote", { items: sold }).expect(200)).body;
    const paymentId = randomUUID();
    await post("/sales/payments", { operationId: paymentId, journeyId: second.operationId, method: "cash",
      amountCents: quote.totalCents, receivedAt: "2026-12-07T11:00:00Z" }, workerToken).expect(201);
    const saleId = randomUUID();
    await post("/sales", { operationId: saleId, journeyId: second.operationId,
      items: sold.map(item => ({ ...item,
        priceVersion: quote.items.find((line: { productId: string }) => line.productId === item.productId).priceVersion })),
      totalCents: quote.totalCents, paymentId }, workerToken).expect(201);
    const stock = async (id = product.id) => (await get(`/inventory/products/${id}`).expect(200)).body.stock;
    expect(await stock()).toBe(113);

    const requestId = randomUUID();
    await post(`/sales/${saleId}/annulment-requests`, { operationId: requestId, reason: "wrong_quantity" },
      workerToken).expect(201);
    expect((await get("/sales/annulment-requests?status=pending", adminToken).expect(200)).body.items)
      .toContainEqual(expect.objectContaining({ requestId, saleId, status: "pending" }));
    const approve = `/sales/annulment-requests/${requestId}/approve`;
    const operationId = randomUUID();
    const restock = [{ productId: product.id, quantity: 3 }, { productId: other.id, quantity: 2 }];
    await post(approve, { operationId, restock }, workerToken).expect(403);
    await post(approve, { operationId }, adminToken).expect(400);
    for (const quantity of [0, -1, 1.5, "3"]) {
      await post(approve, { operationId, restock: [{ productId: product.id, quantity }] }, adminToken).expect(400);
    }
    await post(approve, { operationId, restock: [restock[0], { ...restock[0], productId: product.id.toUpperCase() }] },
      adminToken).expect(400);
    expect((await post(approve, { operationId, restock: [{ productId: randomUUID(), quantity: 1 }] }, adminToken)
      .expect(409)).body.error.code).toBe("SALE_ITEM_NOT_FOUND");
    expect((await post(approve, { operationId, restock: [restock[1], { productId: product.id, quantity: 8 }] }, adminToken)
      .expect(409)).body.error.code).toBe("RESTOCK_EXCEEDS_SOLD_QUANTITY");
    expect(await stock()).toBe(113);
    expect(await stock(other.id)).toBe(8);
    const refunds = async () => (await client.query("SELECT id FROM public.received_payment_refunds WHERE payment_id=$1",
      [paymentId])).rows;
    expect(await refunds()).toEqual([]);
    const approved = (await post(approve, { operationId, restock }, adminToken).expect(201)).body;
    expect(approved).toMatchObject({ status: "approved", saleId, amountCents: quote.totalCents, method: "cash",
      restoredItems: 2 });
    expect((await post(approve, { operationId, restock: [...restock].reverse() }, adminToken).expect(200)).body)
      .toEqual(approved);
    expect((await post(approve, { operationId, restock: [] }, adminToken).expect(409)).body.error.code)
      .toBe("OPERATION_UUID_CONFLICT");
    expect((await post(approve, { operationId: randomUUID(), restock }, adminToken).expect(409)).body.error.code)
      .toBe("ANNULMENT_NOT_PENDING");
    expect(await stock()).toBe(116);
    expect(await stock(other.id)).toBe(10);
    expect(await refunds()).toEqual([{ id: operationId }]);

    const quote2 = (await post("/sales/quote", { items: [{ productId: product.id, quantity: 2 }] }, workerToken).expect(200)).body;
    const payment2 = randomUUID(), sale2 = randomUUID();
    await post("/sales/payments", { operationId: payment2, journeyId: second.operationId, method: "cash",
      amountCents: quote2.totalCents, receivedAt: "2026-12-07T11:30:00Z" }, workerToken).expect(201);
    await post("/sales", { operationId: sale2, journeyId: second.operationId,
      items: [{ productId: product.id, quantity: 2, priceVersion: quote2.items[0].priceVersion }],
      totalCents: quote2.totalCents, paymentId: payment2 }, workerToken).expect(201);
    expect(await stock()).toBe(114);
    await post(`/sales/${sale2}/returns`, { operationId: randomUUID(), reason: "Producto dañado",
      items: [{ productId: product.id, sellable: false }] }, workerToken).expect(403);
    const returned = (await post(`/sales/${sale2}/returns`, { operationId: randomUUID(), reason: "Producto dañado",
      items: [{ productId: product.id, sellable: false }] }, adminToken).expect(201)).body;
    expect(returned).toMatchObject({ amountCents: quote2.totalCents, method: "cash", restoredItems: 0 });
    expect(await stock()).toBe(114);
    expect((await post(`/sales/${sale2}/returns`, { operationId: randomUUID(), reason: "Repetido",
      items: [{ productId: product.id, sellable: true }] }, adminToken)).body.error.code).toBe("SALE_ITEM_ALREADY_RETURNED");

    const payment3 = randomUUID(), sale3 = randomUUID(), request3 = randomUUID();
    await post("/sales/payments", { operationId: payment3, journeyId: second.operationId, method: "transfer",
      amountCents: quote2.totalCents, receivedAt: "2026-12-07T12:00:00Z" }).expect(201);
    await post("/sales", { operationId: sale3, journeyId: second.operationId,
      items: [{ productId: product.id, quantity: 2, priceVersion: quote2.items[0].priceVersion }],
      totalCents: quote2.totalCents, paymentId: payment3 }).expect(201);
    await post(`/sales/${sale3}/annulment-requests`, { operationId: request3, reason: "wrong_record" }).expect(201);
    const emptyApproval = (await post(`/sales/annulment-requests/${request3}/approve`,
      { operationId: randomUUID(), restock: [] }, adminToken).expect(201)).body;
    expect(emptyApproval).toMatchObject({ status: "approved", amountCents: quote2.totalCents, method: "transfer",
      restoredItems: 0 });
    expect(await stock()).toBe(112);

    expect((await post(`/cash/journeys/${second.operationId}/close`, { operationId: randomUUID(),
      countedCashCents: 10 })).body.error.code).toBe("CASH_DIFFERENCE_JUSTIFICATION_REQUIRED");
    expect((await post(`/cash/journeys/${second.operationId}/close`, { operationId: randomUUID(),
      countedCashCents: 10, justification: "Sobrante no identificado" }).expect(201)).body)
      .toMatchObject({ differenceCents: 10, status: "provisional" });
    expect((await get("/cash/journeys").expect(200)).body.items.length).toBeGreaterThanOrEqual(2);
  } finally {
    try { await client.query("ROLLBACK"); } catch { /* la conexión se descarta */ }
    client.release();
  }
}, 15_000);

it("etapa 5: cortes parciales conservan fondo, retiran efectivo y cierre definitivo cierra la jornada", async () => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const query = ((sql: string, values?: unknown[]) => {
      switch (sql) {
        case "BEGIN ISOLATION LEVEL READ COMMITTED": return client.query("SAVEPOINT stage5cuts");
        case "COMMIT": return client.query("RELEASE SAVEPOINT stage5cuts");
        case "ROLLBACK": return client.query("ROLLBACK TO SAVEPOINT stage5cuts")
          .then(() => client.query("RELEASE SAVEPOINT stage5cuts"));
        default: return client.query(sql, values);
      }
    }) as Pool["query"];
    const db = { query, connect: async () => ({ query, release: () => {} }) } as unknown as Pool;
    const auth = new AuthService({ repository: new PostgresAuthRepository(db), config: {
      accessSecret: randomBytes(32).toString("hex"), issuer: "lct-it-cuts", audience: "lct-it-cuts",
      accessTtlSeconds: 900, refreshTtlDays: 30, maxFailedAttempts: 5, lockMinutes: 5 } });
    const api = request(createApp({ checkDatabase: async () => true, authService: auth,
      catalogRepository: new PostgresCatalogRepository(db), inventoryRepository: new PostgresInventoryRepository(db),
      salesRepository: new PostgresSalesRepository(db), cashRepository: new PostgresCashRepository(db),
      financeRepository: new PostgresFinanceRepository(db) }));
    const root = "/api/v1", password = randomUUID();
    const passwordHash = await argon2PasswordHasher.hash(password);
    const user = { id: randomUUID(), username: `it.${randomUUID()}`, password };
    await client.query("INSERT INTO public.users (id,username,password_hash,role_code,is_active,is_demo) VALUES ($1,$2,$3,'worker',true,false)",
      [user.id, user.username, passwordHash]);
    const token = `Bearer ${(await auth.login({ username: user.username, password: user.password,
      device: { platform: "android" } })).tokens.accessToken}`;
    const post = (path: string, body: unknown) => api.post(root + path).set("Authorization", token).send(body as object);
    const get = (path: string) => api.get(root + path).set("Authorization", token);
    const open = { operationId: randomUUID(), initialCashCents: 5000 };
    await post("/cash/journeys", open).expect(201);
    const cutPath = `/cash/journeys/${open.operationId}/cuts`;
    expect((await post(cutPath, { operationId: randomUUID(), kind: "partial", slotTime: "07:00",
      countedCashCents: 6000, remainingCashCents: 2000 }).expect(409)).body.error.code)
      .toBe("CASH_DIFFERENCE_JUSTIFICATION_REQUIRED");
    const partial = (await post(cutPath, { operationId: randomUUID(), kind: "partial", slotTime: "07:00",
      countedCashCents: 6000, remainingCashCents: 2000, justification: "Faltante de cambio" }).expect(201)).body;
    expect(partial).toMatchObject({ cutKind: "partial", expectedCashCents: 5000, differenceCents: 1000,
      withdrawnCashCents: 4000, remainingCashCents: 2000, status: "provisional" });
    expect((await post(cutPath, { operationId: randomUUID(), kind: "partial", slotTime: "07:00",
      countedCashCents: 2000, remainingCashCents: 2000 }).expect(409)).body.error.code)
      .toBe("CASH_CUT_SLOT_ALREADY_REGISTERED");
    await post(`/cash/journeys/${open.operationId}/movements`, { operationId: randomUUID(), kind: "deposit",
      amountCents: 300, reason: "Dep?sito al banco" }).expect(201);
    expect((await get(`/cash/journeys/${open.operationId}/summary`).expect(200)).body).toMatchObject({
      status: "open", baseCashCents: 2000, expected: { cashCents: 1700 }, cuts: [{ kind: "partial" }] });
    expect((await post(cutPath, { operationId: randomUUID(), kind: "partial", isManual: true,
      countedCashCents: 1700, remainingCashCents: 1700 }).expect(201)).body).toMatchObject({
      cutKind: "partial", isManual: true, expectedCashCents: 1700, differenceCents: 0,
      withdrawnCashCents: 0, remainingCashCents: 1700 });
    const final = (await post(cutPath, { operationId: randomUUID(), kind: "final", slotTime: "21:00",
      countedCashCents: 1700, remainingCashCents: 0 }).expect(201)).body;
    expect(final).toMatchObject({ cutKind: "final", expectedCashCents: 1700, differenceCents: 0,
      withdrawnCashCents: 1700, remainingCashCents: 0 });
    expect((await get(`/cash/journeys/${open.operationId}/summary`).expect(200)).body).toMatchObject({
      status: "provisional", closure: { countedCashCents: 1700, differenceCents: 0 } });
    expect((await post(`/cash/journeys/${open.operationId}/close`, { operationId: randomUUID(),
      countedCashCents: 1700 })).body.error.code).toBe("CASH_JOURNEY_ALREADY_CLOSED");
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});
