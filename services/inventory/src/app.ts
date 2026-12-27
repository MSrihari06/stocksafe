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
import type { InventoryService } from './inventoryService.js';
import {
  adminProductsQuerySchema,
  createProductSchema,
  paginationQuerySchema,
  reserveItemsSchema,
  updateProductSchema,
  uuidSchema,
} from './validation.js';

export interface CreateAppOptions {
  readonly inventoryService: InventoryService;
  readonly jwtConfig: JwtConfig;
  readonly internalToken: string;
  readonly logger: Logger;
}

export function createApp(options: CreateAppOptions): Express {
  const app = express();
  app.disable('x-powered-by');

  app.use(requestIdMiddleware);
  app.use(express.json({ limit: '64kb' }));

  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok', service: 'inventory' });
  });

  app.get('/products', async (req, res, next) => {
    try {
      const parsed = paginationQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        next(parsed.error);
        return;
      }
      const pageResult = await options.inventoryService.listProducts(
        parsed.data.page,
        parsed.data.limit,
      );
      res.status(200).json(pageResult);
    } catch (err) {
      next(err);
    }
  });

  app.get('/products/:id', async (req, res, next) => {
    try {
      const id = uuidSchema.safeParse(req.params.id);
      if (!id.success) {
        next(new AppError(400, 'VALIDATION_ERROR', 'Product id must be a valid UUID'));
        return;
      }
      const product = await options.inventoryService.getProductById(id.data);
      res.status(200).json({ product });
    } catch (err) {
      next(err);
    }
  });

  app.get(
    '/admin/products',
    authenticate(options.jwtConfig),
    requireRole('admin'),
    async (req, res, next) => {
      try {
        const parsed = adminProductsQuerySchema.safeParse(req.query);
        if (!parsed.success) {
          next(parsed.error);
          return;
        }
        const pageResult = await options.inventoryService.listProducts(
          parsed.data.page,
          parsed.data.limit,
          {
            includeInactive: true,
            ...(parsed.data.search ? { search: parsed.data.search } : {}),
          },
        );
        res.status(200).json(pageResult);
      } catch (err) {
        next(err);
      }
    },
  );

  app.post(
    '/products',
    authenticate(options.jwtConfig),
    requireRole('admin'),
    validateBody(createProductSchema),
    async (req, res, next) => {
      try {
        const product = await options.inventoryService.createProduct(req.body);
        res.status(201).json({ product });
      } catch (err) {
        next(err);
      }
    },
  );

  app.patch(
    '/products/:id',
    authenticate(options.jwtConfig),
    requireRole('admin'),
    validateBody(updateProductSchema),
    async (req, res, next) => {
      try {
        const id = uuidSchema.safeParse(req.params.id);
        if (!id.success) {
          next(new AppError(400, 'VALIDATION_ERROR', 'Product id must be a valid UUID'));
          return;
        }
        const product = await options.inventoryService.updateProduct(id.data, req.body);
        res.status(200).json({ product });
      } catch (err) {
        next(err);
      }
    },
  );

  app.post(
    '/internal/reservations',
    requireInternalToken(options.internalToken),
    validateBody(reserveItemsSchema),
    async (req, res, next) => {
      try {
        const reservation = await options.inventoryService.reserveItems(req.body);
        res.status(200).json(reservation);
      } catch (err) {
        next(err);
      }
    },
  );

  app.post(
    '/internal/reservations/:orderId/release',
    requireInternalToken(options.internalToken),
    async (req, res, next) => {
      try {
        const orderId = uuidSchema.safeParse(req.params.orderId);
        if (!orderId.success) {
          next(new AppError(400, 'VALIDATION_ERROR', 'Order id must be a valid UUID'));
          return;
        }
        const releasedCount = await options.inventoryService.releaseReservation(orderId.data);
        res.status(200).json({ orderId: orderId.data, releasedCount });
      } catch (err) {
        next(err);
      }
    },
  );

  app.use(notFoundHandler);
  app.use(createErrorHandler(options.logger));

  return app;
}
