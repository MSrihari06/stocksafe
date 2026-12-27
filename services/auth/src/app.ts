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
import type { AuthService } from './authService.js';
import { loginSchema, registerSchema } from './validation.js';

export interface CreateAppOptions {
  readonly authService: AuthService;
  readonly jwtConfig: JwtConfig;
  readonly logger: Logger;
}

export function createApp(options: CreateAppOptions): Express {
  const app = express();
  app.disable('x-powered-by');

  app.use(requestIdMiddleware);
  app.use(express.json({ limit: '16kb' }));

  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok', service: 'auth' });
  });

  app.post('/register', validateBody(registerSchema), async (req, res, next) => {
    try {
      const result = await options.authService.register(req.body);
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/login', validateBody(loginSchema), async (req, res, next) => {
    try {
      const result = await options.authService.login(req.body);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/me', authenticate(options.jwtConfig), async (req, res, next) => {
    try {
      const userId = req.auth?.userId;
      if (!userId) {
        next(new AppError(401, 'AUTHENTICATION_REQUIRED', 'Authentication is required'));
        return;
      }
      const user = await options.authService.getMe(userId);
      res.status(200).json({ user });
    } catch (err) {
      next(err);
    }
  });

  app.use(notFoundHandler);
  app.use(createErrorHandler(options.logger));

  return app;
}
