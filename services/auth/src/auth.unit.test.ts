import type { AddressInfo } from 'node:net';
import {
  AppError,
  authenticate,
  createErrorHandler,
  notFoundHandler,
  requestIdMiddleware,
  requireRole,
  type JwtConfig,
} from '@stocksafe/common';
import express from 'express';
import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { AuthService } from './authService.js';
import { loadConfig } from './config.js';
import type { CreateUserParams, UserRecord, UserRepository } from './repository.js';

// Strictly for unit tests. Database constraints and concurrency are verified in auth.integration.test.ts.
class InMemoryUserRepository implements UserRepository {
  private readonly byId = new Map<string, UserRecord>();
  private readonly byEmail = new Map<string, UserRecord>();

  public async createUser(params: CreateUserParams): Promise<UserRecord> {
    if (this.byEmail.has(params.email)) {
      throw new AppError(409, 'EMAIL_ALREADY_EXISTS', 'An account with this email already exists');
    }
    const record: UserRecord = {
      id: params.id,
      email: params.email,
      passwordHash: params.passwordHash,
      role: params.role,
      createdAt: new Date(),
    };
    this.byId.set(record.id, record);
    this.byEmail.set(record.email, record);
    return record;
  }

  public async findByEmail(email: string): Promise<UserRecord | null> {
    return this.byEmail.get(email) ?? null;
  }

  public async findById(id: string): Promise<UserRecord | null> {
    return this.byId.get(id) ?? null;
  }
}

const jwtConfig: JwtConfig = {
  secret: 'auth-unit-test-secret-key-at-least-32-chars',
  issuer: 'stocksafe-auth',
  audience: 'stocksafe-api',
  expiresIn: '15m',
};

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

interface TestHarness {
  baseUrl: string;
  repository: InMemoryUserRepository;
  authService: AuthService;
  close: () => Promise<void>;
}

