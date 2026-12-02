export type RateLimitResult = {
  allowed: boolean;
  retryAfterMs: number;
  remaining: number;
};

export type RateLimiter = {
  check(key: string, limit: number, windowMs: number): RateLimitResult;
  reset(key?: string): void;
};

export function createRateLimiter(now: () => number = Date.now): RateLimiter {
  const windows = new Map<string, number[]>();

  return {
    check(key, limit, windowMs) {
      const current = now();
      const hits = (windows.get(key) ?? []).filter((at) => at > current - windowMs);

      if (hits.length >= limit) {
        windows.set(key, hits);
        const oldest = hits[0] ?? current;
        return {
          allowed: false,
          retryAfterMs: Math.max(1, oldest + windowMs - current),
          remaining: 0,
        };
      }

      hits.push(current);
      windows.set(key, hits);
      return { allowed: true, retryAfterMs: 0, remaining: limit - hits.length };
    },

    reset(key) {
      if (key === undefined) {
        windows.clear();
      } else {
        windows.delete(key);
      }
    },
  };
}
