import {
  AppError,
  authenticate,
  createErrorHandler,
  notFoundHandler,
  requestIdMiddleware,
  validateBody,
  type JwtConfig,
  type Logger,
} from '@stocksafe/common';
import express, { type Express } from 'express';
import type { PaymentService } from './paymentService.js';
import { createPaymentSchema, uuidSchema } from './validation.js';

export interface CreateAppOptions {
  readonly paymentService: PaymentService;
  readonly jwtConfig: JwtConfig;
  readonly logger: Logger;
}

export function createApp(options: CreateAppOptions): Express {
  const app = express();
  app.disable('x-powered-by');

  app.use(requestIdMiddleware);

  // Webhook MUST receive untouched raw bytes BEFORE express.json() parses anything.
  app.post(
    '/webhooks/gateway',
    express.raw({ type: 'application/json', limit: '256kb' }),
    async (req, res, next) => {
      try {
        if (!Buffer.isBuffer(req.body)) {
          next(new AppError(400, 'INVALID_JSON', 'Expected raw JSON body buffer'));
          return;
        }
        const result = await options.paymentService.handleWebhook({
          rawBody: req.body,
          signature: req.header('x-razorpay-signature'),
          eventId: req.header('x-razorpay-event-id'),
          requestId: req.requestId,
        });
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  app.use(express.json({ limit: '16kb' }));

  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok', service: 'payment' });
  });

  app.post(
    '/payments',
    authenticate(options.jwtConfig),
    validateBody(createPaymentSchema),
    async (req, res, next) => {
      try {
        const userId = req.auth?.userId;
        if (!userId) {
          next(new AppError(401, 'AUTHENTICATION_REQUIRED', 'Authentication is required'));
          return;
        }
        const result = await options.paymentService.initiatePayment({
          userId,
          orderId: (req.body as { orderId: string }).orderId,
          requestId: req.requestId,
        });
        res.status(result.statusCode).json({
          payment: result.payment,
          gateway: result.gateway,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  app.get('/payments/orders/:orderId', authenticate(options.jwtConfig), async (req, res, next) => {
    try {
      const userId = req.auth?.userId;
      if (!userId) {
        next(new AppError(401, 'AUTHENTICATION_REQUIRED', 'Authentication is required'));
        return;
      }
      const orderId = uuidSchema.safeParse(req.params.orderId);
      if (!orderId.success) {
        next(new AppError(400, 'VALIDATION_ERROR', 'Order id must be a valid UUID'));
        return;
      }
      const payment = await options.paymentService.getPaymentForOrder({
        userId,
        orderId: orderId.data,
      });
      res.status(200).json({ payment });
    } catch (err) {
      next(err);
    }
  });

  app.use(notFoundHandler);
  app.use(createErrorHandler(options.logger));

  return app;
}