async function startHarness(): Promise<TestHarness> {
  const repository = new InMemoryUserRepository();
  const authService = new AuthService({
    repository,
    jwtConfig,
    bcryptRounds: 4,
  });
  const app = createApp({ authService, jwtConfig, logger: silentLogger });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    repository,
    authService,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

const VALID_PASSWORD = 'Str0ng!Password';

interface ErrorBody {
  code: string;
  message: string;
  requestId: string;
}

function assertErrorBody(body: unknown, expectedCode: string): ErrorBody {
  const record = body as Record<string, unknown>;
  expect(Object.keys(record).sort()).toEqual(['code', 'message', 'requestId']);
  expect(record.code).toBe(expectedCode);
  expect(typeof record.message).toBe('string');
  expect((record.message as string).length).toBeGreaterThan(0);
  expect(typeof record.requestId).toBe('string');
  return record as unknown as ErrorBody;
}

describe('Auth service HTTP API', () => {
  it('registers a customer, normalizes email, hashes password, and supports GET /me', async () => {
    const h = await startHarness();
    try {
      const registerRes = await fetch(`${h.baseUrl}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'req-reg-1' },
        body: JSON.stringify({ email: '  Alice@Example.COM ', password: VALID_PASSWORD }),
      });

      expect(registerRes.status).toBe(201);
      expect(registerRes.headers.get('x-request-id')).toBe('req-reg-1');

      const regBody = (await registerRes.json()) as {
        user: { id: string; email: string; role: string; createdAt: string };
        accessToken: string;
        expiresIn: string;
      };
      expect(regBody.user.email).toBe('alice@example.com');
      expect(regBody.user.role).toBe('customer');
      expect(regBody.expiresIn).toBe('15m');
      expect('passwordHash' in regBody.user).toBe(false);
      expect('password_hash' in regBody.user).toBe(false);

      const stored = await h.repository.findByEmail('alice@example.com');
      expect(stored).not.toBeNull();
      expect(stored?.passwordHash).not.toBe(VALID_PASSWORD);
      expect(stored?.passwordHash.startsWith('$2')).toBe(true);

      const meRes = await fetch(`${h.baseUrl}/me`, {
        headers: { Authorization: `Bearer ${regBody.accessToken}` },
      });
      expect(meRes.status).toBe(200);
      const meBody = (await meRes.json()) as { user: Record<string, unknown> };
      expect(meBody.user.email).toBe('alice@example.com');
      expect(meBody.user.role).toBe('customer');
      expect(meBody.user.passwordHash).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  it('rejects duplicate email registration (case-insensitive)', async () => {
    const h = await startHarness();
    try {
      const first = await fetch(`${h.baseUrl}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'bob@example.com', password: VALID_PASSWORD }),
      });
      expect(first.status).toBe(201);

      const second = await fetch(`${h.baseUrl}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'BOB@example.com', password: VALID_PASSWORD }),
      });
      expect(second.status).toBe(409);
      assertErrorBody(await second.json(), 'EMAIL_ALREADY_EXISTS');
    } finally {
      await h.close();
    }
  });

  it.each([
    ['too short', 'Ab1!short'],
    ['missing uppercase', 'lowercase123!'],
    ['missing lowercase', 'UPPERCASE123!'],
    ['missing digit', 'NoDigitsHere!!'],
    ['missing special character', 'NoSpecialChar123'],
    ['leading whitespace', ' Str0ng!Password'],
    ['exceeds bcrypt 72-byte limit', `Str0ng!${'a'.repeat(70)}`],
  ])('rejects weak password: %s', async (_label, weakPassword) => {
    const h = await startHarness();
    try {
      const res = await fetch(`${h.baseUrl}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'weak@example.com', password: weakPassword }),
      });
      expect(res.status).toBe(400);
      assertErrorBody(await res.json(), 'VALIDATION_ERROR');
    } finally {
      await h.close();
    }
  });

  it('prevents public signup from creating an admin user', async () => {
    const h = await startHarness();
    try {
      const res = await fetch(`${h.baseUrl}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'attacker@example.com',
          password: VALID_PASSWORD,
          role: 'admin',
        }),
      });
      expect(res.status).toBe(400);
      assertErrorBody(await res.json(), 'VALIDATION_ERROR');
      expect(await h.repository.findByEmail('attacker@example.com')).toBeNull();

      // Defense-in-depth: even bypassing HTTP validation, AuthService still forces customer role.
      const direct = await h.authService.register({
        email: 'direct@example.com',
        password: VALID_PASSWORD,
        role: 'admin',
      } as unknown as { email: string; password: string });
      expect(direct.user.role).toBe('customer');
    } finally {
      await h.close();
    }
  });

  it('rejects wrong password and unknown email with the same 401 error', async () => {
    const h = await startHarness();
    try {
      await fetch(`${h.baseUrl}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'carol@example.com', password: VALID_PASSWORD }),
      });

      const wrongPass = await fetch(`${h.baseUrl}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'carol@example.com', password: 'Wrong!Password1' }),
      });
      expect(wrongPass.status).toBe(401);
      const wrongPassBody = assertErrorBody(await wrongPass.json(), 'INVALID_CREDENTIALS');

      const unknownEmail = await fetch(`${h.baseUrl}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'nobody@example.com', password: 'Wrong!Password1' }),
      });
      expect(unknownEmail.status).toBe(401);
      const unknownBody = assertErrorBody(await unknownEmail.json(), 'INVALID_CREDENTIALS');

      expect(wrongPassBody.message).toBe(unknownBody.message);
    } finally {
      await h.close();
    }
  });

  it('rejects expired, altered, and missing tokens on GET /me', async () => {
    const h = await startHarness();
    try {
      const regRes = await fetch(`${h.baseUrl}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'dan@example.com', password: VALID_PASSWORD }),
      });
      const regBody = (await regRes.json()) as {
        user: { id: string };
        accessToken: string;
      };

      const missing = await fetch(`${h.baseUrl}/me`);
      expect(missing.status).toBe(401);
      assertErrorBody(await missing.json(), 'AUTHENTICATION_REQUIRED');

      const expiredToken = jwt.sign({ role: 'customer' }, jwtConfig.secret, {
        algorithm: 'HS256',
        subject: regBody.user.id,
        issuer: jwtConfig.issuer,
        audience: jwtConfig.audience,
        expiresIn: -5,
      });
      const expired = await fetch(`${h.baseUrl}/me`, {
        headers: { Authorization: `Bearer ${expiredToken}` },
      });
      expect(expired.status).toBe(401);
      assertErrorBody(await expired.json(), 'TOKEN_EXPIRED');

      const alteredToken = `${regBody.accessToken.slice(0, -2)}xx`;
      const altered = await fetch(`${h.baseUrl}/me`, {
        headers: { Authorization: `Bearer ${alteredToken}` },
      });
      expect(altered.status).toBe(401);
      assertErrorBody(await altered.json(), 'INVALID_TOKEN');
    } finally {
      await h.close();
    }
  });

  it('blocks a customer token on an admin route with 403 FORBIDDEN', async () => {
    const h = await startHarness();
    const adminApp = express();
    adminApp.use(requestIdMiddleware);
    adminApp.get('/admin/products', authenticate(jwtConfig), requireRole('admin'), (_req, res) => {
      res.status(200).json({ allowed: true });
    });
    adminApp.use(notFoundHandler);
    adminApp.use(createErrorHandler(silentLogger));
    const adminServer = adminApp.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => adminServer.once('listening', resolve));
    const adminPort = (adminServer.address() as AddressInfo).port;

    try {
      const regRes = await fetch(`${h.baseUrl}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'eve@example.com', password: VALID_PASSWORD }),
      });
      const regBody = (await regRes.json()) as { accessToken: string };

      const customerOnAdmin = await fetch(`http://127.0.0.1:${adminPort}/admin/products`, {
        headers: { Authorization: `Bearer ${regBody.accessToken}` },
      });
      expect(customerOnAdmin.status).toBe(403);
      assertErrorBody(await customerOnAdmin.json(), 'FORBIDDEN');
    } finally {
      await new Promise<void>((resolve, reject) =>
        adminServer.close((err) => (err ? reject(err) : resolve())),
      );
      await h.close();
    }
  });

  it('returns unified error format on invalid JSON and unknown routes', async () => {
    const h = await startHarness();
    try {
      const badJson = await fetch(`${h.baseUrl}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"email":',
      });
      expect(badJson.status).toBe(400);
      assertErrorBody(await badJson.json(), 'INVALID_JSON');

      const missingRoute = await fetch(`${h.baseUrl}/does-not-exist`);
      expect(missingRoute.status).toBe(404);
      assertErrorBody(await missingRoute.json(), 'NOT_FOUND');
    } finally {
      await h.close();
    }
  });
});

describe('Auth service config validation', () => {
  it('rejects short JWT secrets and long-lived expiry values', () => {
    expect(() =>
      loadConfig({
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/stocksafe',
        JWT_SECRET: 'too-short',
      }),
    ).toThrow(/JWT_SECRET/);

    expect(() =>
      loadConfig({
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/stocksafe',
        JWT_SECRET: 'a-valid-secret-that-is-well-over-thirty-two-chars',
        JWT_EXPIRES_IN: '30d',
      }),
    ).toThrow(/JWT_EXPIRES_IN/);
  });
});
