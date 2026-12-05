import { randomUUID } from "node:crypto";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { AuthServiceContract } from "../src/modules/auth/auth.types.js";
import type { CatalogRepository, Product } from "../src/modules/catalog/catalog.types.js";
import { cheapestCombination } from "../src/modules/catalog/pricing.js";

const id = randomUUID(), categoryId = randomUUID(), actor = randomUUID(), session = randomUUID();
const createdAt = "2026-12-04T12:00:00.000Z";
const config = { unitPriceCents: 15, promotions: [
  { quantity: 2, priceCents: 25 }, { quantity: 4, priceCents: 50 }, { quantity: 8, priceCents: 100 }
] };
const item: Product = { id, categoryId, code: "FIXTURE", name: "Fixture", isActive: true,
  stockAlertThreshold: 0, createdAt, updatedAt: createdAt, pricing: { ...config, version: 1, createdAt } };

function setup(role: "worker" | "admin" = "worker", permissions = ["products.read", "products.manage"]) {
  const auth = {
    // Even a token with an admin claim must use the current server-side role.
    verifyAccessToken: vi.fn(() => ({ sub: actor, sid: session, typ: "access", role: "admin", username: "catalog" } as const)),
    getCurrentUser: vi.fn(async () => ({ id: actor, username: "catalog", fullName: null, role, permissions, isActive: true }))
  } satisfies Pick<AuthServiceContract, "verifyAccessToken" | "getCurrentUser">;
  const repo = {
    getProduct: vi.fn(async () => item), listProducts: vi.fn(async () => [item]),
    getCategory: vi.fn(), listCategories: vi.fn(), createCategory: vi.fn(), updateCategory: vi.fn(),
    createProduct: vi.fn(async () => item), updateProduct: vi.fn(),
    publishPricing: vi.fn(async () => ({ ...item.pricing, version: 2 })), history: vi.fn(async () => [])
  } satisfies CatalogRepository;
  const api = request(createApp({ checkDatabase: async () => true, authService: auth as unknown as AuthServiceContract,
    catalogRepository: repo }));
  return { api, repo };
}

const base = "/api/v1/catalog";
const auth = ["Authorization", "Bearer session"] as const;

describe("combinación de precios", () => {
  it("alcanza 90 centavos con 4 + 2 + 1", () => {
    expect(cheapestCombination(config, 7)).toEqual({ totalCents: 90, breakdown: [
      { kind: "promotion", packQuantity: 4, packPriceCents: 50, count: 1 },
      { kind: "promotion", packQuantity: 2, packPriceCents: 25, count: 1 },
      { kind: "unit", packQuantity: 1, packPriceCents: 15, count: 1 }
    ] });
  });
  it("repite paquetes, evita una selección voraz e ignora paquetes más caros", () => {
    const result = cheapestCombination({ unitPriceCents: 10, promotions: [
      { quantity: 2, priceCents: 22 }, { quantity: 3, priceCents: 15 }, { quantity: 4, priceCents: 18 }
    ] }, 6);
    expect(result).toEqual({ totalCents: 30,
      breakdown: [{ kind: "promotion", packQuantity: 3, packPriceCents: 15, count: 2 }] });
  });
  it("conserva exactitud en el máximo", () => {
    expect(cheapestCombination({ unitPriceCents: 2_147_483_647, promotions: [] }, 10_000).totalCents)
      .toBe(21_474_836_470_000);
  });
});

