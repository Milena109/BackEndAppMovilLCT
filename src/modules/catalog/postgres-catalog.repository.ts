import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { ApiError } from "../../shared/http/errors.js";
import type {
  CreateProduct, HistoryOptions, ListOptions, Pricing, ProductListOptions, PublishPricing, UpdateCategory, UpdateProduct
} from "./catalog.schemas.js";
import type { CatalogRepository, Category, HistoricalPrice, PriceVersion, Product } from "./catalog.types.js";

type CategoryRow = { id: string; name: string; is_active: boolean; created_at: Date; updated_at: Date };
type ProductRow = CategoryRow & { category_id: string; code: string; stock_alert_threshold: number };
type PriceRow = { version: number; unit_price_cents: number; promotions: Pricing["promotions"]; created_at: Date };
type ProductWithPriceRow = ProductRow & Omit<PriceRow, "created_at"> & { price_created_at: Date };
const categoryCols = "id, name, is_active, created_at, updated_at";
const productCols = `${categoryCols}, category_id, code, stock_alert_threshold`;
const priceCols = "version, unit_price_cents, promotions, created_at";
const maxAutoCodeAttempts = 5;
const categoryNotFound = () => ApiError.notFound("CATEGORY_NOT_FOUND", "Categoría no encontrada");
const productNotFound = () => ApiError.notFound("PRODUCT_NOT_FOUND", "Producto no encontrado");
const conflict = (code: string, message: string) => new ApiError(409, code, message);

const category = (row: CategoryRow): Category => ({
  id: row.id, name: row.name, isActive: row.is_active,
  createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString()
});
const pricing = (row: PriceRow): PriceVersion => ({
  version: row.version, unitPriceCents: row.unit_price_cents,
  promotions: row.promotions, createdAt: row.created_at.toISOString()
});
const product = (row: ProductRow, price: PriceRow): Product => ({
  ...category(row), categoryId: row.category_id, code: row.code,
  stockAlertThreshold: row.stock_alert_threshold, pricing: pricing(price)
});

// Read metadata and the latest complete pricing snapshot in a single SQL statement.
const productsWithPrice = `SELECT p.id, p.category_id, p.code, p.name, p.stock_alert_threshold,
  p.is_active, p.created_at, p.updated_at, v.version, v.unit_price_cents, v.promotions,
  v.created_at AS price_created_at
  FROM public.catalog_products p JOIN public.catalog_categories c ON c.id=p.category_id
  CROSS JOIN LATERAL (SELECT ${priceCols} FROM public.catalog_price_versions WHERE product_id=p.id
    ORDER BY version DESC LIMIT 1) v`;

export class PostgresCatalogRepository implements CatalogRepository {
  constructor(private readonly pool: Pool) {}

  async listCategories({ includeInactive, after, limit }: ListOptions) {
    const { rows } = await this.pool.query<CategoryRow>(`SELECT ${categoryCols} FROM public.catalog_categories
      WHERE ($1 OR is_active) AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT $3`,
    [includeInactive, after, limit + 1]);
    return rows.map(category);
  }

  async getCategory(id: string, includeInactive: boolean) {
    const { rows } = await this.pool.query<CategoryRow>(`SELECT ${categoryCols} FROM public.catalog_categories
      WHERE id=$1 AND ($2 OR is_active)`, [id, includeInactive]);
    return rows[0] && category(rows[0]);
  }

  async createCategory(name: string, actor: string) {
    try {
      const { rows } = await this.pool.query<CategoryRow>(`INSERT INTO public.catalog_categories (name, created_by, updated_by)
        VALUES ($1,$2,$2) RETURNING ${categoryCols}`, [name, actor]);
      return category(rows[0]!);
    } catch (error) { throw this.mapWriteError(error); }
  }

