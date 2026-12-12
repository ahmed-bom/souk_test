import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { notifications, users } from "../../src/db/schema.js";
import {
  type AuthSessionCookies,
  CSRF_COOKIE,
  createAdmin,
  createAuthSession,
  createKycUser,
  createSuspendedUser,
  createTestHttpApp,
  DAY_MS,
  fetchCsrf,
  getOutbox,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";

// M7-01 notification authorization contract (manager-pinned, PLAN.md §10.3;
// docs/API.md §1.4, §1.7, §10; docs/TESTING.md §5, §6.2):
// - GET /api/v1/notifications, POST /api/v1/notifications/:id/read, and
//   POST /api/v1/notifications/read-all are Auth-only: anonymous -> 401
//   UNAUTHENTICATED on all three.
// - A notification can be read only by its owner: another user's (including
//   an admin's) read attempt -> 403 FORBIDDEN with read_at unchanged; an
//   unknown id -> 404 NOT_FOUND.
// - Every POST requires the session-bound CSRF token: missing, wrong, or
//   another session's token -> 403 CSRF_INVALID with no read_at change.
// - Lists never contain another user's notifications.
// - Suspended and expired sessions behave as elsewhere: 401 UNAUTHENTICATED.
// - Notification and mirrored outbox text never contains passwords, password
//   hashes, session tokens, or CSRF tokens.
//
// Tests use the real Hono app, real services, real temporary SQLite, real
// sessions/CSRF, and the injected clock. Each notification precondition is
// generated through the real wallet topup action. No mocks.

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type NotificationRow = typeof notifications.$inferSelect;

let harness: TestHttpApp;
let owner: UserRow;
let other: UserRow;
let admin: UserRow;

beforeEach(() => {
  harness = createTestHttpApp();
  owner = createKycUser(harness.client, { email: "notif-authz-owner@example.com" });
  other = createKycUser(harness.client, { email: "notif-authz-other@example.com" });
  admin = createAdmin(harness.client, { email: "notif-authz-admin@example.com" });
});

afterEach(() => {
  harness.cleanup();
});

function sessionFor(user: UserRow): AuthSessionCookies {
  return createAuthSession(harness, user);
}

async function expectError(
  response: Response,
  status: number,
  code: string,
): Promise<ErrorEnvelope> {
  expect(response.status).toBe(status);
  const requestId = response.headers.get("x-request-id");
  expect(requestId).toMatch(UUID_RE);

  const body = (await response.json()) as ErrorEnvelope;
  expect(body.error.code).toBe(code);
  expect(body.error.request_id).toBe(requestId);
  expect(body.error.details).toEqual({});
  expect(typeof body.error.message).toBe("string");
  expect(body.error.message.length).toBeGreaterThan(0);
  return body;
}

function notificationRow(id: string): NotificationRow {
  const row = harness.client.db.select().from(notifications).where(eq(notifications.id, id)).get();
  if (row === undefined) {
    throw new Error(`expected notification ${id} to exist`);
  }
  return row;
}

function notificationsFor(userId: string): NotificationRow[] {
  return harness.client.db
    .select()
    .from(notifications)
    .where(eq(notifications.userId, userId))
    .orderBy(sql`rowid asc`)
    .all();
}

/** Generate one real notification for the user through the wallet topup API. */
async function generateNotification(
  user: UserRow,
  session: AuthSessionCookies = sessionFor(user),
): Promise<NotificationRow> {
  const response = await request(harness.app, "/api/v1/wallet/topup", {
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": harness.crypto.randomUuid() },
    json: { amount_mad: 1_000 },
  });
  expect(response.status).toBe(201);

  const rows = notificationsFor(user.id);
  const created = rows.at(-1);
  if (created === undefined) {
    throw new Error(
      `wallet topup for ${user.email} must create a notification, found ${rows.length}`,
    );
  }
  expect(created.readAt).toBeNull();
  return created;
}

async function postRead(
  notificationId: string,
  session: AuthSessionCookies,
  csrf: string | null = session.csrfToken,
): Promise<Response> {
  return request(harness.app, `/api/v1/notifications/${notificationId}/read`, {
    method: "POST",
    cookies: session.cookies,
    ...(csrf === null ? {} : { csrf }),
  });
}

async function postReadAll(
  session: AuthSessionCookies,
  csrf: string | null = session.csrfToken,
): Promise<Response> {
  return request(harness.app, "/api/v1/notifications/read-all", {
    method: "POST",
    cookies: session.cookies,
    ...(csrf === null ? {} : { csrf }),
  });
}

describe("notification endpoints authentication", () => {
  it("returns 401 UNAUTHENTICATED for anonymous requests on all three endpoints", async () => {
    const created = await generateNotification(owner);
    const csrf = await fetchCsrf(harness.app);
    const anonymousCookies = { [CSRF_COOKIE]: csrf.token };

    const list = await request(harness.app, "/api/v1/notifications");
    await expectError(list, 401, "UNAUTHENTICATED");

    const read = await request(harness.app, `/api/v1/notifications/${created.id}/read`, {
      method: "POST",
      cookies: anonymousCookies,
      csrf: csrf.token,
    });
    await expectError(read, 401, "UNAUTHENTICATED");

    const readAll = await request(harness.app, "/api/v1/notifications/read-all", {
      method: "POST",
      cookies: anonymousCookies,
      csrf: csrf.token,
    });
    await expectError(readAll, 401, "UNAUTHENTICATED");

    expect(notificationRow(created.id).readAt).toBeNull();
  });

  it("returns 401 UNAUTHENTICATED for suspended sessions on list and read", async () => {
    const suspended = createSuspendedUser(harness.client, {
      email: "notif-authz-suspended@example.com",
    });
    const session = sessionFor(suspended);

    await expectError(
      await request(harness.app, "/api/v1/notifications", { cookies: session.cookies }),
      401,
      "UNAUTHENTICATED",
    );
    await expectError(await postRead(harness.crypto.randomUuid(), session), 401, "UNAUTHENTICATED");
  });

  it("returns 401 UNAUTHENTICATED for an expired session on list", async () => {
    const session = sessionFor(other);
    harness.advanceClockMs(8 * DAY_MS);

    await expectError(
      await request(harness.app, "/api/v1/notifications", { cookies: session.cookies }),
      401,
      "UNAUTHENTICATED",
    );
  });
});

describe("notification ownership", () => {
  it("rejects another user's read with 403 FORBIDDEN and leaves read_at unchanged", async () => {
    const created = await generateNotification(owner);
    const otherSession = sessionFor(other);
    const adminSession = sessionFor(admin);

    await expectError(await postRead(created.id, otherSession), 403, "FORBIDDEN");
    expect(notificationRow(created.id).readAt).toBeNull();

    await expectError(await postRead(created.id, adminSession), 403, "FORBIDDEN");
    expect(notificationRow(created.id).readAt).toBeNull();
    expect(notificationRow(created.id).userId).toBe(owner.id);
    expect(notificationRow(created.id).type).toBe(created.type);

    // Control: the owner can read the same notification.
    const ownerSession = sessionFor(owner);
    const allowed = await postRead(created.id, ownerSession);
    expect(allowed.status).toBe(200);
    expect(notificationRow(created.id).readAt).toBe(harness.clock.now());
  });

  it("returns 404 NOT_FOUND for an unknown notification id", async () => {
    const session = sessionFor(owner);
    const unknownId = harness.crypto.randomUuid();

    await expectError(await postRead(unknownId, session), 404, "NOT_FOUND");

    // Control: a known id on the same route succeeds.
    const created = await generateNotification(owner);
    const allowed = await postRead(created.id, sessionFor(owner));
    expect(allowed.status).toBe(200);
  });

  it("never lists another user's notifications", async () => {
    const ownerNotification = await generateNotification(owner);
    const otherNotification = await generateNotification(other);

    const ownerList = await request(harness.app, "/api/v1/notifications", {
      cookies: sessionFor(owner).cookies,
    });
    expect(ownerList.status).toBe(200);
    const ownerBody = (await ownerList.json()) as {
      data: Array<{ id: string; user_id: string }>;
      total: number;
    };
    expect(ownerBody.total).toBe(1);
    expect(ownerBody.data.map((item) => item.id)).toEqual([ownerNotification.id]);
    expect(ownerBody.data.map((item) => item.user_id)).toEqual([owner.id]);

    const otherList = await request(harness.app, "/api/v1/notifications", {
      cookies: sessionFor(other).cookies,
    });
    expect(otherList.status).toBe(200);
    const otherBody = (await otherList.json()) as {
      data: Array<{ id: string; user_id: string }>;
      total: number;
    };
    expect(otherBody.total).toBe(1);
    expect(otherBody.data.map((item) => item.id)).toEqual([otherNotification.id]);
    expect(otherBody.data.map((item) => item.user_id)).toEqual([other.id]);

    const adminList = await request(harness.app, "/api/v1/notifications", {
      cookies: sessionFor(admin).cookies,
    });
    expect(adminList.status).toBe(200);
    const adminBody = (await adminList.json()) as { total: number };
    expect(adminBody.total).toBe(0);
  });
});

describe("notification CSRF enforcement", () => {
  it("rejects missing, wrong, and another session's CSRF on read with no state change", async () => {
    const created = await generateNotification(owner);
    const ownerSession = sessionFor(owner);
    const otherSession = sessionFor(other);

    for (const csrf of [null, "wrong-csrf-token-for-notifications", otherSession.csrfToken]) {
      await expectError(await postRead(created.id, ownerSession, csrf), 403, "CSRF_INVALID");
      expect(notificationRow(created.id).readAt).toBeNull();
    }

    const allowed = await postRead(created.id, ownerSession);
    expect(allowed.status).toBe(200);
    expect(notificationRow(created.id).readAt).toBe(harness.clock.now());
  });

  it("rejects bad CSRF on read-all and changes nothing", async () => {
    await generateNotification(owner);
    harness.advanceClockMs(1_000);
    await generateNotification(owner);
    const ownerSession = sessionFor(owner);
    const otherSession = sessionFor(other);
    const unreadBefore = notificationsFor(owner.id).map((row) => row.readAt);

    for (const csrf of [null, "wrong-csrf-token-for-notifications", otherSession.csrfToken]) {
      await expectError(await postReadAll(ownerSession, csrf), 403, "CSRF_INVALID");
      expect(notificationsFor(owner.id).map((row) => row.readAt)).toEqual(unreadBefore);
    }

    const allowed = await postReadAll(ownerSession);
    expect(allowed.status).toBe(200);
    expect(((await allowed.json()) as { data: { updated: number } }).data).toEqual({ updated: 2 });
    for (const row of notificationsFor(owner.id)) {
      expect(row.readAt).toBe(harness.clock.now());
    }
  });
});

describe("notification and outbox privacy", () => {
  it("leaks no password hash, session token, or CSRF token in notifications or mirrored outbox rows", async () => {
    const session = sessionFor(owner);
    await generateNotification(owner, session);
    harness.advanceClockMs(1_000);
    await generateNotification(owner, session);

    const ownerRow = harness.client.db.select().from(users).where(eq(users.id, owner.id)).get();
    if (ownerRow === undefined) {
      throw new Error("expected the owner row");
    }

    const rows = harness.client.db.select().from(notifications).all();
    expect(rows.length).toBeGreaterThanOrEqual(2);

    const forbidden = [ownerRow.passwordHash, session.sessionToken, session.csrfToken];
    for (const row of rows) {
      const text = `${row.title}\n${row.body}\n${row.link ?? ""}`;
      for (const secret of forbidden) {
        expect(text, `notification ${row.type} must not contain a secret`).not.toContain(secret);
      }
    }

    const mirrors = getOutbox(harness.client).filter((row) => row.tokenLink === null);
    expect(mirrors).toHaveLength(rows.length);
    for (const row of mirrors) {
      expect(row.toEmail).toBe(owner.email);
      const text = `${row.subject}\n${row.body}`;
      for (const secret of forbidden) {
        expect(text, "mirrored outbox text must not contain a secret").not.toContain(secret);
      }
    }
  });
});
