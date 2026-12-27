import { type JwtConfig } from '@stocksafe/common';
import { z } from 'zod';

const envSchema = z.object({
  GATEWAY_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  REDIS_URL: z.string().optional(),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  AUTH_SERVICE_URL: z.string().url().default('http://localhost:3001'),
  ORDER_SERVICE_URL: z.string().url().default('http://localhost:3002'),
  INVENTORY_SERVICE_URL: z.string().url().default('http://localhost:3003'),
  PAYMENT_SERVICE_URL: z.string().url().default('http://localhost:3004'),
  UPSTREAM_TIMEOUT_MS: z.coerce.number().int().min(500).max(30_000).default(5_000),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_ISSUER: z.string().min(1).default('stocksafe-auth'),
  JWT_AUDIENCE: z.string().min(1).default('stocksafe-api'),
  JWT_EXPIRES_IN: z.string().default('15m'),
});

export interface GatewayConfig {
  readonly port: number;
  readonly redisUrl: string | undefined;
  readonly trustProxyHops: number;
  readonly upstreams: {
    readonly auth: string;
    readonly order: string;
    readonly inventory: string;
    readonly payment: string;
  };
  readonly upstreamTimeoutMs: number;
  readonly jwt: JwtConfig;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid gateway configuration: ${details}`);
  }
  return {
    port: parsed.data.GATEWAY_PORT,
    redisUrl: parsed.data.REDIS_URL,
    trustProxyHops: parsed.data.TRUST_PROXY_HOPS,
    upstreams: {
      auth: parsed.data.AUTH_SERVICE_URL,
      order: parsed.data.ORDER_SERVICE_URL,
      inventory: parsed.data.INVENTORY_SERVICE_URL,
      payment: parsed.data.PAYMENT_SERVICE_URL,
    },
    upstreamTimeoutMs: parsed.data.UPSTREAM_TIMEOUT_MS,
    jwt: {
      secret: parsed.data.JWT_SECRET,
      issuer: parsed.data.JWT_ISSUER,
      audience: parsed.data.JWT_AUDIENCE,
      expiresIn: parsed.data.JWT_EXPIRES_IN as JwtConfig['expiresIn'],
    },
  };
}
