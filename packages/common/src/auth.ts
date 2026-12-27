import { createHash, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import jwt, { type SignOptions } from 'jsonwebtoken';
import { z } from 'zod';
import { AppError } from './errors.js';

export const USER_ROLES = ['customer', 'admin'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export interface JwtConfig {
  readonly secret: string;
  readonly issuer: string;
  readonly audience: string;
  readonly expiresIn: NonNullable<SignOptions['expiresIn']>;
}

const claimsSchema = z.object({
  sub: z.string().uuid(),
  role: z.enum(USER_ROLES),
  iss: z.string(),
  aud: z.union([z.string(), z.array(z.string())]),
  iat: z.number().int(),
  exp: z.number().int(),
});

export type AuthClaims = z.infer<typeof claimsSchema>;

export function signAccessToken(
  payload: { readonly userId: string; readonly role: UserRole },
  config: JwtConfig,
): string {
  return jwt.sign({ role: payload.role }, config.secret, {
    algorithm: 'HS256',
    subject: payload.userId,
    issuer: config.issuer,
    audience: config.audience,
    expiresIn: config.expiresIn,
  });
}

export function verifyAccessToken(token: string, config: JwtConfig): AuthClaims {
  let decoded: string | jwt.JwtPayload;
  try {
    decoded = jwt.verify(token, config.secret, {
      algorithms: ['HS256'],
      issuer: config.issuer,
      audience: config.audience,
    });
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) {
      throw new AppError(401, 'TOKEN_EXPIRED', 'Access token has expired');
    }
    throw new AppError(401, 'INVALID_TOKEN', 'Invalid access token');
  }

  const parsed = claimsSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new AppError(401, 'INVALID_TOKEN', 'Invalid access token claims');
  }

  return parsed.data;
}

export function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) {
    return null;
  }
  const parts = authorizationHeader.split(' ');
  if (parts.length !== 2) {
    return null;
  }
  const [scheme, token] = parts;
  if (!scheme || scheme.toLowerCase() !== 'bearer' || !token) {
    return null;
  }
  return token;
}

export function authenticate(config: JwtConfig): RequestHandler {
  return (req, _res, next) => {
    const token = extractBearerToken(req.header('authorization'));
    if (!token) {
      next(new AppError(401, 'AUTHENTICATION_REQUIRED', 'Bearer access token is required'));
      return;
    }

    try {
      const claims = verifyAccessToken(token, config);
      req.auth = { userId: claims.sub, role: claims.role };
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requireRole(...allowedRoles: readonly UserRole[]): RequestHandler {
  const allowedSet = new Set<UserRole>(allowedRoles);
  return (req, _res, next) => {
    if (!req.auth) {
      next(new AppError(401, 'AUTHENTICATION_REQUIRED', 'Authentication is required'));
      return;
    }
    if (!allowedSet.has(req.auth.role)) {
      next(new AppError(403, 'FORBIDDEN', 'Insufficient permissions'));
      return;
    }
    next();
  };
}

export const INTERNAL_TOKEN_HEADER = 'x-internal-token';

export function timingSafeEqualStrings(a: string, b: string): boolean {
  // Hash both sides to fixed 32-byte digests so length differences never leak via timing.
  const digestA = createHash('sha256').update(a, 'utf8').digest();
  const digestB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(digestA, digestB);
}

export function requireInternalToken(expectedToken: string): RequestHandler {
  return (req, _res, next) => {
    const provided = req.header(INTERNAL_TOKEN_HEADER);
    if (!provided || !timingSafeEqualStrings(provided, expectedToken)) {
      next(
        new AppError(401, 'AUTHENTICATION_REQUIRED', 'Valid internal service token is required'),
      );
      return;
    }
    next();
  };
}
