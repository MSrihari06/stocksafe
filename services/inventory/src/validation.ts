import { z } from 'zod';

export const uuidSchema = z.string().uuid();

export const currencySchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{3}$/, 'Currency must be a 3-letter ISO 4217 code');

export const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const adminProductsQuerySchema = paginationQuerySchema.extend({
  search: z.string().trim().max(120).optional(),
});

export const createProductSchema = z
  .object({
    sku: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(200),
    description: z.string().trim().max(2000).default(''),
    priceMinor: z.number().int().min(0).max(2_000_000_000),
    currency: currencySchema,
    initialStock: z.number().int().min(0).max(1_000_000_000),
  })
  .strict();

export const updateProductSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().max(2000).optional(),
    priceMinor: z.number().int().min(0).max(2_000_000_000).optional(),
    active: z.boolean().optional(),
    stockDelta: z.number().int().min(-1_000_000_000).max(1_000_000_000).optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided for update',
  });

export const reserveItemsSchema = z
  .object({
    orderId: uuidSchema,
    items: z
      .array(
        z
          .object({
            productId: uuidSchema,
            quantity: z.number().int().min(1).max(100),
          })
          .strict(),
      )
      .min(1)
      .max(50)
      .refine(
        (items) => new Set(items.map((item) => item.productId)).size === items.length,
        'Duplicate productId entries are not allowed',
      ),
  })
  .strict();

export type CreateProductInput = z.infer<typeof createProductSchema>;
export type UpdateProductInput = z.infer<typeof updateProductSchema>;
export type ReserveItemsInput = z.infer<typeof reserveItemsSchema>;