  updateCategory(id: string, input: UpdateCategory, actor: string) {
    return this.transaction(async client => {
      const locked = await client.query("SELECT id FROM public.catalog_categories WHERE id=$1 FOR UPDATE", [id]);
      if (!locked.rowCount) throw categoryNotFound();
      if (input.isActive === false) {
        // Product activation/assignment takes a conflicting category lock before it writes.
        const active = await client.query("SELECT 1 FROM public.catalog_products WHERE category_id=$1 AND is_active LIMIT 1", [id]);
        if (active.rowCount) throw conflict("CATEGORY_IN_USE", "La categoría tiene productos activos");
      }
      const { rows } = await client.query<CategoryRow>(`UPDATE public.catalog_categories
        SET name=COALESCE($2,name), is_active=COALESCE($3,is_active), updated_by=$4, updated_at=clock_timestamp()
        WHERE id=$1 RETURNING ${categoryCols}`, [id, input.name, input.isActive, actor]);
      return category(rows[0]!);
    });
  }

  async listProducts({ includeInactive, after, limit, categoryId, search }: ProductListOptions) {
    // Fold case with the database locale for search only; strpos treats all input literally.
    const { rows } = await this.pool.query<ProductWithPriceRow>(`${productsWithPrice}
      WHERE ($1 OR (p.is_active AND c.is_active)) AND ($2::uuid IS NULL OR p.id>$2)
        AND ($3::uuid IS NULL OR p.category_id=$3)
        AND ($4::text IS NULL OR strpos(lower(p.name), lower($4)) > 0
          OR strpos(lower(p.code COLLATE "default"), lower($4)) > 0)
      ORDER BY p.id LIMIT $5`,
    [includeInactive, after, categoryId, search, limit + 1]);
    return rows.map(row => product(row, { ...row, created_at: row.price_created_at }));
  }

  async getProduct(id: string, includeInactive: boolean) {
    const { rows } = await this.pool.query<ProductWithPriceRow>(`${productsWithPrice}
      WHERE p.id=$1 AND ($2 OR (p.is_active AND c.is_active))`, [id, includeInactive]);
    const row = rows[0];
    return row && product(row, { ...row, created_at: row.price_created_at });
  }

  createProduct(input: CreateProduct, actor: string) {
    return this.transaction(async client => {
      await this.lockActiveCategory(client, input.categoryId);
      const auto = input.code === undefined;
      // Only generated codes may be retried. Let PostgreSQL arbitrate collisions without aborting the transaction.
      const onConflict = auto ? "ON CONFLICT ON CONSTRAINT catalog_product_code_unique DO NOTHING" : "";
      for (let attempt = 0; attempt < (auto ? maxAutoCodeAttempts : 1); attempt++) {
        const { rows: [row] } = await client.query<ProductRow>(`INSERT INTO public.catalog_products
          (category_id, code, name, stock_alert_threshold, created_by, updated_by)
          VALUES ($1,$2,$3,$4,$5,$5) ${onConflict} RETURNING ${productCols}`,
        [input.categoryId, input.code ?? `P-${randomUUID()}`, input.name, input.stockAlertThreshold, actor]);
        if (row) return product(row, await this.insertPrice(client, row.id, 1, input.pricing, actor));
      }
      throw new ApiError(503, "PRODUCT_CODE_UNAVAILABLE", "No se pudo generar un código de producto; reintente");
    });
  }

  updateProduct(id: string, input: UpdateProduct, actor: string) {
    return this.transaction(async client => {
      if (input.categoryId) await this.lockActiveCategory(client, input.categoryId);
      await this.lockProduct(client, id);
      const { rows } = await client.query<ProductRow>(`UPDATE public.catalog_products
        SET category_id=COALESCE($2,category_id), code=COALESCE($3,code), name=COALESCE($4,name),
        stock_alert_threshold=COALESCE($5,stock_alert_threshold), is_active=COALESCE($6,is_active),
        updated_by=$7, updated_at=clock_timestamp() WHERE id=$1 RETURNING ${productCols}`,
      [id, input.categoryId, input.code, input.name, input.stockAlertThreshold, input.isActive, actor]);
      return product(rows[0]!, await this.latestPrice(client, id));
    });
  }

