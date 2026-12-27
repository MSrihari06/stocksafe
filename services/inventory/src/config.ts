import { type JwtConfig } from '@stocksafe/common';
import { z } from 'zod';

const envSchema = z.object({
  INVENTORY_PORT: z.coerce.number().int().min(1).max(65535).default(3003),
  DATABASE_URL: z.string().url(),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_ISSUER: z.string().min(1).default('stocksafe-auth'),
  JWT_AUDIENCE: z.string().min(1).default('stocksafe-api'),
  JWT_EXPIRES_IN: z.string().default('15m'),
  INTERNAL_SERVICE_TOKEN: z
    .string()
    .min(32, 'INTERNAL_SERVICE_TOKEN must be at least 32 characters'),
  RESERVATION_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(600),
});

export interface InventoryConfig {
  readonly port: number;
  readonly databaseUrl: string;
  readonly jwt: JwtConfig;
  readonly internalToken: string;
  readonly reservationTtlSeconds: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): InventoryConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid inventory service configuration: ${details}`);
  }

  return {
    port: parsed.data.INVENTORY_PORT,
    databaseUrl: parsed.data.DATABASE_URL,
    jwt: {
      secret: parsed.data.JWT_SECRET,
      issuer: parsed.data.JWT_ISSUER,
      audience: parsed.data.JWT_AUDIENCE,
      expiresIn: parsed.data.JWT_EXPIRES_IN as JwtConfig['expiresIn'],
    },
    internalToken: parsed.data.INTERNAL_SERVICE_TOKEN,
    reservationTtlSeconds: parsed.data.RESERVATION_TTL_SECONDS,
  };
}
