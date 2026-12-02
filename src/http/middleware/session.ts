import type { MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import type { AuthService, AuthUser, LoadedSession } from "../../services/auth.service.js";

export const SESSION_COOKIE = "souk_session";

declare module "hono" {
  interface ContextVariableMap {
    session: LoadedSession | null;
    user: AuthUser | null;
  }
}

export function sessionMiddleware(auth: AuthService): MiddlewareHandler {
  return async (c, next) => {
    const token = getCookie(c, SESSION_COOKIE);
    const session = token === undefined ? null : auth.loadSession(token);
    c.set("session", session);
    c.set("user", session?.user ?? null);
    await next();
  };
}
