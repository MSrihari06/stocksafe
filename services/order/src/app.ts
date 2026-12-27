import {
  AppError,
  authenticate,
  createErrorHandler,
  notFoundHandler,
  requestIdMiddleware,
  requireInternalToken,
  requireRole,
  validateBody,
  type JwtConfig,
  type Logger,
} from '@stocksafe/common';
import express, { type Express } from 'express';
import type { OrderService } from './orderService.js';
import {
  adminOrdersQuerySchema,
  createOrderSchema,
  idempotencyKeySchema,
  paginationQuerySchema,
  uuidSchema,
} from './validation.js';
import type { WebhookBridge } from './webhookBridge.js';

export interface CreateAppOptions {
  readonly orderService: OrderService;
  readonly jwtConfig: JwtConfig;
  readonly internalToken?: string;
  readonly webhookBridge?: WebhookBridge;
  readonly logger: Logger;
}

export function createApp(options: CreateAppOptions): Express {
  const app = express();
  app.disable('x-powered-by');

  app.use(requestIdMiddleware);
  app.use(express.json({ limit: '64kb' }));

  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok', service: 'order' });
  });

  app.post(
    '/orders',
    authenticate(options.jwtConfig),
    validateBody(createOrderSchema),
    async (req, res, next) => {
      try {
        const userId = req.auth?.userId;
        if (!userId) {
          next(new AppError(401, 'AUTHENTICATION_REQUIRED', 'Authentication is required'));
          return;
        }

        const rawKey = req.header('idempotency-key');
        const parsedKey = idempotencyKeySchema.safeParse(rawKey);
        if (!parsedKey.success) {
          next(
            new AppError(
              400,
              'IDEMPOTENCY_KEY_REQUIRED',
              parsedKey.error.issues[0]?.message ?? 'Valid Idempotency-Key header is required',
            ),
          );
          return;
        }

        const result = await options.orderService.createOrder({
          userId,
          idempotencyKey: parsedKey.data,
          requestId: req.requestId,
          input: req.body,
        });

        if (result.replayed) {
          res.setHeader('Idempotency-Replayed', 'true');
        }
        res.status(result.statusCode).json(result.body);
      } catch (err) {
        next(err);
      }
    },
  );

  app.get('/orders', authenticate(options.jwtConfig), async (req, res, next) => {
    try {
      const userId = req.auth?.userId;
      if (!userId) {
        next(new AppError(401, 'AUTHENTICATION_REQUIRED', 'Authentication is required'));
        return;
      }

      const parsed = paginationQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        next(parsed.error);
        return;
      }

      const pageResult = await options.orderService.listOrdersForUser(
        userId,
        parsed.data.page,
        parsed.data.limit,
      );
      res.status(200).json(pageResult);
    } catch (err) {
      next(err);
    }
  });

  app.get('/orders/:id', authenticate(options.jwtConfig), async (req, res, next) => {
    try {
      const userId = req.auth?.userId;
      if (!userId) {
        next(new AppError(401, 'AUTHENTICATION_REQUIRED', 'Authentication is required'));
        return;
      }

      const orderId = uuidSchema.safeParse(req.params.id);
      if (!orderId.success) {
        next(new AppError(400, 'VALIDATION_ERROR', 'Order id must be a valid UUID'));
        return;
      }

      const result = await options.orderService.getOrderForUser(userId, orderId.data);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  // Server-enforced admin routes (never rely on hiding UI buttons).
  const adminGuard = [authenticate(options.jwtConfig), requireRole('admin')];

  app.get('/admin/orders', ...adminGuard, async (req, res, next) => {
    try {
      const parsed = adminOrdersQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        next(parsed.error);
        return;
      }
      const result = await options.orderService.listAllOrdersAdmin({
        page: parsed.data.page,
        limit: parsed.data.limit,
        ...(parsed.data.search ? { search: parsed.data.search } : {}),
        ...(parsed.data.status ? { status: parsed.data.status } : {}),
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/admin/notifications/failed', ...adminGuard, async (req, res, next) => {
    try {
      if (!options.webhookBridge) {
        next(new AppError(503, 'SERVICE_UNAVAILABLE', 'Webhook delivery engine is not configured'));
        return;
      }
      const parsed = paginationQuerySchema
        .extend({ search: idempotencyKeySchema.optional().or(adminOrdersQuerySchema.shape.search) })
        .safeParse(req.query);
      if (!parsed.success) {
        next(parsed.error);
        return;
      }
      const result = await options.webhookBridge.listFailedDeliveries({
        page: parsed.data.page,
        limit: parsed.data.limit,
        ...(parsed.data.search ? { search: parsed.data.search } : {}),
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/admin/notifications/:id/replay', ...adminGuard, async (req, res, next) => {
    try {
      if (!options.webhookBridge) {
        next(new AppError(503, 'SERVICE_UNAVAILABLE', 'Webhook delivery engine is not configured'));
        return;
      }
      const deliveryId = String(req.params.id ?? '').trim();
      if (!deliveryId || deliveryId.length > 128 || !/^[A-Za-z0-9_-]+$/.test(deliveryId)) {
        next(new AppError(400, 'VALIDATION_ERROR', 'Invalid delivery id'));
        return;
      }
      const result = await options.webhookBridge.replayDelivery(deliveryId);
      res.status(202).json(result);
    } catch (err) {
      next(err);
    }
  });

  if (options.internalToken) {
    const internalGuard = requireInternalToken(options.internalToken);

    app.get('/internal/orders/:id', internalGuard, async (req, res, next) => {
      try {
        const orderId = uuidSchema.safeParse(req.params.id);
        if (!orderId.success) {
          next(new AppError(400, 'VALIDATION_ERROR', 'Order id must be a valid UUID'));
          return;
        }
        const result = await options.orderService.getOrderInternal(orderId.data);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    });

    app.post('/internal/orders/:id/mark-paid', internalGuard, async (req, res, next) => {
      try {
        const orderId = uuidSchema.safeParse(req.params.id);
        if (!orderId.success) {
          next(new AppError(400, 'VALIDATION_ERROR', 'Order id must be a valid UUID'));
          return;
        }
        const result = await options.orderService.markOrderPaid(orderId.data);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    });
  }

  app.use(notFoundHandler);
  app.use(createErrorHandler(options.logger));

  return app;
}
