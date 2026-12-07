import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { appError } from "../../domain/errors.js";
import { CSRF_COOKIE } from "../middleware/csrf.js";

export function formToken(c: Context): string {
  return c.get("csrfToken") ?? c.get("session")?.csrfToken ?? getCookie(c, CSRF_COOKIE) ?? "";
}

export async function readForm(c: Context): Promise<Record<string, string | File>> {
  try {
    return await c.req.parseBody();
  } catch {
    throw appError("MALFORMED_REQUEST");
  }
}

export function formValue(body: Record<string, string | File>, key: string): string {
  const value = body[key];
  return typeof value === "string" ? value : "";
}
