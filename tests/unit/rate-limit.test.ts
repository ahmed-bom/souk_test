import { describe, expect, it } from "vitest";
import { RATE_LIMITS } from "../../src/http/middleware/rate-limit.js";
import { createRateLimiter } from "../../src/lib/rate-limit.js";

// M2-04 fixed contract (manager-defined):
// - `RATE_LIMITS` declares the exact PLAN.md §10.7 table: action -> ordered rules.
// - `createRateLimiter(now)` uses an injected clock, sliding windows per key, and
//   returns `{ allowed, retryAfterMs, remaining }`.
// - A window contains hits strictly newer than `now - windowMs`.
// - Denied checks do not add a hit and do not extend the window.
// - `reset(key)` clears one key; `reset()` clears every key.
// - Expired hits are filtered on every check, so memory does not grow with old windows.

const START = Date.UTC(2026, 0, 15, 12, 0, 0, 0);
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

type ManualClock = {
  now(): number;
  advance(ms: number): number;
};

function manualClock(start = START): ManualClock {
  let current = start;
  return {
    now() {
      return current;
    },
    advance(ms) {
      current += ms;
      return current;
    },
  };
}

describe("rate limit rules", () => {
  it("declares the exact M2-04 rule table", () => {
    expect(RATE_LIMITS).toEqual({
      LOGIN: [
        { scope: "ip", limit: 5, windowMs: MINUTE_MS },
        { scope: "email", limit: 10, windowMs: MINUTE_MS },
      ],
      REGISTER: [{ scope: "ip", limit: 3, windowMs: HOUR_MS }],
      FORGOT_PASSWORD: [
        { scope: "email", limit: 3, windowMs: HOUR_MS },
        { scope: "ip", limit: 10, windowMs: HOUR_MS },
      ],
      VERIFY_RESET_TOKEN: [{ scope: "ip", limit: 10, windowMs: MINUTE_MS }],
      OFFER_CREATE: [{ scope: "user", limit: 10, windowMs: MINUTE_MS }],
      BUY_NOW: [{ scope: "user", limit: 5, windowMs: MINUTE_MS }],
      WALLET_CONVERSION: [{ scope: "user", limit: 10, windowMs: MINUTE_MS }],
      UPLOAD: [{ scope: "user", limit: 20, windowMs: HOUR_MS }],
      DEMO_CONTROL: [{ scope: "user", limit: 5, windowMs: HOUR_MS }],
    });
  });
});

describe("createRateLimiter", () => {
  it("allows requests up to the limit and reports the remaining count", () => {
    const clock = manualClock();
    const limiter = createRateLimiter(() => clock.now());
    const key = "LOGIN:ip:203.0.113.10";

    expect(limiter.check(key, 3, MINUTE_MS)).toEqual({
      allowed: true,
      retryAfterMs: 0,
      remaining: 2,
    });
    expect(limiter.check(key, 3, MINUTE_MS)).toEqual({
      allowed: true,
      retryAfterMs: 0,
      remaining: 1,
    });
    expect(limiter.check(key, 3, MINUTE_MS)).toEqual({
      allowed: true,
      retryAfterMs: 0,
      remaining: 0,
    });
  });

  it("denies the request after the limit and reports the remaining window time", () => {
    const clock = manualClock();
    const limiter = createRateLimiter(() => clock.now());
    const key = "LOGIN:ip:203.0.113.10";

    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(limiter.check(key, 3, MINUTE_MS).allowed).toBe(true);
    }

    clock.advance(1_000);
    expect(limiter.check(key, 3, MINUTE_MS)).toEqual({
      allowed: false,
      retryAfterMs: 59_000,
      remaining: 0,
    });

    // The denied check did not add a hit: the original window still expires at t0+60s.
    clock.advance(59_000);
    expect(limiter.check(key, 3, MINUTE_MS)).toEqual({
      allowed: true,
      retryAfterMs: 0,
      remaining: 2,
    });
  });

  it("expires hits exactly at the window boundary and never reports less than one ms", () => {
    const clock = manualClock();
    const limiter = createRateLimiter(() => clock.now());
    const key = "REGISTER:ip:203.0.113.10";

    expect(limiter.check(key, 1, MINUTE_MS)).toEqual({
      allowed: true,
      retryAfterMs: 0,
      remaining: 0,
    });

    clock.advance(MINUTE_MS - 1);
    expect(limiter.check(key, 1, MINUTE_MS)).toEqual({
      allowed: false,
      retryAfterMs: 1,
      remaining: 0,
    });

    clock.advance(1);
    expect(limiter.check(key, 1, MINUTE_MS)).toEqual({
      allowed: true,
      retryAfterMs: 0,
      remaining: 0,
    });
  });

  it("keeps counters isolated per key", () => {
    const clock = manualClock();
    const limiter = createRateLimiter(() => clock.now());
    const exhausted = "BUY_NOW:user:user_a";
    const untouched = "BUY_NOW:user:user_b";

    expect(limiter.check(exhausted, 2, MINUTE_MS).allowed).toBe(true);
    expect(limiter.check(exhausted, 2, MINUTE_MS).allowed).toBe(true);
    expect(limiter.check(exhausted, 2, MINUTE_MS).allowed).toBe(false);

    expect(limiter.check(untouched, 2, MINUTE_MS)).toEqual({
      allowed: true,
      retryAfterMs: 0,
      remaining: 1,
    });
  });

  it("resets one key or every key", () => {
    const clock = manualClock();
    const limiter = createRateLimiter(() => clock.now());
    const first = "LOGIN:ip:198.51.100.1";
    const second = "LOGIN:ip:198.51.100.2";

    for (const key of [first, second]) {
      expect(limiter.check(key, 1, MINUTE_MS).allowed).toBe(true);
      expect(limiter.check(key, 1, MINUTE_MS).allowed).toBe(false);
    }

    limiter.reset(first);
    expect(limiter.check(first, 1, MINUTE_MS).allowed).toBe(true);
    expect(limiter.check(second, 1, MINUTE_MS).allowed).toBe(false);

    limiter.reset();
    expect(limiter.check(second, 1, MINUTE_MS).allowed).toBe(true);
  });

  it("forgets expired hits so every window starts clean", () => {
    const clock = manualClock();
    const limiter = createRateLimiter(() => clock.now());
    const key = "UPLOAD:user:user_a";
    const windowMs = 1_000;

    for (let cycle = 0; cycle < 5; cycle += 1) {
      expect(limiter.check(key, 2, windowMs)).toEqual({
        allowed: true,
        retryAfterMs: 0,
        remaining: 1,
      });
      expect(limiter.check(key, 2, windowMs)).toEqual({
        allowed: true,
        retryAfterMs: 0,
        remaining: 0,
      });
      expect(limiter.check(key, 2, windowMs).allowed).toBe(false);
      clock.advance(windowMs);
    }
  });
});
