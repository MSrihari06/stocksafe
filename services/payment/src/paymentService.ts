import { randomUUID } from 'node:crypto';
import { AppError } from '@stocksafe/common';
import type { OrderClient } from './orderClient.js';
import type { RazorpayClient } from './razorpayClient.js';
import type { PaymentRecord, PaymentRepository, WebhookProcessOutcome } from './repository.js';
import { computePayloadHash, verifyRazorpaySignature } from './signature.js';
import { razorpayWebhookSchema, webhookEventIdSchema } from './validation.js';

export interface PublicPayment {
  readonly id: string;
  readonly orderId: string;
  readonly provider: 'razorpay';
  readonly providerOrderId: string | null;
  readonly providerPaymentId: string | null;
  readonly amountMinor: number;
  readonly currency: string;
  readonly status: PaymentRecord['status'];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface InitiatePaymentResult {
  readonly statusCode: 200 | 201;
  readonly payment: PublicPayment;
  readonly gateway: {
    readonly keyId: string;
    readonly orderId: string;
    readonly amountMinor: number;
    readonly currency: string;
  };
}

function toPublicPayment(payment: PaymentRecord): PublicPayment {
  return {
    id: payment.id,
    orderId: payment.orderId,
    provider: payment.provider,
    providerOrderId: payment.providerOrderId,
    providerPaymentId: payment.providerPaymentId,
    amountMinor: payment.amountMinor,
    currency: payment.currency,
    status: payment.status,
    createdAt: payment.createdAt.toISOString(),
    updatedAt: payment.updatedAt.toISOString(),
  };
}

export interface PaymentServiceOptions {
  readonly repository: PaymentRepository;
  readonly orderClient: OrderClient;
  readonly razorpayClient: RazorpayClient;
  readonly razorpayKeyId: string;
  readonly webhookSecret: string;
}

export class PaymentService {
  private readonly repository: PaymentRepository;
  private readonly orderClient: OrderClient;
  private readonly razorpayClient: RazorpayClient;
  private readonly razorpayKeyId: string;
  private readonly webhookSecret: string;

  public constructor(options: PaymentServiceOptions) {
    this.repository = options.repository;
    this.orderClient = options.orderClient;
    this.razorpayClient = options.razorpayClient;
    this.razorpayKeyId = options.razorpayKeyId;
    this.webhookSecret = options.webhookSecret;
  }

  private buildExistingResponse(payment: PaymentRecord): InitiatePaymentResult {
    if (payment.status === 'INITIATING') {
      throw new AppError(
        409,
        'PAYMENT_IN_PROGRESS',
        'Payment initialization is already in progress',
      );
    }
    if (
      payment.status === 'CAPTURED' ||
      payment.status === 'REFUND_REQUIRED' ||
      payment.status === 'REFUNDED'
    ) {
      throw new AppError(
        409,
        'INVALID_ORDER_STATE_TRANSITION',
        'Payment for this order has already been settled',
      );
    }
    if (!payment.providerOrderId) {
      throw new AppError(409, 'PAYMENT_IN_PROGRESS', 'Payment order is not ready yet');
    }
    return {
      statusCode: 200,
      payment: toPublicPayment(payment),
      gateway: {
        keyId: this.razorpayKeyId,
        orderId: payment.providerOrderId,
        amountMinor: payment.amountMinor,
        currency: payment.currency,
      },
    };
  }

  public async initiatePayment(params: {
    readonly userId: string;
    readonly orderId: string;
    readonly requestId: string;
  }): Promise<InitiatePaymentResult> {
    const order = await this.orderClient.getOrder(params.orderId, params.requestId);
    if (order.userId !== params.userId) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found');
    }

    const existing = await this.repository.findByOrderId(order.id);
    if (existing) {
      return this.buildExistingResponse(existing);
    }

    if (order.status !== 'RESERVED') {
      throw new AppError(
        409,
        'INVALID_ORDER_STATE_TRANSITION',
        `Cannot start payment for order in status ${order.status}`,
      );
    }
    if (!order.currency || !order.reservationExpiresAt) {
      throw new AppError(409, 'INVALID_ORDER_STATE_TRANSITION', 'Order reservation is incomplete');
    }
    if (new Date(order.reservationExpiresAt).getTime() <= Date.now()) {
      throw new AppError(409, 'RESERVATION_EXPIRED', 'Order reservation has expired');
    }

