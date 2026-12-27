import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { signAccessToken, type JwtConfig } from '@stocksafe/common';
import { describe, expect, it, vi } from 'vitest';
import { createGatewayApp } from './app.js';
import { BoundedMemoryRateLimitStore, type RateLimitStore } from './stores.js';

const jwtConfig: JwtConfig = {
  secret: 'gateway-unit-test-secret-at-least-32-characters-long',
  issuer: 'stocksafe-auth',
  audience: 'stocksafe-api',
  expiresIn: '15m',
};

const silentLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

async function startGateway(overrides?: {
  store?: RateLimitStore;
  fetchFn?: typeof fetch;
  onStoreFallback?: () => void;
}) {
  const fallbackStore = new BoundedMemoryRateLimitStore(100);
  const store = overrides?.store ?? new BoundedMemoryRateLimitStore(100);
  const fetchFn =
    overrides?.fetchFn ??
    vi.fn(async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      return new Response(
        JSON.stringify({
          ok: true,
          internalTokenSeen: headers.get('x-internal-token'),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

  const app = createGatewayApp({
    store,
    fallbackStore,
    jwtConfig,
    logger: silentLogger,
    trustProxyHops: 0,
    upstreams: {
      auth: 'http://auth.internal:3001',
      order: 'http://order.internal:3002',
      inventory: 'http://inventory.internal:3003',
      payment: 'http://payment.internal:3004',
    },
    rules: [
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
        limit: 2,
        windowMs: 60_000,
      },
      {
        id: 'orders-write-strict',
        pathPrefix: '/api/order/orders',
        methods: ['POST'],
        limit: 2,
        windowMs: 60_000,
      },
      {
        id: 'default-api',
        pathPrefix: '/api/',
        methods: [],
        limit: 5,
        windowMs: 60_000,
      },
    ],
    now: () => 1_700_000_000_000,
    fetchFn,
    ...(overrides?.onStoreFallback ? { onStoreFallback: overrides.onStoreFallback } : {}),
  });

  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    baseUrl,
    fetchFn,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

describe('Gateway rate limiter & security proxy (Step 6)', () => {
  it('returns unified 429 on excess requests and blocks header-spoofing bypasses', async () => {
    const h = await startGateway();
    try {
      const r1 = await fetch(`${h.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: {
          'X-Forwarded-For': '1.1.1.1',
          'X-API-Key': 'fake-key-1',
          Authorization: 'Bearer forged-token-1',
        },
      });
      const r2 = await fetch(`${h.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: {
          'X-Forwarded-For': '2.2.2.2',
          'X-API-Key': 'fake-key-2',
          Authorization: 'Bearer forged-token-2',
        },
      });
      // Rotating X-Forwarded-For, X-API-Key, and invalid Bearer MUST NOT create a fresh bucket.
      const r3 = await fetch(`${h.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: {
          'X-Forwarded-For': '3.3.3.3',
          'X-API-Key': 'fake-key-3',
          Authorization: 'Bearer forged-token-3',
        },
      });

      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(429);
      expect(r3.headers.get('retry-after')).toBeTruthy();

      const body = (await r3.json()) as { code: string; message: string; requestId: string };
      expect(body.code).toBe('RATE_LIMITED');
      expect(typeof body.requestId).toBe('string');

      // Razorpay gateway webhook MUST remain unblocked even after client IP is rate-limited.
      for (let i = 0; i < 4; i += 1) {
        const wh = await fetch(`${h.baseUrl}/api/payment/webhooks/gateway`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': 'sig' },
          body: '{"event":"payment.captured"}',
        });
        expect(wh.status).toBe(200);
        expect(wh.headers.get('x-ratelimit-policy')).toBe('gateway-webhook-exempt;exempt');
      }
    } finally {
      await h.close();
    }
  });

  it('scopes verified JWT users separately and strips internal headers/paths', async () => {
    const h = await startGateway();
    try {
      const userAToken = signAccessToken({ userId: randomUUID(), role: 'customer' }, jwtConfig);
      const userBToken = signAccessToken({ userId: randomUUID(), role: 'customer' }, jwtConfig);

      // User A hits limit of 2 on POST /orders.
      expect(
        (
          await fetch(`${h.baseUrl}/api/order/orders`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${userAToken}`, 'x-internal-token': 'evil' },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${h.baseUrl}/api/order/orders`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${userAToken}` },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${h.baseUrl}/api/order/orders`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${userAToken}` },
          })
        ).status,
      ).toBe(429);

      // User B still succeeds cleanly.
      const userBRes = await fetch(`${h.baseUrl}/api/order/orders`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${userBToken}`, 'x-internal-token': 'evil' },
      });
      expect(userBRes.status).toBe(200);
      expect(
        ((await userBRes.json()) as { internalTokenSeen: string | null }).internalTokenSeen,
      ).toBeNull();

      // External calls to /internal/* are blocked at gateway.
      const internalAttempt = await fetch(`${h.baseUrl}/api/order/internal/orders/123`);
      expect(internalAttempt.status).toBe(404);
    } finally {
      await h.close();
    }
  });

  it('falls back to bounded memory store and warns when Redis is down', async () => {
    const downRedis: RateLimitStore = {
      consumeSlidingWindow: async () => {
        throw new Error('ECONNREFUSED redis:6379');
      },
      close: async () => undefined,
    };
    const onFallback = vi.fn();
    const h = await startGateway({ store: downRedis, onStoreFallback: onFallback });
    try {
      const r1 = await fetch(`${h.baseUrl}/api/auth/login`, { method: 'POST' });
      const r2 = await fetch(`${h.baseUrl}/api/auth/login`, { method: 'POST' });
      const r3 = await fetch(`${h.baseUrl}/api/auth/login`, { method: 'POST' });

      expect(r1.status).toBe(200);
      expect(r1.headers.get('x-ratelimit-policy')).toContain('fallback=memory');
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(429);
      expect(onFallback).toHaveBeenCalledTimes(3);
    } finally {
      await h.close();
    }
  });
});
