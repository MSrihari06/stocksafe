import { randomUUID } from 'node:crypto';
import { z } from 'zod';

export const EVENT_TOPICS = {
  ORDER_COMMANDS: 'stocksafe.orders.commands.v1',
  INVENTORY_EVENTS: 'stocksafe.inventory.events.v1',
  PAYMENT_EVENTS: 'stocksafe.payment.events.v1',
  ORDER_EVENTS: 'stocksafe.orders.events.v1',
  DEAD_LETTER: 'stocksafe.dlq.v1',
} as const;

export type EventTopic = (typeof EVENT_TOPICS)[keyof typeof EVENT_TOPICS];

export interface EventEnvelope<TType extends string, TPayload> {
  readonly eventId: string;
  readonly orderId: string;
  readonly type: TType;
  readonly version: 1;
  readonly occurredAt: string;
  readonly payload: TPayload;
}

function envelopeSchema<TType extends string, TPayload extends z.ZodTypeAny>(
  type: TType,
  payloadSchema: TPayload,
) {
  return z.object({
    eventId: z.string().uuid(),
    orderId: z.string().uuid(),
    type: z.literal(type),
    version: z.literal(1),
    occurredAt: z.string().datetime({ offset: true }),
    payload: payloadSchema,
  });
}

const itemQuantitySchema = z.object({
  productId: z.string().uuid(),
  quantity: z.number().int().min(1).max(100),
});

const reservedItemSchema = z.object({
  productId: z.string().uuid(),
  productName: z.string().min(1),
  unitPriceMinor: z.number().int().min(0),
  currency: z.string().regex(/^[A-Z]{3}$/),
  quantity: z.number().int().min(1),
});

export const orderStatusSchema = z.enum(['PENDING', 'RESERVED', 'PAID', 'CONFIRMED', 'CANCELLED']);

export const reserveStockRequestedSchema = envelopeSchema(
  'ReserveStockRequested',
  z.object({
    items: z.array(itemQuantitySchema).min(1),
  }),
);

export const confirmStockRequestedSchema = envelopeSchema(
  'ConfirmStockRequested',
  z.object({
    paymentId: z.string().min(1),
  }),
);

export const releaseStockRequestedSchema = envelopeSchema(
  'ReleaseStockRequested',
  z.object({
    reason: z.enum(['CANCELLED', 'EXPIRED', 'PAYMENT_FAILED']),
  }),
);

export const refundRequestedSchema = envelopeSchema(
  'RefundRequested',
  z.object({
    providerPaymentId: z.string().min(1),
    amountMinor: z.number().int().min(0),
    currency: z.string().regex(/^[A-Z]{3}$/),
    reason: z.enum(['ORDER_CANCELLED', 'RESERVATION_EXPIRED']),
  }),
);

export const stockReservedSchema = envelopeSchema(
  'StockReserved',
  z.object({
    expiresAt: z.string().datetime({ offset: true }),
    items: z.array(reservedItemSchema).min(1),
  }),
);

export const stockReservationFailedSchema = envelopeSchema(
  'StockReservationFailed',
  z.object({
    reason: z.string().min(1),
  }),
);

export const stockConfirmedSchema = envelopeSchema(
  'StockConfirmed',
  z.object({
    confirmedCount: z.number().int().min(0),
  }),
);

export const stockReleasedSchema = envelopeSchema(
  'StockReleased',
  z.object({
    releasedCount: z.number().int().min(0),
  }),
);

export const paymentCapturedSchema = envelopeSchema(
  'PaymentCaptured',
  z.object({
    paymentId: z.string().uuid(),
    providerPaymentId: z.string().min(1),
    amountMinor: z.number().int().min(0),
    currency: z.string().regex(/^[A-Z]{3}$/),
  }),
);

export const paymentFailedSchema = envelopeSchema(
  'PaymentFailed',
  z.object({
    paymentId: z.string().uuid(),
    failureCode: z.string().nullable(),
    failureReason: z.string().nullable(),
  }),
);

export const refundCompletedSchema = envelopeSchema(
  'RefundCompleted',
  z.object({
    paymentId: z.string().uuid(),
    refundId: z.string().min(1),
    amountMinor: z.number().int().min(0),
    currency: z.string().regex(/^[A-Z]{3}$/),
  }),
);

export const orderStatusChangedSchema = envelopeSchema(
  'OrderStatusChanged',
  z.object({
    userId: z.string().uuid(),
    previousStatus: orderStatusSchema.nullable(),
    status: orderStatusSchema,
    totalAmountMinor: z.number().int().min(0),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .nullable(),
  }),
);

export const domainEventSchema = z.discriminatedUnion('type', [
  reserveStockRequestedSchema,
  confirmStockRequestedSchema,
  releaseStockRequestedSchema,
  refundRequestedSchema,
  stockReservedSchema,
  stockReservationFailedSchema,
  stockConfirmedSchema,
  stockReleasedSchema,
  paymentCapturedSchema,
  paymentFailedSchema,
  refundCompletedSchema,
  orderStatusChangedSchema,
]);

export type DomainEvent = z.infer<typeof domainEventSchema>;
export type ReserveStockRequestedEvent = z.infer<typeof reserveStockRequestedSchema>;
export type ConfirmStockRequestedEvent = z.infer<typeof confirmStockRequestedSchema>;
export type ReleaseStockRequestedEvent = z.infer<typeof releaseStockRequestedSchema>;
export type RefundRequestedEvent = z.infer<typeof refundRequestedSchema>;
export type StockReservedEvent = z.infer<typeof stockReservedSchema>;
export type StockReservationFailedEvent = z.infer<typeof stockReservationFailedSchema>;
export type StockConfirmedEvent = z.infer<typeof stockConfirmedSchema>;
export type StockReleasedEvent = z.infer<typeof stockReleasedSchema>;
export type PaymentCapturedEvent = z.infer<typeof paymentCapturedSchema>;
export type PaymentFailedEvent = z.infer<typeof paymentFailedSchema>;
export type RefundCompletedEvent = z.infer<typeof refundCompletedSchema>;
export type OrderStatusChangedEvent = z.infer<typeof orderStatusChangedSchema>;

export function createEventEnvelope<TType extends string, TPayload>(params: {
  readonly eventId?: string;
  readonly orderId: string;
  readonly type: TType;
  readonly occurredAt?: string;
  readonly payload: TPayload;
}): EventEnvelope<TType, TPayload> {
  return {
    eventId: params.eventId ?? randomUUID(),
    orderId: params.orderId,
    type: params.type,
    version: 1,
    occurredAt: params.occurredAt ?? new Date().toISOString(),
    payload: params.payload,
  };
}

export function parseDomainEvent(input: unknown): DomainEvent {
  return domainEventSchema.parse(input);
}
