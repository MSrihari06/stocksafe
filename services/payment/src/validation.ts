import { z } from 'zod';

export const uuidSchema = z.string().uuid();

// `.strict()` rejects client-supplied amount, currency, or status fields.
export const createPaymentSchema = z
  .object({
    orderId: uuidSchema,
  })
  .strict();

export const webhookEventIdSchema = z.string().trim().min(1).max(128);

// Explicit allowlist schema: strips any card/VPA/email/contact PII from Razorpay payloads.
const razorpayPaymentEntitySchema = z.object({
  id: z.string().min(1).max(128),
  order_id: z.string().min(1).max(128),
  amount: z.number().int().min(0),
  currency: z.string().regex(/^[A-Z]{3}$/),
  status: z.string().min(1).max(64).optional(),
  error_code: z.string().max(128).nullable().optional(),
  error_description: z.string().max(500).nullable().optional(),
});

const razorpayOrderEntitySchema = z.object({
  id: z.string().min(1).max(128),
  amount: z.number().int().min(0),
  currency: z.string().regex(/^[A-Z]{3}$/),
  status: z.string().min(1).max(64).optional(),
});

export const razorpayWebhookSchema = z.object({
  event: z.string().min(1).max(128),
  payload: z
    .object({
      payment: z.object({ entity: razorpayPaymentEntitySchema }).optional(),
      order: z.object({ entity: razorpayOrderEntitySchema }).optional(),
    })
    .optional(),
});

export type CreatePaymentInput = z.infer<typeof createPaymentSchema>;
export type RazorpayWebhookPayload = z.infer<typeof razorpayWebhookSchema>;