describe("HTTP de catálogo", () => {
  it("exige autenticación y permiso vigente para consultar", async () => {
    const { api, repo } = setup("worker", []);
    await api.get(`${base}/products`).expect(401);
    await api.get(`${base}/products`).set(...auth).expect(403);
    expect(repo.listProducts).not.toHaveBeenCalled();
  });

  it("permite lectura y preview sin mutaciones o costos", async () => {
    const { api, repo } = setup();
    const list = await api.get(`${base}/products`).set(...auth).expect("Cache-Control", "no-store").expect(200);
    expect(list.body).toEqual({ items: [item], nextCursor: null });
    expect(repo.listProducts).toHaveBeenCalledWith({ limit: 50, includeInactive: false });
    const preview = await api.post(`${base}/products/${id}/price-preview`).set(...auth).send({ quantity: 7 }).expect(200);
    expect(preview.body).toMatchObject({ totalCents: 90, quantity: 7, priceVersion: 1 });
    expect(repo.getProduct).toHaveBeenCalledWith(id, false);
    expect(repo.publishPricing).not.toHaveBeenCalled();
  });

  it("acepta omitir el código solo como modo automático en creación y conserva el código manual", async () => {
    const { api, repo } = setup("admin");
    const body = { name: "Fixture", categoryId, stockAlertThreshold: 0, pricing: config };
    await api.post(`${base}/products`).set(...auth).send(body).expect(201);
    expect(repo.createProduct).toHaveBeenLastCalledWith(body, actor);
    await api.post(`${base}/products`).set(...auth).send({ ...body, code: "  Mi-Código  " }).expect(201);
    expect(repo.createProduct).toHaveBeenLastCalledWith({ ...body, code: "Mi-Código" }, actor);
    for (const code of [null, "", "   ", "a".repeat(65), 123]) {
      await api.post(`${base}/products`).set(...auth).send({ ...body, code }).expect(400);
      await api.patch(`${base}/products/${id}`).set(...auth).send({ code }).expect(400);
    }
    expect(repo.createProduct).toHaveBeenCalledTimes(2);
    expect(repo.updateProduct).not.toHaveBeenCalled();
  });

  it("valida búsqueda y transmite el texto literal junto con categoría, visibilidad y cursor", async () => {
    const { api, repo } = setup("admin");
    await api.get(`${base}/products`).set(...auth)
      .query({ search: "  %_\\'  ", categoryId, after: id, includeInactive: "true", limit: "1" }).expect(200);
    expect(repo.listProducts).toHaveBeenCalledWith({ search: "%_\\'", categoryId, after: id, includeInactive: true, limit: 1 });
    for (const query of ["search=", "search=%20", "search=a&search=b", "search=%00", `search=${"a".repeat(121)}`]) {
      await api.get(`${base}/products?${query}`).set(...auth).expect(400);
    }
    expect(repo.listProducts).toHaveBeenCalledTimes(1);
  });

  it("deniega todas las operaciones administrativas aun con override de permiso", async () => {
    const { api, repo } = setup();
    for (const req of [api.post(`${base}/categories`), api.patch(`${base}/categories/${categoryId}`),
      api.post(`${base}/products`), api.patch(`${base}/products/${id}`), api.get(`${base}/products/${id}/price-versions`),
      api.post(`${base}/products/${id}/price-versions`), api.get(`${base}/products?includeInactive=true&search=Fixture`)]) {
      await req.set(...auth).expect(403);
    }
    for (const method of Object.values(repo)) expect(method).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, 10_001, "7"])("rechaza cantidad %s antes del repositorio", async quantity => {
    const { api, repo } = setup();
    await api.post(`${base}/products/${id}/price-preview`).set(...auth).send({ quantity }).expect(400);
    expect(repo.getProduct).not.toHaveBeenCalled();
  });

  it("valida versiones, duplicados, centavos y campos desconocidos", async () => {
    const { api, repo } = setup("admin");
    for (const body of [{ ...config }, { expectedVersion: 1, ...config, unitPriceCents: 1.5 },
      { expectedVersion: 1, ...config, promotions: [config.promotions[0], config.promotions[0]] },
      { expectedVersion: 1, ...config, promotions: [{ quantity: 1, priceCents: 1 }] },
      { expectedVersion: 1, ...config, costCents: 10 }]) {
      await api.post(`${base}/products/${id}/price-versions`).set(...auth).send(body).expect(400);
    }
    expect(repo.publishPricing).not.toHaveBeenCalled();
    await api.patch(`${base}/products/${id}`).set(...auth).send({ pricing: config }).expect(400);
    await api.get(`${base}/products?limit=1000`).set(...auth).expect(400);
    await api.post(`${base}/products/${id}/price-versions`).set(...auth).send({ expectedVersion: 1, ...config }).expect(201);
    expect(repo.publishPricing).toHaveBeenCalledWith(id, { expectedVersion: 1, ...config }, actor);
  });
});
