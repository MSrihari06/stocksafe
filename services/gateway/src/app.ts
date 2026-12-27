import {
  buildErrorBody,
  createErrorHandler,
  INTERNAL_TOKEN_HEADER,
  notFoundHandler,
  REQUEST_ID_HEADER,
  requestIdMiddleware,
  formatTraceparent,
  traceContextMiddleware,
  TRACEPARENT_HEADER,
  type JwtConfig,
  type Logger,
} from '@stocksafe/common';
import express, { type Express, type RequestHandler } from 'express';
import { createGatewayRateLimiter, type RateLimitRule } from './rateLimiter.js';
import type { RateLimitStore } from './stores.js';

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

export interface GatewayAppOptions {
  readonly store: RateLimitStore;
  readonly fallbackStore: RateLimitStore;
  readonly jwtConfig: JwtConfig;
  readonly logger: Logger;
  readonly trustProxyHops?: number;
  readonly upstreamTimeoutMs?: number;
  readonly upstreams: {
    readonly auth: string;
    readonly order: string;
    readonly inventory: string;
    readonly payment: string;
  };
  readonly rules?: readonly RateLimitRule[];
  readonly now?: () => number;
  readonly fetchFn?: typeof fetch;
  readonly onStoreFallback?: () => void;
}

function createPrefixProxy(params: {
  readonly prefix: string;
  readonly targetBaseUrl: string;
  readonly timeoutMs: number;
  readonly logger: Logger;
  readonly fetchFn: typeof fetch;
}): RequestHandler {
  const normalizedBase = params.targetBaseUrl.replace(/\/+$/, '');

  return async (req, res) => {
    // Block direct external access to /internal/* routes.
    const strippedPath = req.originalUrl.startsWith(params.prefix)
      ? req.originalUrl.slice(params.prefix.length) || '/'
      : req.originalUrl;
    if (strippedPath === '/internal' || strippedPath.startsWith('/internal/')) {
      res
        .status(404)
        .json(buildErrorBody('NOT_FOUND', 'Route not found', req.requestId || 'unknown'));
      return;
    }

    const forwardHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      const lower = key.toLowerCase();
      // Always strip hop-by-hop headers and untrusted client-supplied internal tokens.
      if (HOP_BY_HOP.has(lower) || lower === INTERNAL_TOKEN_HEADER || value === undefined) {
        continue;
      }
      forwardHeaders[key] = Array.isArray(value) ? value.join(', ') : value;
    }
    forwardHeaders[REQUEST_ID_HEADER] = req.requestId;
    if (req.traceContext) {
      forwardHeaders[TRACEPARENT_HEADER] = formatTraceparent(req.traceContext);
    }

    const method = req.method.toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD';
    const rawBody =
      hasBody && Buffer.isBuffer(req.body) && req.body.length > 0 ? req.body : undefined;

    try {
      const upstreamRes = await params.fetchFn(`${normalizedBase}${strippedPath}`, {
        method,
        headers: forwardHeaders,
        ...(rawBody ? { body: new Uint8Array(rawBody) } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(params.timeoutMs),
      });

      res.status(upstreamRes.status);
      upstreamRes.headers.forEach((value, key) => {
        if (!HOP_BY_HOP.has(key.toLowerCase())) {
          res.setHeader(key, value);
        }
      });
      res.setHeader('X-Request-Id', req.requestId);
      const responseBuf = Buffer.from(await upstreamRes.arrayBuffer());
      res.send(responseBuf);
    } catch (err) {
      const isTimeout =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      params.logger.error('Gateway upstream proxy error', {
        requestId: req.requestId,
        prefix: params.prefix,
        errorName: err instanceof Error ? err.name : 'UnknownError',
      });
      res
        .status(isTimeout ? 504 : 502)
        .json(
          buildErrorBody(
            isTimeout ? 'GATEWAY_TIMEOUT' : 'BAD_GATEWAY',
            isTimeout ? 'Upstream service timed out' : 'Upstream service unavailable',
            req.requestId,
          ),
        );
    }
  };
}

export function createGatewayApp(options: GatewayAppOptions): Express {
  const app = express();
  app.disable('x-powered-by');
  // Never blindly `trust proxy: true`; require explicit hop count (default 0 = socket IP only).
  app.set('trust proxy', options.trustProxyHops ?? 0);

  app.use(requestIdMiddleware);
  app.use(traceContextMiddleware);

  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok', service: 'gateway' });
  });

  app.use(
    createGatewayRateLimiter({
      store: options.store,
      fallbackStore: options.fallbackStore,
      jwtConfig: options.jwtConfig,
      logger: options.logger,
      ...(options.rules ? { rules: options.rules } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.onStoreFallback ? { onStoreFallback: options.onStoreFallback } : {}),
    }),
  );

  // Preserve exact raw bytes (critical for Razorpay X-Razorpay-Signature verification).
  app.use(express.raw({ type: '*/*', limit: '1mb' }));

  const timeoutMs = options.upstreamTimeoutMs ?? 5_000;
  const fetchFn = options.fetchFn ?? fetch;

  app.use(
    '/api/auth',
    createPrefixProxy({
      prefix: '/api/auth',
      targetBaseUrl: options.upstreams.auth,
      timeoutMs,
      logger: options.logger,
      fetchFn,
    }),
  );
  app.use(
    '/api/inventory',
    createPrefixProxy({
      prefix: '/api/inventory',
      targetBaseUrl: options.upstreams.inventory,
      timeoutMs,
      logger: options.logger,
      fetchFn,
    }),
  );
  app.use(
    '/api/order',
    createPrefixProxy({
      prefix: '/api/order',
      targetBaseUrl: options.upstreams.order,
      timeoutMs,
      logger: options.logger,
      fetchFn,
    }),
  );
  app.use(
    '/api/payment',
    createPrefixProxy({
      prefix: '/api/payment',
      targetBaseUrl: options.upstreams.payment,
      timeoutMs,
      logger: options.logger,
      fetchFn,
    }),
  );

  app.use(notFoundHandler);
  app.use(createErrorHandler(options.logger));

  return app;
}
