import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditLog, emailOutbox, sessions } from "../../src/db/schema.js";
import {
  type AuthSessionCookies,
  CSRF_COOKIE,
  countRows,
  createAdmin,
  createAuthSession,
  createKycUser,
  createSuspendedUser,
  createTestHttpApp,
  createUnverifiedUser,
  fetchCsrf,
  request,
  type TestHttpApp,
  UUID_RE,
} from "../helpers/index.js";

// M7-04 admin audit/outbox authz contract (manager-pinned, docs/API.md §11):
// - GET /api/v1/admin/audit and GET /api/v1/admin/outbox are Admin only.
//   Anonymous -> 401 UNAUTHENTICATED; authenticated non-admin (verified
//   buyer or unverified user) -> 403 FORBIDDEN; a suspended admin's session
//   is revoked on load, so the request is 401. No rows, counts, tokens, or
//   markers leak in any error body.
// - Admin is the positive control: both GETs return 200 with the seeded
//   rows (distinguishable from a leak because the admin legitimately sees
//   the marker token_link).
// - Read-only non-GET parity mirrors admin-ledger.routes.ts exactly
//   (app.all behind requireAuth + requireAdmin): admin POST/PATCH/DELETE
//   -> 404 NOT_FOUND; anonymous -> 401; authenticated non-admin -> 403.
//   Nothing mutates.
//
// Tests use the real app, real services, real temporary SQLite, real
// sessions/CSRF, and the injected clock. No domain, service, or database
// mock. Seeded rows are direct-insert preconditions carrying distinctive
// markers so leakage is detectable in every error body.

const AUDIT_PATH = "/api/v1/admin/audit";
const OUTBOX_PATH = "/api/v1/admin/outbox";
const PATHS = [AUDIT_PATH, OUTBOX_PATH] as const;

const AUDIT_KEYS = [
  "action",
  "actor_id",
  "created_at",
  "entity_id",
  "entity_type",
  "id",
  "ip",
  "metadata",
].sort();

const OUTBOX_KEYS = [
  "body",
  "created_at",
  "id",
  "read_at",
  "subject",
  "to_email",
  "token_link",
].sort();

const AUDIT_FIXTURE_ID = "audit-authz-secret-row";
const OUTBOX_FIXTURE_ID = "outbox-authz-secret-row";
const AUDIT_MARKER = "audit-secret-marker";
const OUTBOX_MARKER = "outbox-secret-marker";
const TOKEN_MARKER = "authz-secret-token";
const SEEDED_TOKEN_LINK = `https://souk.example/verifier?token=${TOKEN_MARKER}`;

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type Fixture = {
  adminSession: AuthSessionCookies;
  suspendedAdminSession: AuthSessionCookies;
  nonAdminSessions: Array<{ label: string; session: AuthSessionCookies }>;
};

let harness: TestHttpApp;
let fixture: Fixture;

beforeEach(() => {
  harness = createTestHttpApp();
  const now = harness.clock.now();

  const admin = createAdmin(harness.client, { email: "audit-outbox-authz-admin@example.com" });
  const verifiedBuyer = createKycUser(harness.client, {
    email: "audit-outbox-authz-buyer@example.com",
  });
  const unverified = createUnverifiedUser(harness.client, {
    email: "audit-outbox-authz-unverified@example.com",
  });
  const suspendedAdmin = createSuspendedUser(harness.client, {
    email: "audit-outbox-authz-suspended-admin@example.com",
    role: "ADMIN",
  });

  harness.client.db
    .insert(auditLog)
    .values({
      id: AUDIT_FIXTURE_ID,
      actorId: admin.id,
      action: "AUTHZ_SECRET_ACTION",
      entityType: "ORDER",
      entityId: "authz-secret-entity",
      metadataJson: JSON.stringify({ marker: AUDIT_MARKER }),
      ip: "203.0.113.99",
      createdAt: now - 1_000,
    })
    .run();

  harness.client.db
    .insert(emailOutbox)
    .values({
      id: OUTBOX_FIXTURE_ID,
      toEmail: "authz-recipient@example.com",
      subject: `Objet ${OUTBOX_MARKER}`,
      body: `Corps ${OUTBOX_MARKER} ne doit jamais fuiter.`,
      tokenLink: SEEDED_TOKEN_LINK,
      readAt: null,
      createdAt: now - 1_000,
    })
    .run();

  fixture = {
    adminSession: createAuthSession(harness, admin),
    suspendedAdminSession: createAuthSession(harness, suspendedAdmin),
    nonAdminSessions: [
      { label: "verified KYC-approved buyer", session: createAuthSession(harness, verifiedBuyer) },
      { label: "unverified user", session: createAuthSession(harness, unverified) },
    ],
  };
});

afterEach(() => {
  harness.cleanup();
});

async function expectError(
  response: Response,
  status: number,
  code: string,
  label?: string,
): Promise<ErrorEnvelope> {
  expect(response.status, label).toBe(status);
  const requestId = response.headers.get("x-request-id");
  expect(requestId, label).toMatch(UUID_RE);

  const body = (await response.json()) as ErrorEnvelope;
  expect(Object.keys(body), label).toEqual(["error"]);
  expect(Object.keys(body.error).sort(), label).toEqual([
    "code",
    "details",
    "message",
    "request_id",
  ]);
  expect(body.error.code, label).toBe(code);
  expect(typeof body.error.message, label).toBe("string");
  expect(body.error.message.length, label).toBeGreaterThan(0);
  expect(body.error.details, label).toEqual({});
  expect(body.error.request_id, label).toBe(requestId);
  expect(body, label).not.toHaveProperty("data");
  expect(body, label).not.toHaveProperty("total");

  const serialized = JSON.stringify(body);
  expect(serialized, label).not.toContain('"data"');
  expect(serialized, label).not.toContain('"total"');
  for (const marker of [
    AUDIT_FIXTURE_ID,
    OUTBOX_FIXTURE_ID,
    AUDIT_MARKER,
    OUTBOX_MARKER,
    TOKEN_MARKER,
  ]) {
    expect(serialized, label).not.toContain(marker);
  }
  return body;
}

