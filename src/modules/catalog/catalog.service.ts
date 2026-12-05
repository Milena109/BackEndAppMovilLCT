import { ApiError } from "../../shared/http/errors.js";
import type { HistoryOptions, ListOptions, ProductListOptions } from "./catalog.schemas.js";
import type { CatalogRepository } from "./catalog.types.js";
import { cheapestCombination } from "./pricing.js";

function page<T, C>(rows: T[], limit: number, cursor: (row: T) => C) {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? cursor(items[limit - 1]!) : null };
}

export class CatalogService {
  constructor(private readonly repository: CatalogRepository) {}

  async categories(options: ListOptions) {
    return page(await this.repository.listCategories(options), options.limit, row => row.id);
  }

  async category(id: string, includeInactive: boolean) {
    const item = await this.repository.getCategory(id, includeInactive);
    if (!item) throw ApiError.notFound("CATEGORY_NOT_FOUND", "Categoría no encontrada");
    return item;
  }

  async products(options: ProductListOptions) {
    return page(await this.repository.listProducts(options), options.limit, row => row.id);
  }

  async product(id: string, includeInactive: boolean) {
    const item = await this.repository.getProduct(id, includeInactive);
    if (!item) throw ApiError.notFound("PRODUCT_NOT_FOUND", "Producto no encontrado");
    return item;
  }

  async history(id: string, options: HistoryOptions) {
    const rows = await this.repository.history(id, options);
    if (!rows) throw ApiError.notFound("PRODUCT_NOT_FOUND", "Producto no encontrado");
    return page(rows, options.limit, row => row.version);
  }

  async preview(id: string, quantity: number) {
    const { id: productId, pricing } = await this.product(id, false);
    return { productId, priceVersion: pricing.version, quantity, unitPriceCents: pricing.unitPriceCents,
      ...cheapestCombination(pricing, quantity) };
  }
}
