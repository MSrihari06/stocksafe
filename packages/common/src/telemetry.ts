import { randomBytes } from 'node:crypto';
import type { RequestHandler } from 'express';

export const TRACEPARENT_HEADER = 'traceparent';

export interface TraceContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags: string;
}

const TRACEPARENT_PATTERN = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;

export function parseTraceparent(header: string | undefined): TraceContext | null {
  if (!header) return null;
  const match = TRACEPARENT_PATTERN.exec(header.trim());
  if (!match || !match[1] || !match[2] || !match[3]) return null;
  const traceId = match[1].toLowerCase();
  const spanId = match[2].toLowerCase();
  const traceFlags = match[3].toLowerCase();
  if (traceId === '0'.repeat(32) || spanId === '0'.repeat(16)) return null;
  return { traceId, spanId, traceFlags };
}

export function createTraceContext(parent?: TraceContext | null): TraceContext {
  return {
    traceId: parent?.traceId ?? randomBytes(16).toString('hex'),
    spanId: randomBytes(8).toString('hex'),
    traceFlags: parent?.traceFlags ?? '01',
  };
}

export function formatTraceparent(ctx: TraceContext): string {
  return `00-${ctx.traceId}-${ctx.spanId}-${ctx.traceFlags}`;
}

/**
 * HTTP middleware that continues an incoming W3C `traceparent` header or starts a new trace.
 * Echoes `traceparent` on the response so callers can correlate logs and OpenTelemetry spans.
 */
export const traceContextMiddleware: RequestHandler = (req, res, next) => {
  const incoming = parseTraceparent(req.header(TRACEPARENT_HEADER));
  const ctx = createTraceContext(incoming);
  req.traceContext = ctx;
  res.setHeader(TRACEPARENT_HEADER, formatTraceparent(ctx));
  next();
};

export function injectKafkaTraceHeaders(
  ctx: TraceContext,
  existing: Readonly<Record<string, string>> = {},
): Record<string, string> {
  return {
    ...existing,
    [TRACEPARENT_HEADER]: formatTraceparent(createTraceContext(ctx)),
  };
}

export function extractKafkaTraceContext(
  headers: Readonly<Record<string, string | Buffer | undefined>>,
): TraceContext | null {
  const raw = headers[TRACEPARENT_HEADER];
  if (!raw) return null;
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
  return parseTraceparent(text);
}
