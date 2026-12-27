import { type JwtConfig } from '@stocksafe/common';
import { z } from 'zod';

const envSchema = z.object({
  PAYMENT_PORT: z.coerce.number().int().min(1).max(65535).default(3004),
  DATABASE_URL: z.string().url(),
  ORDER_SERVICE_URL: z.string().url(),
  INTERNAL_SERVICE_TOKEN: z
    .string()
    .min(32, 'INTERNAL_SERVICE_TOKEN must be at least 32 characters'),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_ISSUER: z.string().min(1).default('stocksafe-auth'),
  JWT_AUDIENCE: z.string().min(1).default('stocksafe-api'),
  JWT_EXPIRES_IN: z.string().default('15m'),
  RAZORPAY_KEY_ID: z.string().min(1, 'RAZORPAY_KEY_ID is required'),
  RAZORPAY_KEY_SECRET: z.string().min(1, 'RAZORPAY_KEY_SECRET is required'),
  RAZORPAY_WEBHOOK_SECRET: z.string().min(1, 'RAZORPAY_WEBHOOK_SECRET is required'),
  RAZORPAY_API_BASE_URL: z.string().url().default('https://api.razorpay.com'),
  RAZORPAY_TIMEOUT_MS: z.coerce.number().int().min(500).max(15_000).default(5_000),
});

export interface PaymentConfig {
  readonly port: number;
  readonly databaseUrl: string;
  readonly orderServiceUrl: string;
  readonly internalToken: string;
  readonly jwt: JwtConfig;
  readonly razorpay: {
    readonly keyId: string;
    readonly keySecret: string;
    readonly webhookSecret: string;
    readonly apiBaseUrl: string;
    readonly timeoutMs: number;
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): PaymentConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid payment service configuration: ${details}`);
  }

  return {
    port: parsed.data.PAYMENT_PORT,
    databaseUrl: parsed.data.DATABASE_URL,
    orderServiceUrl: parsed.data.ORDER_SERVICE_URL,
    internalToken: parsed.data.INTERNAL_SERVICE_TOKEN,
    jwt: {
      secret: parsed.data.JWT_SECRET,
      issuer: parsed.data.JWT_ISSUER,
      audience: parsed.data.JWT_AUDIENCE,
      expiresIn: parsed.data.JWT_EXPIRES_IN as JwtConfig['expiresIn'],
    },
    razorpay: {
      keyId: parsed.data.RAZORPAY_KEY_ID,
      keySecret: parsed.data.RAZORPAY_KEY_SECRET,
      webhookSecret: parsed.data.RAZORPAY_WEBHOOK_SECRET,
      apiBaseUrl: parsed.data.RAZORPAY_API_BASE_URL,
      timeoutMs: parsed.data.RAZORPAY_TIMEOUT_MS,
    },
  };
}
