import type {
  CreateProduct, HistoryOptions, ListOptions, Pricing, ProductListOptions, PublishPricing, UpdateCategory, UpdateProduct
} from "./catalog.schemas.js";

export type Category = {
  id: string; name: string; isActive: boolean; createdAt: string; updatedAt: string;
};
export type PriceVersion = Pricing & { version: number; createdAt: string };
export type HistoricalPrice = PriceVersion & { createdBy: string };
export type Product = {
  id: string; code: string; name: string; categoryId: string; isActive: boolean;
  stockAlertThreshold: number; createdAt: string; updatedAt: string; pricing: PriceVersion;
};

export interface CatalogRepository {
  listCategories(options: ListOptions): Promise<Category[]>;
  getCategory(id: string, includeInactive: boolean): Promise<Category | undefined>;
  createCategory(name: string, actor: string): Promise<Category>;
  updateCategory(id: string, input: UpdateCategory, actor: string): Promise<Category>;
  listProducts(options: ProductListOptions): Promise<Product[]>;
  getProduct(id: string, includeInactive: boolean): Promise<Product | undefined>;
  createProduct(input: CreateProduct, actor: string): Promise<Product>;
  updateProduct(id: string, input: UpdateProduct, actor: string): Promise<Product>;
  publishPricing(id: string, input: PublishPricing, actor: string): Promise<PriceVersion>;
  history(id: string, options: HistoryOptions): Promise<HistoricalPrice[] | undefined>;
}
