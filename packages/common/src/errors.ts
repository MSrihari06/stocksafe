import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';

export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'INVALID_JSON'
  | 'AUTHENTICATION_REQUIRED'
  | 'INVALID_CREDENTIALS'
  | 'TOKEN_EXPIRED'
  | 'INVALID_TOKEN'
  | 'FORBIDDEN'
  | 'EMAIL_ALREADY_EXISTS'
  | 'PRODUCT_SKU_EXISTS'
  | 'INSUFFICIENT_STOCK'
  | 'IDEMPOTENCY_KEY_REQUIRED'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'IDEMPOTENCY_IN_PROGRESS'
  | 'INVALID_ORDER_STATE_TRANSITION'
  | 'RESERVATION_EXPIRED'
  | 'PAYMENT_IN_PROGRESS'
  | 'INVALID_SIGNATURE'
  | 'PAYMENT_AMOUNT_MISMATCH'
  | 'GATEWAY_TIMEOUT'
  | 'RATE_LIMITED'
  | 'BAD_GATEWAY'
  | 'SERVICE_UNAVAILABLE'
  | 'CONFLICT'
  | 'NOT_FOUND'
  | 'INTERNAL_ERROR';

export interface ErrorResponseBody {
  readonly code: ErrorCode;
  readonly message: string;
  readonly requestId: string;
}

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: ErrorCode;

  public constructor(statusCode: number, code: ErrorCode, message: string) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function buildErrorBody(
  code: ErrorCode,
  message: string,
  requestId: string,
): ErrorResponseBody {
  return { code, message, requestId };
}

export function formatZodError(error: ZodError): string {
  const firstIssue = error.issues[0];
  if (!firstIssue) {
    return 'Request validation failed';
  }
  const path = firstIssue.path.length > 0 ? `${firstIssue.path.join('.')}: ` : '';
  return `${path}${firstIssue.message}`;
}

export const notFoundHandler: RequestHandler = (req, res) => {
  const requestId = req.requestId || 'unknown';
  res.status(404).json(buildErrorBody('NOT_FOUND', 'Route not found', requestId));
};

export interface ErrorLogger {
  error(message: string, meta?: Record<string, unknown>): void;
}

export function createErrorHandler(logger: ErrorLogger): ErrorRequestHandler {
  return (err: unknown, req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }

    const requestId = req.requestId || 'unknown';

    if (err instanceof AppError) {
      res.status(err.statusCode).json(buildErrorBody(err.code, err.message, requestId));
      return;
    }

    if (err instanceof ZodError) {
      res.status(400).json(buildErrorBody('VALIDATION_ERROR', formatZodError(err), requestId));
      return;
    }

    if (err instanceof SyntaxError && 'status' in err && err.status === 400) {
      res
        .status(400)
        .json(buildErrorBody('INVALID_JSON', 'Malformed JSON request body', requestId));
      return;
    }

    logger.error('Unhandled request error', {
      requestId,
      method: req.method,
      path: req.path,
      errorName: err instanceof Error ? err.name : 'UnknownError',
      errorMessage: err instanceof Error ? err.message : String(err),
    });

    res.status(500).json(buildErrorBody('INTERNAL_ERROR', 'Internal server error', requestId));
  };
}