  publishPricing(id: string, input: PublishPricing, actor: string) {
    return this.transaction(async client => {
      const locked = await this.lockProduct(client, id);
      if (!locked.is_active) throw conflict("PRODUCT_INACTIVE", "El producto está desactivado");
      // New statement after the lock: under READ COMMITTED see any publisher we waited for.
      const current = await this.latestPrice(client, id);
      if (input.expectedVersion !== current.version) {
        throw conflict("PRICE_VERSION_CONFLICT", "El precio cambió; recargue el producto antes de publicar");
      }
      if (current.version === 2_147_483_647) throw conflict("PRICE_VERSION_LIMIT", "Límite de versiones alcanzado");
      return pricing(await this.insertPrice(client, id, current.version + 1, input, actor));
    });
  }

  async history(id: string, { beforeVersion, limit }: HistoryOptions): Promise<HistoricalPrice[] | undefined> {
    const { rows } = await this.pool.query<PriceRow & { created_by: string }>(`SELECT ${priceCols}, created_by
      FROM public.catalog_price_versions WHERE product_id=$1 AND ($2::integer IS NULL OR version<$2)
      ORDER BY version DESC LIMIT $3`, [id, beforeVersion, limit + 1]);
    if (!rows.length && !(await this.getProduct(id, true))) return undefined;
    return rows.map(row => ({ ...pricing(row), createdBy: row.created_by }));
  }

  private async lockActiveCategory(client: PoolClient, id: string) {
    const { rows } = await client.query<{ is_active: boolean }>(
      "SELECT is_active FROM public.catalog_categories WHERE id=$1 FOR SHARE", [id]);
    if (!rows[0]) throw categoryNotFound();
    if (!rows[0].is_active) throw conflict("CATEGORY_INACTIVE", "La categoría está desactivada");
  }

  private async lockProduct(client: PoolClient, id: string) {
    const { rows } = await client.query<Pick<ProductRow, "is_active">>(
      "SELECT is_active FROM public.catalog_products WHERE id=$1 FOR UPDATE", [id]);
    if (!rows[0]) throw productNotFound();
    return rows[0];
  }

  private async latestPrice(client: PoolClient, id: string) {
    const { rows } = await client.query<PriceRow>(`SELECT ${priceCols} FROM public.catalog_price_versions
      WHERE product_id=$1 ORDER BY version DESC LIMIT 1`, [id]);
    if (!rows[0]) throw new Error("Producto sin versión de precio");
    return rows[0];
  }

  private async insertPrice(client: PoolClient, id: string, version: number, input: Pricing, actor: string) {
    const { rows } = await client.query<PriceRow>(`INSERT INTO public.catalog_price_versions
      (product_id, version, unit_price_cents, promotions, created_by) VALUES ($1,$2,$3,$4::jsonb,$5)
      RETURNING ${priceCols}`, [id, version, input.unitPriceCents, JSON.stringify(input.promotions), actor]);
    return rows[0]!;
  }

  private async transaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { discard = true; }
      throw this.mapWriteError(error);
    } finally { client.release(discard); }
  }

  private mapWriteError(error: unknown) {
    const pgError = error as { code?: string; constraint?: string } | null;
    if (pgError?.code === "23505") {
      if (pgError.constraint === "catalog_product_code_unique") return conflict("PRODUCT_CODE_EXISTS", "Código de producto en uso");
      if (pgError.constraint === "catalog_category_name_unique") return conflict("CATEGORY_NAME_EXISTS", "Nombre de categoría en uso");
    }
    if (pgError?.code === "40P01" || pgError?.code === "40001") {
      return conflict("CATALOG_WRITE_CONFLICT", "Cambio simultáneo; recargue el catálogo antes de reintentar");
    }
    return error;
  }
}
