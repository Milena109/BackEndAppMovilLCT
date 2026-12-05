import { z } from "zod";

export const MAX_QUANTITY = 10_000;
const MAX_INT = 2_147_483_647;
const quantity = z.number().int().min(1).max(MAX_QUANTITY);
const cents = z.number().int().min(1).max(MAX_INT);
const name = z.string().trim().min(1).max(120).regex(/^[^\u0000-\u001f\u007f]+$/u);
const code = name.max(64);
const stockAlertThreshold = z.number().int().min(0).max(MAX_INT);
export const idSchema = z.uuid();
const promo = z.strictObject({ quantity: quantity.min(2), priceCents: cents });
export const pricingSchema = z.strictObject({
  unitPriceCents: cents,
  promotions: z.array(promo).max(32).refine(
    items => new Set(items.map(item => item.quantity)).size === items.length,
    "Las cantidades de las promociones no se pueden repetir"
  )
});
export const publishSchema = pricingSchema.extend({ expectedVersion: z.number().int().min(1).max(MAX_INT) });
export const createCategorySchema = z.strictObject({ name });
const nonempty = (value: object) => Object.values(value).some(field => field !== undefined);
export const updateCategorySchema = createCategorySchema.partial().extend({
  isActive: z.literal(false).optional()
}).refine(nonempty, "Indique al menos un cambio");
const productFields = z.strictObject({ name, code, categoryId: idSchema, stockAlertThreshold });
export const createProductSchema = productFields.extend({ code: code.optional(), pricing: pricingSchema });
export const updateProductSchema = productFields.partial().extend({
  isActive: z.literal(false).optional()
}).refine(nonempty, "Indique al menos un cambio");
export const previewSchema = z.strictObject({ quantity });

const boundedQueryInt = (max: number) => z.string().regex(/^[1-9]\d{0,9}$/)
  .transform(Number).pipe(z.number().int().min(1).max(max));
const visibility = { includeInactive: z.enum(["true", "false"]).optional().transform(v => v === "true") };
export const visibilitySchema = z.strictObject(visibility);
export const listSchema = visibilitySchema.extend({
  after: idSchema.optional(), limit: boundedQueryInt(100).optional().default(50)
});
export const listProductsSchema = listSchema.extend({ categoryId: idSchema.optional(), search: name.optional() });
export const historySchema = z.strictObject({
  beforeVersion: boundedQueryInt(MAX_INT).optional(), limit: boundedQueryInt(100).optional().default(50)
});

export type Pricing = z.infer<typeof pricingSchema>;
export type PublishPricing = z.infer<typeof publishSchema>;
export type CreateProduct = z.infer<typeof createProductSchema>;
export type UpdateProduct = z.infer<typeof updateProductSchema>;
export type UpdateCategory = z.infer<typeof updateCategorySchema>;
export type ListOptions = z.infer<typeof listSchema>;
export type ProductListOptions = z.infer<typeof listProductsSchema>;
export type HistoryOptions = z.infer<typeof historySchema>;
