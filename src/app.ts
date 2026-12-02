import { randomUUID } from "node:crypto";
import type { Context } from "hono";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Config } from "./config.js";
import type { DbClient } from "./db/client.js";
import { appError } from "./domain/errors.js";
import { toHttpError } from "./http/middleware/error-handler.js";
import { createLogger } from "./lib/logger.js";

const CONTENT_SECURITY_POLICY =
  "default-src 'self'; base-uri 'self'; connect-src 'self'; font-src 'self'; " +
  "form-action 'self'; frame-ancestors 'none'; img-src 'self' data:; object-src 'none'; " +
  "script-src 'self'; style-src 'self'";

const SECURITY_HEADERS = {
  "Content-Security-Policy": CONTENT_SECURITY_POLICY,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Frame-Options": "DENY",
} as const;

const HSTS = "max-age=31536000; includeSubDomains";

declare module "hono" {
  interface ContextVariableMap {
    requestId: string;
  }
}

export type CreateAppOptions = {
  config: Config;
  client: DbClient;
  realNow?: () => number;
};

function applyResponseHeaders(c: Context, config: Config, requestId: string): void {
  c.header("X-Request-ID", requestId);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    c.header(name, value);
  }
  if (config.nodeEnv === "production") {
    c.header("Strict-Transport-Security", HSTS);
  }
}

export function createApp({ config, client }: CreateAppOptions): Hono {
  const app = new Hono();
  const logger = createLogger(config);

  app.use("*", async (c, next) => {
    const requestId = randomUUID();
    c.set("requestId", requestId);
    applyResponseHeaders(c, config, requestId);

    const startedAt = Date.now();
    await next();

    logger.info("request", {
      request_id: requestId,
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      duration_ms: Date.now() - startedAt,
    });
  });

  app.get("/healthz", (c) => c.json({ status: "ok" }));

  app.get("/readyz", (c) => {
    try {
      client.sqlite.prepare("SELECT 1").get();
      return c.json({ status: "ready" });
    } catch (error) {
      const mapped = toHttpError(error, c.get("requestId"));
      return c.json(mapped.body, 503);
    }
  });

  app.notFound((c) => {
    const requestId = c.get("requestId");
    applyResponseHeaders(c, config, requestId);
    const mapped = toHttpError(appError("NOT_FOUND"), requestId);
    return c.json(mapped.body, mapped.status as ContentfulStatusCode);
  });

  app.onError((error, c) => {
    const requestId = c.get("requestId") ?? randomUUID();
    applyResponseHeaders(c, config, requestId);
    const mapped = toHttpError(error, requestId);
    return c.json(mapped.body, mapped.status as ContentfulStatusCode);
  });

  return app;
}
