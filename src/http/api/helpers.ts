import type { Context } from "hono";
import { setCookie } from "hono/cookie";
import type { Config } from "../../config.js";
import { appError } from "../../domain/errors.js";
import type { AuthUser, LoadedSession } from "../../services/auth.service.js";
import { CSRF_COOKIE } from "../middleware/csrf.js";
import { SESSION_COOKIE } from "../middleware/session.js";

const DAY_SECONDS = 86_400;

function cookieOptions(config: Config): {
  httpOnly: true;
  sameSite: "Lax";
  path: "/";
  secure: boolean;
} {
  return {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    secure: config.cookieSecure,
  };
}

export function setSessionCookie(c: Context, config: Config, token: string): void {
  setCookie(c, SESSION_COOKIE, token, {
    ...cookieOptions(config),
    maxAge: config.sessionTtlDays * DAY_SECONDS,
  });
}

export function clearSessionCookie(c: Context, config: Config): void {
  setCookie(c, SESSION_COOKIE, "", { ...cookieOptions(config), maxAge: 0 });
}

export function setCsrfCookie(c: Context, config: Config, token: string): void {
  setCookie(c, CSRF_COOKIE, token, {
    ...cookieOptions(config),
    maxAge: config.sessionTtlDays * DAY_SECONDS,
  });
}

export function currentSession(c: Context): LoadedSession {
  const session = c.get("session");
  if (session === null) {
    throw appError("UNAUTHENTICATED");
  }
  return session;
}

export async function readJsonBody(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw appError("MALFORMED_REQUEST");
  }
}

export function toApiUser(user: AuthUser): {
  id: string;
  name: string;
  email: string;
  role: string;
  status: string;
  email_verified: boolean;
  kyc_status: string;
} {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role.toLowerCase(),
    status: user.status.toLowerCase(),
    email_verified: user.emailVerified,
    kyc_status: user.kycStatus.toLowerCase(),
  };
}

export function toProfileUser(user: AuthUser): ReturnType<typeof toApiUser> & {
  default_address: AuthUser["defaultAddress"];
} {
  return { ...toApiUser(user), default_address: user.defaultAddress };
}
