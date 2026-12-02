import { randomUUID } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import type { Config } from "../../config.js";
import { appError } from "../../domain/errors.js";
import type { RateLimiter } from "../../lib/rate-limit.js";
import { toHttpError } from "./error-handler.js";

export type RateLimitScope = "ip" | "email" | "user";

export type RateLimitRule = {
  scope: RateLimitScope;
  limit: number;
  windowMs: number;
};

export type RateLimitAction =
  | "LOGIN"
  | "REGISTER"
  | "FORGOT_PASSWORD"
  | "VERIFY_RESET_TOKEN"
  | "OFFER_CREATE"
  | "BUY_NOW"
  | "WALLET_CONVERSION"
  | "UPLOAD"
  | "DEMO_CONTROL";

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

export const RATE_LIMITS: Record<RateLimitAction, readonly RateLimitRule[]> = {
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
};

type RateLimitMiddlewareOptions = {
  action: RateLimitAction;
  limiter: RateLimiter;
  config: Config;
};

type NodeEnv = {
  incoming?: {
    socket?: {
      remoteAddress?: string;
    };
  };
};

function directAddress(c: Context): string {
  const env = c.env as NodeEnv | undefined;
  return env?.incoming?.socket?.remoteAddress ?? "unknown";
}

function clientIp(c: Context, config: Config): string {
  if (config.trustProxy) {
    const forwarded = c.req.header("x-forwarded-for");
    if (forwarded !== undefined) {
      const first = forwarded
        .split(",")
        .map((entry) => entry.trim())
        .find((entry) => entry !== "");
      if (first !== undefined) {
        return first;
      }
    }
  }
  return directAddress(c);
}

function normalizeEmail(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const email = value.trim().toLowerCase();
  return email === "" ? undefined : email;
}

function emailFromJson(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) {
    return undefined;
  }
  return normalizeEmail((body as { email?: unknown }).email);
}

async function emailFromRequest(c: Context): Promise<string | undefined> {
  const contentType = c.req.header("content-type");
  if (contentType === undefined) {
    return undefined;
  }

  const mediaType = contentType.split(";")[0]?.trim().toLowerCase();
  try {
    if (mediaType === "application/json" || mediaType?.endsWith("+json")) {
      return emailFromJson(await c.req.json());
    }
    if (mediaType === "application/x-www-form-urlencoded" || mediaType === "multipart/form-data") {
      const body = await c.req.parseBody();
      return normalizeEmail(body.email);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function rateLimited(c: Context, retryAfterMs: number): Response {
  const requestId = c.get("requestId") ?? randomUUID();
  c.header("X-Request-ID", requestId);
  c.header("Retry-After", String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
  const mapped = toHttpError(appError("RATE_LIMITED"), requestId);
  return c.json(mapped.body, 429);
}

export function rateLimitMiddleware({
  action,
  limiter,
  config,
}: RateLimitMiddlewareOptions): MiddlewareHandler {
  return async (c, next) => {
    const rules = RATE_LIMITS[action];
    const needsEmail = rules.some((rule) => rule.scope === "email");
    const email = needsEmail ? await emailFromRequest(c) : undefined;
    const ip = clientIp(c, config);
    const userId = c.get("user")?.id;
    let retryAfterMs = 0;

    for (const rule of rules) {
      const value = rule.scope === "email" ? email : rule.scope === "user" ? (userId ?? ip) : ip;
      if (value === undefined) {
        continue;
      }

      const result = limiter.check(`${action}:${rule.scope}:${value}`, rule.limit, rule.windowMs);
      if (!result.allowed) {
        retryAfterMs = Math.max(retryAfterMs, result.retryAfterMs);
      }
    }

    if (retryAfterMs > 0) {
      return rateLimited(c, retryAfterMs);
    }

    await next();
  };
}
