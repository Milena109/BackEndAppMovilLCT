import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import request from "supertest";
import { afterAll, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { AuthService } from "../src/modules/auth/auth.service.js";
import { argon2PasswordHasher } from "../src/modules/auth/password.js";
import { PostgresAuthRepository } from "../src/modules/auth/postgres-auth.repository.js";
import { PostgresSalesRepository } from "../src/modules/sales/postgres-sales.repository.js";
import { PostgresInventoryRepository } from "../src/modules/inventory/postgres-inventory.repository.js";
import { PostgresCatalogRepository } from "../src/modules/catalog/postgres-catalog.repository.js";
import { appPool } from "./fixtures.js";

const pool = appPool();
afterAll(() => pool.end());

it("conciliación Stage 4: conserva cobros ante rechazos, permite resolver o devolver y protege ACK, stock e historial", async () => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const query = ((sql: string, values?: unknown[]) => {
      switch (sql) {
        case "BEGIN ISOLATION LEVEL READ COMMITTED": return client.query("SAVEPOINT sale_write");
        case "COMMIT": return client.query("RELEASE SAVEPOINT sale_write");
        case "ROLLBACK": return client.query("ROLLBACK TO SAVEPOINT sale_write").then(() => client.query("RELEASE SAVEPOINT sale_write"));
        default: return client.query(sql, values);
      }
    }) as Pool["query"];
    const db = { query, connect: async () => ({ query, release: () => {} }) } as unknown as Pool;
    const auth = new AuthService({ repository: new PostgresAuthRepository(db), config: {
      accessSecret: randomBytes(32).toString("hex"), issuer: "lct-it-sales", audience: "lct-it-sales",
      accessTtlSeconds: 900, refreshTtlDays: 30, maxFailedAttempts: 5, lockMinutes: 5
    } });
    const api = request(createApp({ checkDatabase: async () => true, authService: auth,
      salesRepository: new PostgresSalesRepository(db), inventoryRepository: new PostgresInventoryRepository(db),
      catalogRepository: new PostgresCatalogRepository(db) }));
    const root = "/api/v1";
    const password = randomUUID(), passwordHash = await argon2PasswordHasher.hash(password);
    async function account(role: "admin" | "worker") {
      const id = randomUUID(), username = `it.${id}`;
      await client.query(`INSERT INTO public.users (id,username,password_hash,role_code,is_active,is_demo)
        VALUES ($1,$2,$3,$4,true,false)`, [id, username, passwordHash, role]);
      return { id, username, password };
    }
    async function login(credentials: Awaited<ReturnType<typeof account>>, deviceId?: string) {
      const result = await auth.login({ username: credentials.username, password: credentials.password,
        device: { platform: "android", ...(deviceId ? { deviceId } : {}) } });
      return { header: `Bearer ${result.tokens.accessToken}`, deviceId: result.deviceId! };
    }
    const admin = await account("admin"), worker = await account("worker"), other = await account("worker");
    const adminToken = (await login(admin)).header, origin = await login(worker), otherToken = (await login(other)).header;
    const post = (path: string, body: unknown, token = origin.header) => api.post(root + path).set("Authorization", token).send(body as object);
    const get = (path: string, token = origin.header) => api.get(root + path).set("Authorization", token);
    const { rows: [category] } = await client.query<{ id: string }>(`INSERT INTO public.catalog_categories
      (name,created_by,updated_by) VALUES ($1,$2,$2) RETURNING id`, [`Fixture ${randomUUID()}`, admin.id]);
    const pricing = { unitPriceCents: 15, promotions: [{ quantity: 2, priceCents: 25 }, { quantity: 4, priceCents: 50 },
      { quantity: 8, priceCents: 100 }] };
    const catalog = new PostgresCatalogRepository(db);
    const addProduct = () => catalog.createProduct({ categoryId: category!.id, name: "Pan de prueba", stockAlertThreshold: 0, pricing }, admin.id);
    const [a, b] = [(await addProduct()).id, (await addProduct()).id].sort() as [string, string];
    const entry = { operationId: randomUUID(), kind: "opening", expectedVersion: 0, reason: "Fixture", quantity: 120,
      occurredAt: "2026-12-06T10:00:00Z", cost: { totalCostCents: "850" } };
    const movement = (id: string) => `/inventory/products/${id}/movements`;
    const ack = (id: string) => `/commercial/acks/${id}`;
    await post(movement(a), entry, adminToken).expect(201);

    await api.post(root + "/sales/quote").send({}).expect(401);
    await get("/cash/journeys/current").expect(200, { journey: null });
    const open = { operationId: randomUUID(), initialCashCents: 3000 };
    const opened = (await post("/cash/journeys", open).expect(201)).body;
    const journeyId = open.operationId;
    expect(opened).toMatchObject({ status: "confirmed", kind: "cash.open", operationId: journeyId, journeyId });
    await post("/cash/journeys", open).expect(200, opened);
    expect((await post("/cash/journeys", { ...open, operationId: randomUUID() }, otherToken).expect(409)).body.error.code)
      .toBe("CASH_JOURNEY_ALREADY_OPEN");
    expect((await get("/cash/journeys/current", otherToken).expect(200)).body.journey).toEqual({ journeyId, status: "open",
      businessDate: opened.businessDate, openedAt: opened.recordedAt });
    expect((await post("/cash/journeys", { ...open, operationId: entry.operationId }, adminToken).expect(409)).body.error.code)
      .toBe("OPERATION_UUID_CONFLICT");

    const items = [{ productId: a, quantity: 7 }];
    await post("/sales/quote", { items: [...items, ...items] }).expect(400);
    await post("/sales/quote", { items: [{ productId: a, quantity: 0 }] }).expect(400);
    const quoted = (await post("/sales/quote", { items }).expect(200)).body;
    expect(quoted).toMatchObject({ totalCents: 90, items: [{ subtotalCents: 90, priceVersion: 1,
      breakdown: [{ packQuantity: 4, count: 1 }, { packQuantity: 2, count: 1 }, { packQuantity: 1, count: 1 }] }] });
    const legacySale = { operationId: randomUUID(), journeyId, items: [{ ...items[0], priceVersion: 1 }], totalCents: 90 };
    const sale = { ...legacySale, paymentId: randomUUID() };
    const payments = "/sales/payments", paymentPath = `${payments}/${sale.paymentId}`, refundPath = `${paymentPath}/refunds`;
    const payment = { operationId: sale.paymentId, journeyId, method: "cash", amountCents: 105, receivedAt: entry.occurredAt };
    const refund = { operationId: randomUUID(), amountCents: 15, reason: " Devolución acordada " };
    const inline = { method: "cash", amountCents: 90 };
    const fail = async (body: object, code: string, token?: string) =>
      expect((await post("/sales", body, token).expect(409)).body.error.code).toBe(code);
    await fail(legacySale, "PAYMENT_REQUIRED");
    await fail({ ...legacySale, payment: inline }, "PAYMENT_REQUIRED");
    await post("/sales", { ...sale, payment: inline }).expect(400);
    await post(payments, { ...payment, journeyId: randomUUID() }).expect(409);
    await post(payments, { ...payment, actorId: other.id }).expect(400);
    const received = (await post(payments, payment).expect(201)).body;
    expect(received).toMatchObject({ kind: "payment.receive", status: "confirmed", paymentId: sale.paymentId,
      amountCents: 105, method: "cash", receivedAt: "2026-12-06T10:00:00.000Z" });
    await post(payments, { ...payment, receivedAt: received.receivedAt }).expect(200, received);
    await get(ack(payment.operationId)).expect(200, received);
    await get(ack(payment.operationId), adminToken).expect(404);
    await post(payments, { ...payment, amountCents: 104 }).expect(409);
    await post(payments, payment, otherToken).expect(409);
    await get(paymentPath, otherToken).expect(404);
    expect((await get(payments, otherToken).expect(200)).body.items).toEqual([]);
    await post("/sales", sale, otherToken).expect(404);
    await fail({ ...sale, journeyId: randomUUID() }, "CASH_JOURNEY_NOT_OPEN");
    await fail({ ...sale, totalCents: 89 }, "SALE_TOTAL_MISMATCH");
    await fail(sale, "PAYMENT_AMOUNT_MISMATCH");
    await fail({ ...sale, totalCents: 105,
      items: [...sale.items, { productId: b, quantity: 1, priceVersion: 1 }] }, "INSUFFICIENT_STOCK");
    await get(ack(sale.operationId)).expect(404);
    await get(`/sales/${sale.operationId}`).expect(404);
    const stock = async () => (await get(`/inventory/products/${a}`).expect(200)).body.stock;
    expect(await stock()).toBe(120);
    expect((await get(paymentPath).expect(200)).body).toMatchObject({ status: "pending", balanceCents: 105,
      refundedCents: 0, saleId: null, actorId: worker.id, deviceId: origin.deviceId, sessionId: expect.any(String), refunds: [] });
    await post(refundPath, refund).expect(403);
    await client.query(`INSERT INTO public.user_permissions (user_id,permission_code,granted) VALUES
      ($1,'sales.payments.refund',true)`, [worker.id]);
    await post(refundPath, refund).expect(403);
    await post(refundPath, { ...refund, reason: " " }, adminToken).expect(400);
    await post(refundPath, { ...refund, method: "transfer" }, adminToken).expect(400);
    expect((await post(refundPath, { ...refund, amountCents: 106 }, adminToken).expect(409)).body.error.code).toBe("REFUND_EXCEEDS_BALANCE");
    const refunded = (await post(refundPath, refund, adminToken).expect(201)).body;
    expect(refunded).toMatchObject({ kind: "payment.refund", refundId: refund.operationId, paymentId: sale.paymentId,
      method: "cash", amountCents: 15 });
    expect((await get(paymentPath).expect(200)).body).toMatchObject({ status: "partially_refunded", balanceCents: 90,
      refundedCents: 15, refunds: [{ refundId: refund.operationId, actorId: admin.id, method: "cash", reason: "Devolución acordada" }] });
    // Independent connection checks exclusion while the outer test transaction is open.
    const lock = await pool.query<{ acquired: boolean }>("SELECT pg_try_advisory_xact_lock(40104, hashtext($1::text)) AS acquired", [sale.paymentId]);
    expect(lock.rows[0]?.acquired).toBe(false);

    const confirmed = (await post("/sales", sale).expect(201)).body;
    expect(confirmed).toMatchObject({ status: "confirmed", kind: "sale.create", saleId: sale.operationId, totalCents: 90,
      paymentId: sale.paymentId });
    await fail({ ...sale, operationId: randomUUID() }, "PAYMENT_ALREADY_RESOLVED");
    expect((await post(refundPath, { ...refund, operationId: randomUUID() }, adminToken).expect(409)).body.error.code).toBe("PAYMENT_ALREADY_RESOLVED");
    await post(refundPath, { ...refund, reason: refund.reason.trim() }, adminToken).expect(200, refunded);
    await post(refundPath, { ...refund, amountCents: 1 }, adminToken).expect(409);
    await get(ack(refund.operationId), adminToken).expect(200, refunded);
    await get(ack(refund.operationId)).expect(404);
    await post(payments, payment).expect(200, received);
    expect((await get(paymentPath, adminToken).expect(200)).body).toMatchObject({ status: "resolved", amountCents: 105,
      balanceCents: 90, saleId: sale.operationId, refunds: [expect.objectContaining({ amountCents: 15 })] });
    await catalog.publishPricing(a, { expectedVersion: 1, unitPriceCents: 30, promotions: [] }, admin.id);
    const retry = await login(worker, origin.deviceId);
    await post("/sales", sale, retry.header).expect(200, confirmed);
    await get(ack(sale.operationId), retry.header).expect(200, confirmed);
    const differentDevice = (await login(worker)).header;
    await fail(sale, "OPERATION_UUID_CONFLICT", differentDevice);
    await fail(sale, "OPERATION_UUID_CONFLICT", otherToken);
    await fail({ ...sale, paymentId: randomUUID() }, "OPERATION_UUID_CONFLICT");
    await get(ack(sale.operationId), differentDevice).expect(404);
    await get(ack(sale.operationId), adminToken).expect(404);
    await get(`/sales/${sale.operationId}`, otherToken).expect(404);
    expect(await stock()).toBe(113);

    const read = `/sales/${sale.operationId}`;
    const detail = (await get(read).expect(200)).body;
    expect(detail).toMatchObject({ totalCents: 90, payment: { id: confirmed.paymentId, method: "cash", amountCents: 90 },
      items: [{ priceVersion: 1, breakdown: quoted.items[0].breakdown }] });
    expect(detail.items[0]).not.toHaveProperty("historicalCost");
    expect((await get(read, adminToken).expect(200)).body.items[0].historicalCost).toEqual({ status: "known",
      exactUnitCost10000: { numerator: "2125", denominator: "3" }, exactTotalCost10000: { numerator: "14875", denominator: "3" } });
    expect((await get(movement(a)).expect(200)).body.items[0]).toMatchObject({ kind: "sale", quantity: 7, stockAfter: 113 });
    await api.delete(root + read).set("Authorization", adminToken).expect(404);

    const pending = { operationId: randomUUID(), kind: "purchase", quantity: 3, reason: entry.reason, occurredAt: entry.occurredAt };
    await post(movement(b), pending).expect(201);
    const byTransfer = { ...payment, operationId: randomUUID(), method: "transfer", amountCents: 15 };
    await post(payments, byTransfer, otherToken).expect(201);
    const compatible = { operationId: randomUUID(), journeyId, paymentId: byTransfer.operationId, totalCents: 15,
      items: [{ productId: b, quantity: 1, priceVersion: 1 }] };
    await fail({ ...sale, operationId: randomUUID(), paymentId: byTransfer.operationId }, "PRICE_VERSION_CONFLICT", adminToken);
    await fail({ ...compatible, items: [{ ...compatible.items[0], quantity: 2 }], totalCents: 25 }, "PAYMENT_AMOUNT_MISMATCH", otherToken);
    await post("/sales", compatible, otherToken).expect(201);
    await post(`${movement(b)}/${pending.operationId}/cost-completion`, { operationId: randomUUID(), reason: "Factura",
      cost: { totalCostCents: "6" } }, adminToken).expect(201);
    expect((await get(`/sales/${compatible.operationId}`, adminToken).expect(200)).body).toMatchObject({ payment: { method: "transfer" }, items: [
      { historicalCost: { status: "provisional", exactUnitCost10000: null, exactTotalCost10000: null } }
    ] });
    const full = { ...byTransfer, operationId: randomUUID(), amountCents: 25 };
    await post(payments, full).expect(201);
    const fullRefundPath = `${payments}/${full.operationId}/refunds`;
    await post(fullRefundPath, { ...refund, operationId: randomUUID(), amountCents: 10 }, adminToken).expect(201);
    const remainder = { ...refund, operationId: randomUUID(), amountCents: 15 };
    const remainderAck = (await post(fullRefundPath, remainder, adminToken).expect(201)).body;
    await post(fullRefundPath, remainder, adminToken).expect(200, remainderAck);
    await fail({ ...compatible, operationId: randomUUID(), paymentId: full.operationId }, "PAYMENT_FULLY_REFUNDED");
    expect((await post(fullRefundPath, { ...refund, operationId: randomUUID() }, adminToken).expect(409)).body.error.code).toBe("PAYMENT_FULLY_REFUNDED");
    expect((await get(`${payments}/${full.operationId}`).expect(200)).body).toMatchObject({ status: "refunded", balanceCents: 0,
      saleId: null, refunds: [{ amountCents: 10, method: "transfer" }, { amountCents: 15, method: "transfer" }] });
    const { rows: [totals] } = await client.query(`SELECT
      (SELECT count(*)::int FROM public.sale_payments WHERE journey_id=$1) AS legacy,
      (SELECT count(*)::int FROM public.received_payments WHERE journey_id=$1) AS received,
      (SELECT count(*)::int FROM public.sales WHERE journey_id=$1) AS sales`, [journeyId]);
    expect(totals).toEqual({ legacy: 0, received: 3, sales: 2 });
    const first = (await get(`${payments}?limit=1`).expect(200)).body;
    expect(first.nextCursor).toBe(full.operationId);
    const next = (await get(`${payments}?before=${first.nextCursor}&limit=1`).expect(200)).body;
    expect(next.items).toMatchObject([{ paymentId: sale.paymentId }]);
    expect((await get(payments, adminToken).expect(200)).body.items).toHaveLength(3);

    // Historical v1 receipt fixture: it replays without reopening legacy writes.
    const legacyId = randomUUID();
    const oldAck = { status: "confirmed", operationId: legacyId, kind: "sale.create", saleId: legacyId,
      recordedAt: confirmed.recordedAt, journeyId, totalCents: 90, paymentId: randomUUID() };
    const oldHash = createHash("sha256").update(JSON.stringify(["commercial-v1", "sale.create", legacyId, worker.id,
      origin.deviceId, [journeyId, [[a, 7, 1]], 90, ["cash", 90]]])).digest("hex");
    await client.query(`INSERT INTO public.commercial_receipts (operation_id,actor_id,device_id,payload_hash,ack)
      VALUES ($1,$2,$3,$4,$5)`, [legacyId, worker.id, origin.deviceId, oldHash, oldAck]);
    await post("/sales", { ...legacySale, operationId: legacyId, payment: inline }).expect(200, oldAck);
    await catalog.updateProduct(b, { isActive: false }, admin.id);
    await post("/sales/quote", { items: [{ productId: b, quantity: 1 }] }).expect(404);
    await get(`/sales/${compatible.operationId}`, otherToken).expect(200);
    await client.query(`INSERT INTO public.user_permissions (user_id,permission_code,granted) VALUES
      ($1,'sales.read.own',false),($1,'sales.create',false),($1,'cash.open',false)`, [worker.id]);
    await get("/sales").expect(403);
    await post("/sales/quote", { items }).expect(403);
    await post("/sales", sale).expect(403);
    await post(payments, payment).expect(403);
    await get(paymentPath).expect(403);
    await post("/cash/journeys", open).expect(403);
    await get(ack(sale.operationId)).expect(200, confirmed);
  } finally {
    try { await client.query("ROLLBACK"); }
    finally { client.release(true); }
  }
}, 25_000);
