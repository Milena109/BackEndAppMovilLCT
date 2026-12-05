import { randomBytes, randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { AuthService } from "../src/modules/auth/auth.service.js";
import { PostgresAuthRepository } from "../src/modules/auth/postgres-auth.repository.js";
import { PostgresCatalogRepository } from "../src/modules/catalog/postgres-catalog.repository.js";
import { verifyConnection } from "./config.js";
import { appPool, Fixtures } from "./fixtures.js";

const pool = appPool(), users = new Fixtures(pool);
const repository = new PostgresCatalogRepository(pool);
const authService = new AuthService({ repository: new PostgresAuthRepository(pool), config: {
  accessSecret: randomBytes(32).toString("hex"), issuer: "lct-test-catalog", audience: "lct-test-catalog",
  accessTtlSeconds: 900, refreshTtlDays: 30, maxFailedAttempts: 10, lockMinutes: 15
} });
const api = request(createApp({ checkDatabase: async () => true, authService, catalogRepository: repository }));
const base = "/api/v1/catalog";
const config = { unitPriceCents: 15, promotions: [
  { quantity: 2, priceCents: 25 }, { quantity: 4, priceCents: 50 }, { quantity: 8, priceCents: 100 }
] };

vi.mock(import("node:crypto"), async importOriginal => {
  const crypto = await importOriginal();
  return { ...crypto, randomUUID: vi.fn(crypto.randomUUID) };
});

afterAll(() => pool.end());

it("la migración aporta exactamente las siete categorías iniciales (sin productos sembrados por esta prueba)", async () => {
  const { rows } = await pool.query<{ name: string; is_active: boolean }>(
    "SELECT name, is_active FROM public.catalog_categories WHERE created_by IS NULL");
  expect(rows.map(row => row.name).sort()).toEqual([
    "Panadería", "Pastelería", "Dulces y repostería", "Postres", "Polaca", "Bebidas", "Productos de temporada"
  ].sort());
  expect(rows.every(row => row.is_active)).toBe(true);
});

it("protege CRUD, conserva versiones y resuelve publicaciones y desactivaciones concurrentes", async () => {
  const admin = await users.user("admin");
  // UUIDs are obtained via user fixtures; cleanup scopes children by those exact creators.
  try {
    const worker = await users.worker();
    const token = async (credentials: typeof admin) => `Bearer ${(await authService.login(credentials)).tokens.accessToken}`;
    const a = await token(admin), w = await token(worker);
    const category = (await api.post(`${base}/categories`).set("Authorization", a)
      .send({ name: `Fixture ${randomUUID()}` }).expect(201)).body;
    const create = { categoryId: category.id, code: randomUUID(), name: "Fixture", stockAlertThreshold: 0, pricing: config };
    // Force a DB check failure after inserting the product; no orphan may persist.
    await expect(repository.createProduct({ ...create, pricing: { ...config, promotions: [
      { quantity: 2, priceCents: 25 }, { quantity: 2, priceCents: 25 }
    ] } }, admin.id)).rejects.toMatchObject({ code: "23514" });
    const makeProduct = (body = create) => api.post(`${base}/products`).set("Authorization", a).send(body);
    const item = (await makeProduct().expect(201)).body;
    const path = `${base}/products/${item.id}`;
    expect(item.pricing).toMatchObject({ ...config, version: 1 });
    await makeProduct().expect(409);
    await api.patch(`${base}/categories/${category.id}`).set("Authorization", a).send({ isActive: false }).expect(409);
    await api.patch(path).set("Authorization", w).send({ name: "No" }).expect(403);
    await api.get(`${path}/price-versions`).set("Authorization", w).expect(403);
    const preview = await api.post(`${path}/price-preview`).set("Authorization", w).send({ quantity: 7 }).expect(200);
    expect(preview.body).toMatchObject({ totalCents: 90, priceVersion: 1 });
    const publish = (unitPriceCents: number) => api.post(`${path}/price-versions`).set("Authorization", a)
      .send({ expectedVersion: 1, unitPriceCents, promotions: [] });
    const results = await Promise.all([publish(20), publish(30)]);
    expect(results.map(result => result.status).sort()).toEqual([201, 409]);
    expect(results.find(result => result.status === 409)?.body.error.code).toBe("PRICE_VERSION_CONFLICT");
    const published = results.find(result => result.status === 201)!.body;
    const read = await api.get(path).set("Authorization", w).expect(200);
    expect(read.body.pricing).toEqual(published);
    const history = await api.get(`${path}/price-versions?limit=1`).set("Authorization", a).expect(200);
    expect(history.body).toEqual({ items: [{ ...published, createdBy: admin.id }], nextCursor: 2 });
    const original = await api.get(`${path}/price-versions?beforeVersion=2`).set("Authorization", a).expect(200);
    expect(original.body).toEqual({ items: [{ ...item.pricing, createdBy: admin.id }], nextCursor: null });
    await expect(pool.query("UPDATE public.catalog_price_versions SET unit_price_cents=1 WHERE product_id=$1", [item.id]))
      .rejects.toMatchObject({ code: "42501" });

    await api.patch(path).set("Authorization", a).send({ isActive: false }).expect(200);
    await api.get(path).set("Authorization", w).expect(404);
    await api.post(`${path}/price-preview`).set("Authorization", w).send({ quantity: 1 }).expect(404);
    await api.get(`${path}?includeInactive=true`).set("Authorization", a).expect(200);
    await makeProduct().expect(409); // inactive products still reserve their code

    const [assignment, deactivation] = await Promise.all([
      makeProduct({ ...create, code: randomUUID() }),
      api.patch(`${base}/categories/${category.id}`).set("Authorization", a).send({ isActive: false })
    ]);
    expect(assignment.status === 201 ? deactivation.status === 409 : assignment.status === 409 && deactivation.status === 200)
      .toBe(true);
  } finally { await cleanCatalog(admin.id); }
});

it("crea códigos automáticos concurrentes y reintenta una colisión real sin alterar el código manual", async () => {
  const admin = await users.user("admin");
  try {
    const a = `Bearer ${(await authService.login(admin)).tokens.accessToken}`;
    const category = await repository.createCategory(`Fixture ${randomUUID()}`, admin.id);
    const body = { categoryId: category.id, name: "Fixture", stockAlertThreshold: 0, pricing: config };
    const create = (data: typeof body & { code?: string } = body) =>
      api.post(`${base}/products`).set("Authorization", a).send(data);

    const occupied = randomUUID();
    const manual = (await create({ ...body, code: `P-${occupied}` }).expect(201)).body;
    const generator = vi.mocked(randomUUID);
    generator.mockClear().mockReturnValueOnce(occupied);
    const retried = await repository.createProduct(body, admin.id);
    expect(generator).toHaveBeenCalledTimes(2);
    expect(generator).toHaveNthReturnedWith(1, occupied);
    expect(retried.code).toBe(`P-${generator.mock.results[1]!.value}`);
    expect(await repository.getProduct(manual.id, false)).toEqual(manual);

    const responses = await Promise.all(Array.from({ length: 6 }, () => create().expect(201)));
    const codes = [manual.code, retried.code, ...responses.map(response => response.body.code)];
    expect(new Set(codes).size).toBe(codes.length);
    for (const response of responses) {
      expect(response.body.code).toMatch(/^P-[0-9a-f-]{36}$/);
      expect(response.body.pricing).toMatchObject({ ...config, version: 1 });
    }

    const path = `${base}/products/${retried.id}`;
    const conflict = await api.patch(path).set("Authorization", a).send({ code: manual.code }).expect(409);
    expect(conflict.body.error.code).toBe("PRODUCT_CODE_EXISTS");
    const edited = await api.patch(path).set("Authorization", a).send({ code: `  p-${occupied}  ` }).expect(200);
    expect(edited.body).toMatchObject({ id: retried.id, code: `p-${occupied}`, pricing: retried.pricing });
    const unchangedCode = await api.patch(path).set("Authorization", a).send({ name: "Renamed" }).expect(200);
    expect(unchangedCode.body.code).toBe(edited.body.code);
  } finally { await cleanCatalog(admin.id); }
});

it("busca literalmente por nombre o código antes de paginar y respeta categoría y visibilidad", async () => {
  const admin = await users.user("admin");
  try {
    const worker = await users.worker();
    const token = async (credentials: typeof admin) => `Bearer ${(await authService.login(credentials)).tokens.accessToken}`;
    const a = await token(admin), w = await token(worker);
    const category = await repository.createCategory(`Fixture ${randomUUID()}`, admin.id);
    const other = await repository.createCategory(`Fixture ${randomUUID()}`, admin.id);
    const marker = randomUUID();
    const literal = "TaR%_\\'";
    const create = (name: string, code: string, categoryId = category.id) => repository.createProduct({
      categoryId, name, code, stockAlertThreshold: 0, pricing: config
    }, admin.id);
    const byName = await create(`${marker}-${literal}-name`, `name-${marker}`);
    const byCode = await create("Code-only match", `${marker}-${literal}-code`);
    await create(`${marker}-tarXX'name`, `nonliteral-${marker}`);
    await create(`${marker}-${literal}-other`, `other-${marker}`, other.id);
    const hidden = await create(`${marker}-${literal}-hidden`, `hidden-${marker}`);
    await repository.updateProduct(hidden.id, { isActive: false }, admin.id);
    const query = { categoryId: category.id, search: `  ${marker}-${literal.toLowerCase()}  ` };
    const list = (auth: string, params: Record<string, string>) =>
      api.get(`${base}/products`).set("Authorization", auth).query({ ...query, ...params });

    const expected = [byName.id, byCode.id].sort();
    const first = (await list(w, { limit: "1" }).expect(200)).body;
    expect(first.items.map((item: { id: string }) => item.id)).toEqual(expected.slice(0, 1));
    expect(first.nextCursor).toBe(expected[0]);
    const second = (await list(w, { limit: "1", after: first.nextCursor }).expect(200)).body;
    expect(second.items.map((item: { id: string }) => item.id)).toEqual(expected.slice(1));
    expect(second.nextCursor).toBeNull();

    await list(w, { includeInactive: "true" }).expect(403);
    const all = (await list(a, { includeInactive: "true" }).expect(200)).body;
    expect(all.items.map((item: { id: string }) => item.id)).toEqual([...expected, hidden.id].sort());
    expect((await list(w, { search: `no-match-${marker}` }).expect(200)).body)
      .toEqual({ items: [], nextCursor: null });
  } finally { await cleanCatalog(admin.id); }
});

async function cleanCatalog(adminId: string) {
  const client = await pool.connect();
  try {
    await verifyConnection(client, "app");
    await client.query("BEGIN");
    await client.query(`DELETE FROM public.catalog_price_versions v USING public.catalog_products p
      WHERE v.product_id=p.id AND v.created_by=$1 AND p.created_by=$1`, [adminId]);
    await client.query("DELETE FROM public.catalog_products WHERE created_by=$1", [adminId]);
    await client.query("DELETE FROM public.catalog_categories WHERE created_by=$1", [adminId]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
  await users.clean();
}
