import { createHash } from 'node:crypto';
import { z } from 'zod';

export const uuidSchema = z.string().uuid();

export const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const adminOrdersQuerySchema = paginationQuerySchema.extend({
  search: z.string().trim().max(120).optional(),
  status: z.enum(['PENDING', 'RESERVED', 'PAID', 'CONFIRMED', 'CANCELLED']).optional(),
});

export const idempotencyKeySchema = z
  .string()
  .trim()
  .min(1, 'Idempotency-Key header is required')
  .max(128, 'Idempotency-Key must be at most 128 characters')
  .regex(/^[A-Za-z0-9._:-]+$/, 'Idempotency-Key may contain only letters, digits, ., _, :, and -');

// `.strict()` ensures client-supplied price/total/status/userId fields are rejected.
export const createOrderSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            productId: uuidSchema,
            quantity: z.number().int().min(1).max(100),
          })
          .strict(),
      )
      .min(1, 'Order must contain at least one item')
      .max(50, 'Order may contain at most 50 distinct items')
      .refine(
        (items) => new Set(items.map((item) => item.productId)).size === items.length,
        'Duplicate productId entries are not allowed',
      ),
  })
  .strict();

export type CreateOrderInput = z.infer<typeof createOrderSchema>;

export function computeOrderRequestHash(input: CreateOrderInput): string {
  const canonical = {
    items: [...input.items]
      .map((item) => ({ productId: item.productId, quantity: item.quantity }))
      .sort((a, b) => a.productId.localeCompare(b.productId)),
  };
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}
