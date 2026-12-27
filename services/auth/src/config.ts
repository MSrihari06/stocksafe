import { type JwtConfig } from '@stocksafe/common';
import { z } from 'zod';

const SHORT_LIVED_EXPIRY_PATTERN = /^(\d+)([smh])$/;

function parseExpiryToSeconds(value: string): number | null {
  const match = SHORT_LIVED_EXPIRY_PATTERN.exec(value);
  if (!match) {
    return null;
  }
  const amountText = match[1];
  const unit = match[2];
  if (!amountText || !unit) {
    return null;
  }
  const amount = Number(amountText);
  if (!Number.isInteger(amount) || amount <= 0) {
    return null;
  }
  if (unit === 's') return amount;
  if (unit === 'm') return amount * 60;
  return amount * 3600;
}

const envSchema = z.object({
  AUTH_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  DATABASE_URL: z.string().url(),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_ISSUER: z.string().min(1).default('stocksafe-auth'),
  JWT_AUDIENCE: z.string().min(1).default('stocksafe-api'),
  JWT_EXPIRES_IN: z
    .string()
    .default('15m')
    .refine(
      (value) => {
        const seconds = parseExpiryToSeconds(value);
        return seconds !== null && seconds >= 60 && seconds <= 3600;
      },
      { message: 'JWT_EXPIRES_IN must be a short-lived duration between 60s and 1h (e.g. 15m)' },
    ),
  BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(14).default(12),
});

export interface AuthConfig {
  readonly port: number;
  readonly databaseUrl: string;
  readonly bcryptRounds: number;
  readonly jwt: JwtConfig;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid auth service configuration: ${details}`);
  }

  return {
    port: parsed.data.AUTH_PORT,
    databaseUrl: parsed.data.DATABASE_URL,
    bcryptRounds: parsed.data.BCRYPT_ROUNDS,
    jwt: {
      secret: parsed.data.JWT_SECRET,
      issuer: parsed.data.JWT_ISSUER,
      audience: parsed.data.JWT_AUDIENCE,
      expiresIn: parsed.data.JWT_EXPIRES_IN as JwtConfig['expiresIn'],
    },
  };
}
