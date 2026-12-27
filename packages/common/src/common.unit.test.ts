import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';
import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import {
  AppError,
  authenticate,
  createErrorHandler,
  createLogger,
  notFoundHandler,
  redactSensitive,
  requestIdMiddleware,
  requireRole,
  signAccessToken,
  verifyAccessToken,
  type JwtConfig,
} from './index.js';

const jwtConfig: JwtConfig = {
  secret: 'unit-test-secret-that-is-at-least-32-characters-long',
  issuer: 'stocksafe-auth',
  audience: 'stocksafe-api',
  expiresIn: '15m',
};

const silentLogger = {
  error: () => undefined,
};

async function withServer(
  app: express.Express,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

describe('@stocksafe/common JWT helpers', () => {
  it('signs and verifies a valid access token', () => {
    const userId = randomUUID();
    const token = signAccessToken({ userId, role: 'customer' }, jwtConfig);
    const claims = verifyAccessToken(token, jwtConfig);

    expect(claims.sub).toBe(userId);
    expect(claims.role).toBe('customer');
    expect(claims.iss).toBe(jwtConfig.issuer);
    expect(claims.aud).toBe(jwtConfig.audience);
    expect(claims.exp - claims.iat).toBe(900);
  });

  it('rejects an expired token with TOKEN_EXPIRED', () => {
    const expiredToken = jwt.sign({ role: 'customer' }, jwtConfig.secret, {
      algorithm: 'HS256',
      subject: randomUUID(),
      issuer: jwtConfig.issuer,
      audience: jwtConfig.audience,
      expiresIn: -10,
    });

    expect(() => verifyAccessToken(expiredToken, jwtConfig)).toThrowError(AppError);
    try {
      verifyAccessToken(expiredToken, jwtConfig);
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe('TOKEN_EXPIRED');
      expect((err as AppError).statusCode).toBe(401);
    }
  });

  it('rejects a tampered token payload with INVALID_TOKEN', () => {
    const token = signAccessToken({ userId: randomUUID(), role: 'customer' }, jwtConfig);
    const parts = token.split('.');
    const forgedPayload = Buffer.from(
      JSON.stringify({
        sub: randomUUID(),
        role: 'admin',
        iss: jwtConfig.issuer,
        aud: jwtConfig.audience,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 900,
      }),
    ).toString('base64url');
    const altered = `${parts[0]}.${forgedPayload}.${parts[2]}`;

    expect(() => verifyAccessToken(altered, jwtConfig)).toThrowError(AppError);
    try {
      verifyAccessToken(altered, jwtConfig);
    } catch (err) {
      expect((err as AppError).code).toBe('INVALID_TOKEN');
    }
  });

  it('rejects tokens signed with wrong secret, wrong audience, or alg:none', () => {
    const wrongSecret = signAccessToken(
      { userId: randomUUID(), role: 'customer' },
      { ...jwtConfig, secret: 'another-completely-different-secret-over-32-chars' },
    );
    expect(() => verifyAccessToken(wrongSecret, jwtConfig)).toThrowError(AppError);

    const wrongAudience = signAccessToken(
      { userId: randomUUID(), role: 'customer' },
      { ...jwtConfig, audience: 'other-service' },
    );
    expect(() => verifyAccessToken(wrongAudience, jwtConfig)).toThrowError(AppError);

    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        sub: randomUUID(),
        role: 'admin',
        iss: jwtConfig.issuer,
        aud: jwtConfig.audience,
      }),
    ).toString('base64url');
    expect(() => verifyAccessToken(`${header}.${payload}.`, jwtConfig)).toThrowError(AppError);
  });
});

describe('@stocksafe/common middleware', () => {
  it('enforces role checks and returns unified error bodies', async () => {
    const app = express();
    app.use(requestIdMiddleware);
    app.get('/admin-only', authenticate(jwtConfig), requireRole('admin'), (_req, res) => {
      res.status(200).json({ ok: true });
    });
    app.get('/boom', () => {
      throw new Error('secret-database-connection-string');
    });
    app.use(notFoundHandler);
    app.use(createErrorHandler(silentLogger));

    const customerToken = signAccessToken({ userId: randomUUID(), role: 'customer' }, jwtConfig);
    const adminToken = signAccessToken({ userId: randomUUID(), role: 'admin' }, jwtConfig);

    await withServer(app, async (baseUrl) => {
      const noToken = await fetch(`${baseUrl}/admin-only`);
      expect(noToken.status).toBe(401);
      const noTokenBody = (await noToken.json()) as Record<string, unknown>;
      expect(noTokenBody.code).toBe('AUTHENTICATION_REQUIRED');
      expect(typeof noTokenBody.requestId).toBe('string');

      const customerRes = await fetch(`${baseUrl}/admin-only`, {
        headers: {
          Authorization: `Bearer ${customerToken}`,
          'X-Request-Id': 'req-customer-403',
        },
      });
      expect(customerRes.status).toBe(403);
      expect(await customerRes.json()).toEqual({
        code: 'FORBIDDEN',
        message: 'Insufficient permissions',
        requestId: 'req-customer-403',
      });

      const adminRes = await fetch(`${baseUrl}/admin-only`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(adminRes.status).toBe(200);

      const boomRes = await fetch(`${baseUrl}/boom`, {
        headers: { 'X-Request-Id': 'bad header with spaces\n' },
      });
      expect(boomRes.status).toBe(500);
      const boomBody = (await boomRes.json()) as Record<string, unknown>;
      expect(boomBody.code).toBe('INTERNAL_ERROR');
      expect(boomBody.message).toBe('Internal server error');
      expect(boomBody.requestId).not.toContain('\n');
    });
  });

  it('redacts sensitive fields recursively in structured JSON logs', () => {
    const lines: string[] = [];
    const logger = createLogger({
      service: 'test-svc',
      write: (_level, line) => {
        lines.push(line);
      },
    });

    logger.info('login attempt', {
      requestId: 'r-1',
      password: 'plain-password',
      nested: { authorization: 'Bearer abc', safe: 'ok' },
      level: 'fake-level',
    });

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(parsed.level).toBe('info');
    expect(parsed.service).toBe('test-svc');
    expect(parsed.password).toBe('[REDACTED]');
    expect((parsed.nested as Record<string, unknown>).authorization).toBe('[REDACTED]');
    expect((parsed.nested as Record<string, unknown>).safe).toBe('ok');

    expect(redactSensitive({ token: 'xyz', list: [{ secret: '123' }] })).toEqual({
      token: '[REDACTED]',
      list: [{ secret: '[REDACTED]' }],
    });
  });
});
