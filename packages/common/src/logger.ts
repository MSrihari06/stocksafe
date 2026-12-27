const SENSITIVE_KEY_PATTERN =
  /^(password|passwordhash|password_hash|authorization|cookie|token|accesstoken|access_token|refreshtoken|refresh_token|secret|jwtsecret|jwt_secret|webhooksecret|webhook_secret|razorpaykeysecret|razorpay_key_secret|razorpaywebhooksecret|razorpay_webhook_secret|signature|apikey|api_key|card|cardnumber|cvv|pan|email|phone|contact|vpa|address)$/i;

export function createCorrelationMeta(params: {
  readonly requestId: string;
  readonly orderId?: string;
  readonly traceId?: string;
}): Record<string, string> {
  return {
    requestId: params.requestId,
    ...(params.orderId ? { orderId: params.orderId } : {}),
    ...(params.traceId ? { traceId: params.traceId } : {}),
  };
}

export type LogLevel = 'info' | 'warn' | 'error';

export interface Logger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export function redactSensitive(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitive(item, seen));
  }

  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    output[key] = SENSITIVE_KEY_PATTERN.test(key) ? '[REDACTED]' : redactSensitive(entry, seen);
  }
  return output;
}

export interface CreateLoggerOptions {
  readonly service: string;
  readonly write?: (level: LogLevel, line: string) => void;
}

export function createLogger(options: CreateLoggerOptions): Logger {
  const write =
    options.write ??
    ((level: LogLevel, line: string) => {
      if (level === 'error') {
        process.stderr.write(`${line}\n`);
      } else {
        process.stdout.write(`${line}\n`);
      }
    });

  const emit = (level: LogLevel, message: string, meta?: Record<string, unknown>): void => {
    const safeMeta = meta ? (redactSensitive(meta) as Record<string, unknown>) : undefined;
    const record: Record<string, unknown> = {
      ...(safeMeta ?? {}),
      timestamp: new Date().toISOString(),
      level,
      service: options.service,
      message,
    };
    write(level, JSON.stringify(record));
  };

  return {
    info: (message, meta) => emit('info', message, meta),
    warn: (message, meta) => emit('warn', message, meta),
    error: (message, meta) => emit('error', message, meta),
  };
}
