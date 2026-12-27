import {
  buildErrorBody,
  extractBearerToken,
  verifyAccessToken,
  type JwtConfig,
  type Logger,
} from '@stocksafe/common';
import type { Request, RequestHandler } from 'express';
import type { RateLimitStore } from './stores.js';

export interface RateLimitRule {
  readonly id: string;
  readonly pathPrefix: string;
  readonly methods: readonly string[];
  readonly limit: number;
  readonly windowMs: number;
  readonly exempt?: boolean;
}

export const DEFAULT_GATEWAY_RULES: readonly RateLimitRule[] = [
  // Razorpay webhooks MUST NOT be blocked by customer rate limits (HMAC-verified downstream).
  {
    id: 'gateway-webhook-exempt',
    pathPrefix: '/api/payment/webhooks/gateway',
    methods: ['POST'],
    limit: 1,
    windowMs: 60_000,
    exempt: true,
  },
  {
    id: 'auth-login-strict',
    pathPrefix: '/api/auth/login',
    methods: ['POST'],
    limit: 10,
    windowMs: 60_000,
  },
  {
    id: 'auth-register-strict',
    pathPrefix: '/api/auth/register',
    methods: ['POST'],
    limit: 10,
    windowMs: 60_000,
  },
  {
    id: 'orders-write-strict',
    pathPrefix: '/api/order/orders',
    methods: ['POST'],
    limit: 15,
    windowMs: 60_000,
  },
  {
    id: 'payments-write-strict',
    pathPrefix: '/api/payment/payments',
    methods: ['POST'],
    limit: 10,
    windowMs: 60_000,
  },
  {
    id: 'default-api',
    pathPrefix: '/api/',
    methods: [],
    limit: 120,
    windowMs: 60_000,
  },
];

export function matchRateLimitRule(
  rules: readonly RateLimitRule[],
  req: Pick<Request, 'path' | 'method'>,
): RateLimitRule | null {
  const method = req.method.toUpperCase();
  let best: RateLimitRule | null = null;
  let bestLen = -1;

  for (const rule of rules) {
    const matchesPath = req.path === rule.pathPrefix || req.path.startsWith(rule.pathPrefix);
    const matchesMethod = rule.methods.length === 0 || rule.methods.includes(method);
    if (matchesPath && matchesMethod && rule.pathPrefix.length > bestLen) {
      best = rule;
      bestLen = rule.pathPrefix.length;
    }
  }
  return best;
}

/**
 * Hardened client identity extractor (fixes header-spoofing bypasses in api-rate-limiter-proxy):
 * - NEVER trusts client-supplied `X-API-Key` or unverified `Authorization` strings.
 * - Uses `user:<sub`> ONLY when the JWT signature, issuer, audience, and expiry verify cleanly.
 * - Otherwise uses `req.ip` (governed by explicit `TRUST_PROXY_HOPS`, default 0 -> socket IP only).
 */
export function resolveVerifiedClientIdentity(req: Request, jwtConfig: JwtConfig): string {
  const token = extractBearerToken(req.header('authorization'));
  if (token) {
    try {
      const claims = verifyAccessToken(token, jwtConfig);
      return `user:${claims.sub}`;
    } catch {
      // Invalid/forged/expired bearer token falls back strictly to IP identity.
    }
  }
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  return `ip:${ip}`;
}

export interface RateLimiterOptions {
  readonly store: RateLimitStore;
  readonly fallbackStore: RateLimitStore;
  readonly jwtConfig: JwtConfig;
  readonly logger: Logger;
  readonly rules?: readonly RateLimitRule[];
  readonly now?: () => number;
  readonly onStoreFallback?: () => void;
}

export function createGatewayRateLimiter(options: RateLimiterOptions): RequestHandler {
  const rules = options.rules ?? DEFAULT_GATEWAY_RULES;
  const now = options.now ?? (() => Date.now());

  return async (req, res, next) => {
    const rule = matchRateLimitRule(rules, req);
    if (!rule || rule.exempt) {
      if (rule?.exempt) {
        res.setHeader('X-RateLimit-Policy', `${rule.id};exempt`);
      }
      next();
      return;
    }

    const clientKey = resolveVerifiedClientIdentity(req, options.jwtConfig);
    const bucketKey = `${clientKey}:${rule.id}`;
    const nowMs = now();

    let usedFallback = false;
    let decision;
    try {
      decision = await options.store.consumeSlidingWindow(bucketKey, {
        limit: rule.limit,
        windowMs: rule.windowMs,
        nowMs,
      });
    } catch (err) {
      usedFallback = true;
      options.onStoreFallback?.();
      options.logger.warn('Rate limit Redis store unavailable; using memory fallback', {
        requestId: req.requestId,
        rule: rule.id,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      decision = await options.fallbackStore.consumeSlidingWindow(bucketKey, {
        limit: rule.limit,
        windowMs: rule.windowMs,
        nowMs,
      });
    }

    res.setHeader('RateLimit-Limit', String(decision.limit));
    res.setHeader('RateLimit-Remaining', String(decision.remaining));
    res.setHeader('RateLimit-Reset', String(decision.resetSec));
    res.setHeader('X-RateLimit-Policy', `${rule.id}${usedFallback ? ';fallback=memory' : ''}`);

    if (!decision.allowed) {
      res.setHeader('Retry-After', String(decision.retryAfterSec));
      res
        .status(429)
        .json(
          buildErrorBody(
            'RATE_LIMITED',
            `Rate limit exceeded for ${rule.id}. Retry after ${decision.retryAfterSec}s.`,
            req.requestId,
          ),
        );
      return;
    }

    next();
  };
}
