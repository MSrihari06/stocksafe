import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  readonly resetSec: number;
  readonly retryAfterSec: number;
}

export interface RateLimitStore {
  consumeSlidingWindow(
    key: string,
    params: { readonly limit: number; readonly windowMs: number; readonly nowMs: number },
  ): Promise<RateLimitDecision>;
  close(): Promise<void>;
}

// Reuses the atomic Redis Sorted Set sliding-window Lua script from api-rate-limiter-proxy.
export const SLIDING_WINDOW_LUA = `
  local key = KEYS[1]
  local window_ms = tonumber(ARGV[1])
  local limit = tonumber(ARGV[2])
  local now_ms = tonumber(ARGV[3])
  local member = ARGV[4]

  local window_start = now_ms - window_ms
  redis.call("ZREMRANGEBYSCORE", key, "-inf", window_start)
  local current = redis.call("ZCARD", key)

  local allowed = 0
  if current < limit then
    allowed = 1
    redis.call("ZADD", key, now_ms, member)
    current = current + 1
  end

  redis.call("PEXPIRE", key, window_ms)
  local oldest = redis.call("ZRANGE", key, 0, 0, "WITHSCORES")
  local oldest_ts = oldest[2] and tonumber(oldest[2]) or now_ms

  return { allowed, current, oldest_ts }
`;

export class RedisRateLimitStore implements RateLimitStore {
  public constructor(
    private readonly client: Redis,
    private readonly keyPrefix = 'stocksafe:rl:',
  ) {}

  public async consumeSlidingWindow(
    key: string,
    params: { readonly limit: number; readonly windowMs: number; readonly nowMs: number },
  ): Promise<RateLimitDecision> {
    const redisKey = `${this.keyPrefix}sw:${key}`;
    const member = `${params.nowMs}-${randomUUID()}`;
    const raw = (await this.client.eval(
      SLIDING_WINDOW_LUA,
      1,
      redisKey,
      params.windowMs,
      params.limit,
      params.nowMs,
      member,
    )) as [number | string, number | string, number | string];

    const allowed = Number(raw[0]) === 1;
    const count = Number(raw[1]);
    const oldestTs = Number(raw[2]);
    const resetSec = Math.ceil(Math.max(0, oldestTs + params.windowMs - params.nowMs) / 1000);

    return {
      allowed,
      limit: params.limit,
      remaining: Math.max(0, params.limit - count),
      resetSec,
      retryAfterSec: allowed ? 0 : Math.max(1, resetSec),
    };
  }

  public async close(): Promise<void> {
    if (typeof this.client.quit === 'function') {
      await this.client.quit();
    }
  }
}

export class BoundedMemoryRateLimitStore implements RateLimitStore {
  private readonly windows = new Map<string, { entries: number[]; windowMs: number }>();

  public constructor(private readonly maxKeys = 10_000) {}

  public async consumeSlidingWindow(
    key: string,
    params: { readonly limit: number; readonly windowMs: number; readonly nowMs: number },
  ): Promise<RateLimitDecision> {
    const windowStart = params.nowMs - params.windowMs;
    const existing = this.windows.get(key);
    const active = existing ? existing.entries.filter((ts) => ts > windowStart) : [];
    const allowed = active.length < params.limit;

    if (allowed) {
      active.push(params.nowMs);
    }

    if (active.length > 0) {
      if (!existing && this.windows.size >= this.maxKeys) {
        const oldestKey = this.windows.keys().next().value;
        if (oldestKey !== undefined) {
          this.windows.delete(oldestKey);
        }
      }
      this.windows.set(key, { entries: active, windowMs: params.windowMs });
    } else {
      this.windows.delete(key);
    }

    const oldestTs = active[0] ?? params.nowMs;
    const resetSec = Math.ceil(Math.max(0, oldestTs + params.windowMs - params.nowMs) / 1000);

    return {
      allowed,
      limit: params.limit,
      remaining: Math.max(0, params.limit - active.length),
      resetSec,
      retryAfterSec: allowed ? 0 : Math.max(1, resetSec),
    };
  }

  public async close(): Promise<void> {
    this.windows.clear();
  }
}
