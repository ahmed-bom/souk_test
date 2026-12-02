import type { Context, MiddlewareHandler } from "hono";
import { appError } from "../../domain/errors.js";
import type { AuthUser } from "../../services/auth.service.js";

function authenticatedUser(c: Context): AuthUser {
  const user = c.get("user");
  if (user === null) {
    throw appError("UNAUTHENTICATED");
  }
  return user;
}

export function requireAuth(): MiddlewareHandler {
  return async (c, next) => {
    authenticatedUser(c);
    await next();
  };
}

export function requireVerifiedEmail(): MiddlewareHandler {
  return async (c, next) => {
    const user = authenticatedUser(c);
    if (!user.emailVerified) {
      throw appError("EMAIL_NOT_VERIFIED");
    }
    await next();
  };
}

export function requireAdmin(): MiddlewareHandler {
  return async (c, next) => {
    const user = authenticatedUser(c);
    if (user.role !== "ADMIN") {
      throw appError("FORBIDDEN");
    }
    await next();
  };
}

export function currentUser(c: Context): AuthUser {
  return authenticatedUser(c);
}
