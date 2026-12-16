import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { appError } from "../../domain/errors.js";
import type { NotificationService } from "../../services/notification.service.js";
import type { WalletService } from "../../services/wallet.service.js";
import type { NavCounts, WalletPill } from "../../views/layout.js";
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

/** AM-only header wallet pill for a signed-in user; undefined when anonymous. */
export function walletPillFor(
  wallet: WalletService | undefined,
  userId: string | null | undefined,
): WalletPill | undefined {
  if (wallet === undefined || userId === null || userId === undefined) {
    return undefined;
  }
  return { amMinor: wallet.getSummary(userId).am_available };
}

/** True unread total via the notifications pagination count (limit 1). */
export function notificationUnreadFor(
  notifications: NotificationService | undefined,
  userId: string | null | undefined,
): number | undefined {
  if (notifications === undefined || userId === null || userId === undefined) {
    return undefined;
  }
  return notifications.list(userId, { unread: true, page: 1, limit: 1 }).total;
}

export function navCountsFor(
  notifications: NotificationService | undefined,
  userId: string | null | undefined,
): NavCounts | undefined {
  const unread = notificationUnreadFor(notifications, userId);
  return unread === undefined ? undefined : { notifications: unread };
}
