import type { Context, MiddlewareHandler } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Config } from "../../config.js";
import { appError } from "../../domain/errors.js";
import type { Crypto } from "../../lib/crypto.js";
import { toHttpError } from "./error-handler.js";

export const CSRF_COOKIE = "csrf";
export const CSRF_HEADER = "X-CSRF-Token";
export const CSRF_FIELD = "csrf_token";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const FORM_MEDIA_TYPES = new Set(["application/x-www-form-urlencoded", "multipart/form-data"]);
const DAY_SECONDS = 86_400;

declare module "hono" {
  interface ContextVariableMap {
    csrfToken: string;
  }
}

type CsrfMiddlewareOptions = {
  config: Config;
  crypto: Crypto;
};

function cookieOptions(config: Config): {
  httpOnly: true;
  sameSite: "Lax";
  path: "/";
  secure: boolean;
  maxAge: number;
} {
  return {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    secure: config.cookieSecure,
    maxAge: config.sessionTtlDays * DAY_SECONDS,
  };
}

function isAllowedOrigin(origin: string, baseUrl: string): boolean {
  try {
    return new URL(origin).origin === new URL(baseUrl).origin;
  } catch {
    return false;
  }
}

function isFormMediaType(contentType: string): boolean {
  const mediaType = contentType.split(";")[0]?.trim().toLowerCase();
  return mediaType !== undefined && FORM_MEDIA_TYPES.has(mediaType);
}

async function formToken(c: Context): Promise<string | undefined> {
  const contentType = c.req.header("content-type");
  if (contentType === undefined || !isFormMediaType(contentType)) {
    return undefined;
  }

  try {
    const body = await c.req.parseBody();
    const token = body[CSRF_FIELD];
    return typeof token === "string" ? token : undefined;
  } catch {
    return undefined;
  }
}

function reject(c: Context, crypto: Crypto): Response {
  const requestId = c.get("requestId") ?? crypto.randomUuid();
  const mapped = toHttpError(appError("CSRF_INVALID"), requestId);
  c.header("X-Request-ID", requestId);
  return c.json(mapped.body, mapped.status as ContentfulStatusCode);
}

export function csrfMiddleware({ config, crypto }: CsrfMiddlewareOptions): MiddlewareHandler {
  return async (c, next) => {
    if (SAFE_METHODS.has(c.req.method)) {
      const session = c.get("session") ?? null;
      const existing = getCookie(c, CSRF_COOKIE);
      const token =
        session?.csrfToken ??
        (existing === undefined || existing === "" ? crypto.randomCsrfToken() : existing);

      setCookie(c, CSRF_COOKIE, token, cookieOptions(config));
      c.set("csrfToken", token);
      await next();
      return;
    }

    const origin = c.req.header("origin");
    if (origin !== undefined && !isAllowedOrigin(origin, config.baseUrl)) {
      return reject(c, crypto);
    }

    const submitted = c.req.header(CSRF_HEADER) ?? (await formToken(c));
    if (submitted === undefined || submitted === "") {
      return reject(c, crypto);
    }

    const cookie = getCookie(c, CSRF_COOKIE);
    if (cookie === undefined || cookie === "") {
      return reject(c, crypto);
    }

    const session = c.get("session") ?? null;
    if (
      !crypto.timingSafeEqual(submitted, cookie) ||
      (session !== null && !crypto.timingSafeEqual(submitted, session.csrfToken))
    ) {
      return reject(c, crypto);
    }

    await next();
  };
}