function tableCounts(): { audit: number; outbox: number } {
  return {
    audit: countRows(harness.client, "audit_log"),
    outbox: countRows(harness.client, "email_outbox"),
  };
}

describe("admin audit/outbox read authorization", () => {
  it("returns 401 UNAUTHENTICATED to anonymous callers on both GETs without leaking rows", async () => {
    for (const path of PATHS) {
      await expectError(
        await request(harness.app, path),
        401,
        "UNAUTHENTICATED",
        `anon GET ${path}`,
      );
    }
  });

  it("returns 403 FORBIDDEN to verified-buyer and unverified non-admins on both GETs without leaking rows", async () => {
    for (const { label, session } of fixture.nonAdminSessions) {
      for (const path of PATHS) {
        await expectError(
          await request(harness.app, path, { cookies: session.cookies }),
          403,
          "FORBIDDEN",
          `${label} GET ${path}`,
        );
      }
    }
  });

  it("returns 401 for a suspended admin on both GETs after revoking the session", async () => {
    for (const path of PATHS) {
      await expectError(
        await request(harness.app, path, { cookies: fixture.suspendedAdminSession.cookies }),
        401,
        "UNAUTHENTICATED",
        `suspended admin GET ${path}`,
      );
    }
    const revoked = harness.client.db
      .select()
      .from(sessions)
      .where(
        eq(
          sessions.tokenHash,
          harness.crypto.sha256Hex(fixture.suspendedAdminSession.sessionToken),
        ),
      )
      .get();
    expect(revoked).toBeUndefined();
  });

  it("allows an admin as a positive control on both GETs, returning the seeded rows with exact shapes", async () => {
    const auditResponse = await request(harness.app, AUDIT_PATH, {
      cookies: fixture.adminSession.cookies,
    });
    expect(auditResponse.status).toBe(200);
    const auditBody = (await auditResponse.json()) as {
      data: Array<Record<string, unknown>>;
      page: number;
      limit: number;
      total: number;
    };
    expect(Object.keys(auditBody).sort()).toEqual(["data", "limit", "page", "total"]);
    expect(auditBody).toMatchObject({ page: 1, limit: 20, total: 1 });
    expect(auditBody.data).toHaveLength(1);
    const auditItem = auditBody.data[0] as Record<string, unknown>;
    expect(Object.keys(auditItem).sort()).toEqual(AUDIT_KEYS);
    expect(auditItem).toMatchObject({
      id: AUDIT_FIXTURE_ID,
      action: "AUTHZ_SECRET_ACTION",
      entity_type: "ORDER",
      entity_id: "authz-secret-entity",
      metadata: { marker: AUDIT_MARKER },
      ip: "203.0.113.99",
    });

    const outboxResponse = await request(harness.app, OUTBOX_PATH, {
      cookies: fixture.adminSession.cookies,
    });
    expect(outboxResponse.status).toBe(200);
    const outboxBody = (await outboxResponse.json()) as {
      data: Array<Record<string, unknown>>;
      page: number;
      limit: number;
      total: number;
    };
    expect(Object.keys(outboxBody).sort()).toEqual(["data", "limit", "page", "total"]);
    expect(outboxBody).toMatchObject({ page: 1, limit: 20, total: 1 });
    expect(outboxBody.data).toHaveLength(1);
    const outboxItem = outboxBody.data[0] as Record<string, unknown>;
    expect(Object.keys(outboxItem).sort()).toEqual(OUTBOX_KEYS);
    expect(outboxItem).toMatchObject({
      id: OUTBOX_FIXTURE_ID,
      to_email: "authz-recipient@example.com",
      token_link: SEEDED_TOKEN_LINK,
      read_at: null,
    });
    expect(String(outboxItem.subject)).toContain(OUTBOX_MARKER);
    expect(String(outboxItem.body)).toContain(OUTBOX_MARKER);
  });
});

describe("admin audit/outbox read-only enforcement", () => {
  it("mirrors the admin-ledger non-GET parity on both paths and mutates nothing", async () => {
    const before = tableCounts();
    expect(before).toEqual({ audit: 1, outbox: 1 });
    const anonymousCsrf = await fetchCsrf(harness.app);
    const nonAdmin = fixture.nonAdminSessions[0] as { label: string; session: AuthSessionCookies };

    for (const path of PATHS) {
      for (const method of ["POST", "PATCH", "DELETE"]) {
        await expectError(
          await request(harness.app, path, {
            method,
            cookies: fixture.adminSession.cookies,
            csrf: fixture.adminSession.csrfToken,
            json: {},
          }),
          404,
          "NOT_FOUND",
          `admin ${method} ${path}`,
        );

        await expectError(
          await request(harness.app, path, {
            method,
            cookies: nonAdmin.session.cookies,
            csrf: nonAdmin.session.csrfToken,
            json: {},
          }),
          403,
          "FORBIDDEN",
          `non-admin ${method} ${path}`,
        );

        await expectError(
          await request(harness.app, path, {
            method,
            cookies: { [CSRF_COOKIE]: anonymousCsrf.token },
            csrf: anonymousCsrf.token,
            json: {},
          }),
          401,
          "UNAUTHENTICATED",
          `anon ${method} ${path}`,
        );
      }
    }

    expect(tableCounts()).toEqual(before);
  });
});