    const paymentId = randomUUID();
    const claim = await this.repository.claimPaymentSlot({
      id: paymentId,
      orderId: order.id,
      userId: order.userId,
      amountMinor: order.totalAmountMinor,
      currency: order.currency,
    });
    if (!claim.acquired) {
      return this.buildExistingResponse(claim.existing);
    }

    try {
      // Razorpay receipt max length is 40 chars; UUID without hyphens is 32 chars.
      const gatewayOrder = await this.razorpayClient.createOrder({
        amountMinor: order.totalAmountMinor,
        currency: order.currency,
        receipt: order.id.replaceAll('-', ''),
        notes: { orderId: order.id },
      });

      if (
        gatewayOrder.amountMinor !== order.totalAmountMinor ||
        gatewayOrder.currency !== order.currency
      ) {
        throw new AppError(
          503,
          'SERVICE_UNAVAILABLE',
          'Payment gateway returned mismatched order amount or currency',
        );
      }

      const created = await this.repository.markPaymentCreated({
        id: paymentId,
        providerOrderId: gatewayOrder.id,
      });

      return {
        statusCode: 201,
        payment: toPublicPayment(created),
        gateway: {
          keyId: this.razorpayKeyId,
          orderId: gatewayOrder.id,
          amountMinor: created.amountMinor,
          currency: created.currency,
        },
      };
    } catch (err) {
      await this.repository.deleteInitiatingSlot(paymentId);
      throw err;
    }
  }

  public async handleWebhook(params: {
    readonly rawBody: Buffer;
    readonly signature: string | undefined;
    readonly eventId: string | undefined;
    readonly requestId: string;
  }): Promise<{ readonly status: WebhookProcessOutcome }> {
    if (!verifyRazorpaySignature(params.rawBody, params.signature, this.webhookSecret)) {
      throw new AppError(400, 'INVALID_SIGNATURE', 'Invalid webhook signature');
    }

    const parsedEventId = webhookEventIdSchema.safeParse(params.eventId);
    if (!parsedEventId.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'x-razorpay-event-id header is required');
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(params.rawBody.toString('utf8'));
    } catch {
      throw new AppError(400, 'INVALID_JSON', 'Malformed webhook JSON payload');
    }

    const parsedPayload = razorpayWebhookSchema.safeParse(rawJson);
    if (!parsedPayload.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid webhook payload schema');
    }

    const paymentEntity = parsedPayload.data.payload?.payment?.entity;
    const orderEntity = parsedPayload.data.payload?.order?.entity;
    const providerOrderId = paymentEntity?.order_id ?? orderEntity?.id ?? null;
    const providerPaymentId = paymentEntity?.id ?? null;
    const amountMinor = paymentEntity?.amount ?? orderEntity?.amount ?? null;
    const currency = paymentEntity?.currency ?? orderEntity?.currency ?? null;

    const status = await this.repository.processWebhookEvent({
      eventId: parsedEventId.data,
      eventType: parsedPayload.data.event,
      payloadHash: computePayloadHash(params.rawBody),
      providerOrderId,
      providerPaymentId,
      amountMinor,
      currency,
      failureCode: paymentEntity?.error_code ?? null,
      failureReason: paymentEntity?.error_description ?? null,
      onCapture: async (orderId) => {
        const result = await this.orderClient.markOrderPaid(orderId, params.requestId);
        return { requiresRefund: result.requiresRefund };
      },
    });

    return { status };
  }

  public async getPaymentForOrder(params: {
    readonly userId: string;
    readonly orderId: string;
  }): Promise<PublicPayment> {
    const payment = await this.repository.findByOrderId(params.orderId);
    if (!payment || payment.userId !== params.userId) {
      throw new AppError(404, 'NOT_FOUND', 'Payment not found');
    }
    return toPublicPayment(payment);
  }
}
