import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Pool } from "pg";
import request from "supertest";
import { createApp } from "../src/app.js";
import { AuthService } from "../src/modules/auth/auth.service.js";
import { argon2PasswordHasher } from "../src/modules/auth/password.js";
import { PostgresAuthRepository } from "../src/modules/auth/postgres-auth.repository.js";
import { PostgresCatalogRepository } from "../src/modules/catalog/postgres-catalog.repository.js";
import { PostgresInventoryRepository } from "../src/modules/inventory/postgres-inventory.repository.js";
import { PostgresSalesRepository } from "../src/modules/sales/postgres-sales.repository.js";

export async function lastStockRace(observer: Pool, first: Pool, second: Pool) {
  const config = { accessSecret: randomBytes(32).toString("hex"), issuer: "lct-qa-stock", audience: "lct-qa-stock",
    accessTtlSeconds: 900, refreshTtlDays: 30, maxFailedAttempts: 5, lockMinutes: 5 };
  const marker = `QA FICTICIO ${randomUUID()}`;
  async function actor(db: Pool, role: "admin" | "worker") {
    const id = randomUUID(), username = `qa.ficticio.${id}`, password = randomUUID();
    await db.query(`INSERT INTO public.users (id,username,password_hash,role_code,is_active,is_demo)
      VALUES ($1,$2,$3,$4,true,true)`, [id, username, await argon2PasswordHasher.hash(password), role]);
    const auth = new AuthService({ repository: new PostgresAuthRepository(db), config });
    const api = request(createApp({ checkDatabase: async () => true, authService: auth,
      salesRepository: new PostgresSalesRepository(db), inventoryRepository: new PostgresInventoryRepository(db) }));
    const session = await auth.login({ username, password, device: { platform: "android" } });
    const token = `Bearer ${session.tokens.accessToken}`;
    return { id, post: (path: string, body: object) => api.post(`/api/v1${path}`).set("Authorization", token).send(body),
      get: (path: string) => api.get(`/api/v1${path}`).set("Authorization", token) };
  }
  const admin = await actor(observer, "admin"), a = await actor(first, "worker"), b = await actor(second, "worker");
  const { rows: [category] } = await observer.query<{ id: string }>(`INSERT INTO public.catalog_categories
    (name,created_by,updated_by) VALUES ($1,$2,$2) RETURNING id`, [marker, admin.id]);
  const amountCents = 15;
  const { id: productId } = await new PostgresCatalogRepository(observer).createProduct({ categoryId: category!.id,
    name: marker, stockAlertThreshold: 0, pricing: { unitPriceCents: amountCents, promotions: [] } }, admin.id);
  const productPath = `/inventory/products/${productId}`;
  await admin.post(`${productPath}/movements`, { operationId: randomUUID(), kind: "opening", expectedVersion: 0,
    reason: marker, quantity: 1, occurredAt: new Date().toISOString(), cost: { totalCostCents: "5" } }).expect(201);
  const journeyId = randomUUID();
  await admin.post("/cash/journeys", { operationId: journeyId, initialCashCents: 1 }).expect(201);

  const attempts = await Promise.all([a, b].map(async worker => {
    const paymentId = randomUUID();
    const { body } = await worker.post("/sales/payments", { operationId: paymentId, journeyId,
      method: "other", amountCents, receivedAt: new Date().toISOString() }).expect(201);
    assert.equal(body.kind, "payment.receive");
    assert.equal(body.paymentId, paymentId);
    return { worker, paymentId, saleId: randomUUID() };
  }));
  assert.notEqual(attempts[0]!.paymentId, attempts[1]!.paymentId);
  const pid = async (db: Pick<Pool, "query">) => (await db.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
  const writers = await Promise.all([pid(first), pid(second)]);
  const blocker = await observer.connect();
  const responses = await (async () => {
    try {
      assert.equal(new Set([...writers, await pid(blocker)]).size, 3);
      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM public.catalog_products WHERE id=$1 FOR NO KEY UPDATE", [productId]);
      const requests = Promise.allSettled(attempts.map(({ worker, paymentId, saleId }) => worker.post("/sales", {
        operationId: saleId, journeyId, paymentId, totalCents: amountCents, items: [{ productId, quantity: 1, priceVersion: 1 }]
      }).timeout({ deadline: 25_000 })));
      try {
        // Prove both real transactions reached the product lock before either can finish.
        const until = Date.now() + 8_000;
        for (;;) {
          const { rows } = await blocker.query<{ waiting: boolean }>(`SELECT cardinality(pg_blocking_pids(pid)) > 0 AS waiting
            FROM unnest($1::int[]) AS writer(pid)`, [writers]);
          if (rows.length === 2 && rows.every(row => row.waiting)) break;
          assert(Date.now() < until, "Las dos ventas no llegaron simultáneamente al bloqueo de stock.");
          await delay(25);
        }
      } finally {
        try { await blocker.query("ROLLBACK"); } // Only the observer's lock; sales use their own real COMMIT/ROLLBACK.
        finally { await requests; }
      }
      return (await requests).map(result => {
        if (result.status === "rejected") throw result.reason;
        return result.value;
      });
    } finally { blocker.release(true); }
  })();

  assert.deepEqual(responses.map(res => res.status).sort(), [201, 409]);
  const winner = attempts[responses.findIndex(res => res.status === 201)]!;
  const loser = attempts[responses.findIndex(res => res.status === 409)]!;
  const ack = responses.find(res => res.status === 201)!.body;
  assert.equal(ack.status, "confirmed");
  assert.equal(ack.kind, "sale.create");
  assert.equal(ack.saleId, winner.saleId);
  assert.equal(ack.paymentId, winner.paymentId);
  assert.equal(responses.find(res => res.status === 409)!.body.error.code, "INSUFFICIENT_STOCK");
  await winner.worker.get(`/commercial/acks/${winner.saleId}`).expect(200, ack);
  const missing = await loser.worker.get(`/commercial/acks/${loser.saleId}`).expect(404);
  assert.equal(missing.body.error.code, "ACK_NOT_FOUND");
  for (const [attempt, status, saleId] of [[winner, "resolved", winner.saleId], [loser, "pending", null]] as const) {
    const { body } = await attempt.worker.get(`/sales/payments/${attempt.paymentId}`).expect(200);
    assert.deepEqual([body.paymentId, body.status, body.saleId, body.balanceCents, body.refunds],
      [attempt.paymentId, status, saleId, amountCents, []]);
  }

  // A new physical connection observes committed rows independently of both writers.
  const sales = await observer.query("SELECT id, received_payment_id FROM public.sales WHERE journey_id=$1", [journeyId]);
  assert.deepEqual(sales.rows, [{ id: winner.saleId, received_payment_id: winner.paymentId }]);
  const ledger = await observer.query(`SELECT kind, quantity, stock_before, stock_after FROM public.inventory_movements
    WHERE product_id=$1 ORDER BY version`, [productId]);
  assert.deepEqual(ledger.rows, [{ kind: "opening", quantity: 1, stock_before: 0, stock_after: 1 },
    { kind: "sale", quantity: 1, stock_before: 1, stock_after: 0 }]);
  const payments = await observer.query("SELECT id FROM public.received_payments WHERE journey_id=$1 ORDER BY id", [journeyId]);
  assert.deepEqual(payments.rows.map(row => row.id), [winner.paymentId, loser.paymentId].sort());
  const receipts = await observer.query("SELECT operation_id FROM public.commercial_receipts WHERE operation_id=ANY($1::uuid[])",
    [[winner.saleId, loser.saleId]]);
  assert.deepEqual(receipts.rows, [{ operation_id: winner.saleId }]);
  assert.equal((await admin.get(productPath).expect(200)).body.stock, 0);
}
