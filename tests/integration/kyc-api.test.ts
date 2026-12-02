import { readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { kycSubmissions, users } from "../../src/db/schema.js";
import {
  type AuthSessionCookies,
  CSRF_COOKIE,
  createAdmin,
  createAuthSession,
  createKycSubmission,
  createTestHttpApp,
  createUnverifiedUser,
  createUser,
  fetchCsrf,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";

// M2-07 fixed HTTP contract (manager-defined), KYC endpoints:
// - POST /api/v1/kyc is Verified + CSRF, multipart. It accepts JPEG/PNG/PDF by magic bytes,
//   stores a random private filename, creates a PENDING submission, and returns exactly
//   { id, status: "pending", submitted_at }. Unverified -> 403 EMAIL_NOT_VERIFIED, duplicate
//   pending -> 409, invalid/fake/oversized -> 422, 21st per user/hour -> 429.
// - GET /api/v1/kyc is Auth and exposes only the owner status, the latest summary fields, and
//   no document data.
// - The admin list/detail/download/review endpoints are Admin with CSRF on the two review
//   POSTs. List views are snake_case, newest first, paginated (default 20, max 50), filter by
//   lowercase status, and never expose the document path. Detail adds document_url. Download
//   returns the exact stored bytes with the detected MIME and an attachment filename.
// - Only PENDING submissions can be approved or rejected; a non-pending review -> 409.
//
// Tests use the real app, real services, real temporary SQLite, real migrations, real
// sessions/CSRF/rate limiting, real file storage, and a controlled clock. Only the clock and
// the fresh rate limiter are injected. No domain, service, or database mock.

const TEN_MIB = 10 * 1024 * 1024;

const JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const PDF_BYTES = new TextEncoder().encode(
  "%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n",
);
const FAKE_BYTES = new TextEncoder().encode("plain text pretending to be an identity document");
const SVG_BYTES = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
const OVERSIZED_BYTES = new Uint8Array(TEN_MIB + 1);
OVERSIZED_BYTES.set(JPEG_BYTES, 0);

const KYC_VIEW_KEYS = [
  "document_mime",
  "full_name",
  "id",
  "id_number",
  "id_type",
  "rejection_reason",
  "reviewed_at",
  "reviewed_by",
  "status",
  "submitted_at",
  "user_id",
];

type KycSubmitResponse = {
  data: { id: string; status: string; submitted_at: number };
};

type KycOwnerResponse = {
  data: {
    status: string;
    latest_submission: {
      id: string;
      status: string;
      submitted_at: number;
      reviewed_at: number | null;
      rejection_reason: string | null;
    } | null;
  };
};

type KycView = {
  id: string;
  user_id: string;
  full_name: string;
  id_type: string;
  id_number: string;
  document_mime: string;
  status: string;
  rejection_reason: string | null;
  reviewed_by: string | null;
  reviewed_at: number | null;
  submitted_at: number;
};

type KycListResponse = {
  data: KycView[];
  page: number;
  limit: number;
  total: number;
};

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

let harness: TestHttpApp;

beforeEach(() => {
  harness = createTestHttpApp();
});

afterEach(() => {
  harness.cleanup();
});

function verifiedUser(h: TestHttpApp): UserRow {
  return createUser(h.client, { emailVerifiedAt: h.clock.now() });
}

function sessionFor(h: TestHttpApp, user: UserRow): AuthSessionCookies {
  return createAuthSession(h, user);
}

function adminSession(h: TestHttpApp): { admin: UserRow; session: AuthSessionCookies } {
  const admin = createAdmin(h.client, { emailVerifiedAt: h.clock.now() });
  return { admin, session: createAuthSession(h, admin) };
}

type KycFormOptions = {
  fullName?: string;
  idType?: string;
  idNumber?: string;
  filename?: string;
  mimeType?: string;
  bytes?: Uint8Array<ArrayBuffer>;
  omitFullName?: boolean;
  omitIdType?: boolean;
  omitIdNumber?: boolean;
  omitDocument?: boolean;
};

function makeKycForm(options: KycFormOptions = {}): FormData {
  const form = new FormData();
  if (options.omitFullName !== true) {
    form.set("full_name", options.fullName ?? "Karim Haddad");
  }
  if (options.omitIdType !== true) {
    form.set("id_type", options.idType ?? "CIN");
  }
  if (options.omitIdNumber !== true) {
    form.set("id_number", options.idNumber ?? "CIN-123456");
  }
  if (options.omitDocument !== true) {
    form.set(
      "document",
      new File([options.bytes ?? JPEG_BYTES], options.filename ?? "identite.jpg", {
        type: options.mimeType ?? "image/jpeg",
      }),
    );
  }
  return form;
}

async function submitKyc(
  h: TestHttpApp,
  session: AuthSessionCookies,
  form: FormData,
): Promise<Response> {
  return request(h.app, "/api/v1/kyc", {
    cookies: session.cookies,
    csrf: session.csrfToken,
    form,
  });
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

function expectKycView(view: KycView): void {
  expect(Object.keys(view).sort()).toEqual(KYC_VIEW_KEYS);
  expect(view.id).toEqual(expect.any(String));
  expect(view.user_id).toEqual(expect.any(String));
  expect(view.full_name).toEqual(expect.any(String));
  expect(view.id_type).toMatch(/^(CIN|PASSPORT)$/);
  expect(view.id_number).toEqual(expect.any(String));
  expect(view.document_mime).toMatch(/^(image\/jpeg|image\/png|application\/pdf)$/);
  expect(view.status).toMatch(/^(PENDING|APPROVED|REJECTED)$/);
  expect(typeof view.submitted_at).toBe("number");
  expect(view).not.toHaveProperty("document_path");
  expect(view).not.toHaveProperty("document_url");
}

async function submitPending(
  h: TestHttpApp,
  user: UserRow,
): Promise<{
  session: AuthSessionCookies;
  submission: KycSubmitResponse["data"];
}> {
  const session = sessionFor(h, user);
  const response = await submitKyc(h, session, makeKycForm());
  expect(response.status).toBe(201);
  const body = (await response.json()) as KycSubmitResponse;
  return { session, submission: body.data };
}

describe("POST /api/v1/kyc", () => {
  it("stores the document and returns exactly the pending submission summary", async () => {
    const user = verifiedUser(harness);
    const session = sessionFor(harness, user);
    const now = harness.clock.now();

    const response = await submitKyc(harness, session, makeKycForm());

    expect(response.status).toBe(201);
    const body = (await response.json()) as KycSubmitResponse;
    expect(body).toEqual({
      data: {
        id: expect.any(String),
        status: "pending",
        submitted_at: now,
      },
    });
    expect(Object.keys(body.data).sort()).toEqual(["id", "status", "submitted_at"]);

    const row = harness.client.db
      .select()
      .from(kycSubmissions)
      .where(eq(kycSubmissions.id, body.data.id))
      .get();
    expect(row).toBeDefined();
    expect(row?.status).toBe("PENDING");
    expect(row?.documentMime).toBe("image/jpeg");
    expect(row?.documentPath).toMatch(
      /^kyc\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$/,
    );
    expect(row?.documentPath).not.toContain("identite");

    const stored = readFileSync(path.join(harness.uploadDir, row?.documentPath ?? ""));
    expect(new Uint8Array(stored)).toEqual(JPEG_BYTES);

    const owned = harness.client.db.select().from(users).where(eq(users.id, user.id)).get();
    expect(owned?.kycStatus).toBe("PENDING");
  });

  it("accepts PNG and PDF documents by magic bytes", async () => {
    const user = verifiedUser(harness);
    const session = sessionFor(harness, user);

    const png = await submitKyc(
      harness,
      session,
      makeKycForm({ filename: "piece.png", mimeType: "image/png", bytes: PNG_BYTES }),
    );
    expect(png.status).toBe(201);

    if (png.status === 201) {
      const body = (await png.json()) as KycSubmitResponse;
      const row = harness.client.db
        .select()
        .from(kycSubmissions)
        .where(eq(kycSubmissions.id, body.data.id))
        .get();
      expect(row?.documentMime).toBe("image/png");
      expect(row?.documentPath).toMatch(/\.png$/);
    }

    const secondUser = verifiedUser(harness);
    const secondSession = sessionFor(harness, secondUser);
    const pdf = await submitKyc(
      harness,
      secondSession,
      makeKycForm({ filename: "piece.pdf", mimeType: "application/pdf", bytes: PDF_BYTES }),
    );
    expect(pdf.status).toBe(201);

    if (pdf.status === 201) {
      const body = (await pdf.json()) as KycSubmitResponse;
      const row = harness.client.db
        .select()
        .from(kycSubmissions)
        .where(eq(kycSubmissions.id, body.data.id))
        .get();
      expect(row?.documentMime).toBe("application/pdf");
      expect(row?.documentPath).toMatch(/\.pdf$/);
    }
  });

  it.each([
    ["missing full_name", { omitFullName: true }],
    ["missing id_type", { omitIdType: true }],
    ["missing id_number", { omitIdNumber: true }],
    ["missing document", { omitDocument: true }],
    ["short id_number", { idNumber: "AB" }],
    ["invalid id_type", { idType: "DRIVING_LICENSE" }],
    [
      "fake MIME bytes",
      { bytes: FAKE_BYTES, filename: "identite.pdf", mimeType: "application/pdf" },
    ],
    ["SVG bytes", { bytes: SVG_BYTES, filename: "identite.svg", mimeType: "image/svg+xml" }],
    ["empty document", { bytes: new Uint8Array(0) }],
    ["oversized document", { bytes: OVERSIZED_BYTES }],
  ])("rejects %s with 422 VALIDATION_ERROR", async (_label, options) => {
    const user = verifiedUser(harness);
    const session = sessionFor(harness, user);

    const response = await submitKyc(harness, session, makeKycForm(options));

    await expectError(response, 422, "VALIDATION_ERROR");
    expect(harness.client.db.select().from(kycSubmissions).all()).toHaveLength(0);
    expect(
      harness.client.db.select().from(users).where(eq(users.id, user.id)).get()?.kycStatus,
    ).toBe("NOT_SUBMITTED");
  });

  it("rejects an unverified account with 403 EMAIL_NOT_VERIFIED and stores nothing", async () => {
    const user = createUnverifiedUser(harness.client);
    const session = sessionFor(harness, user);

    const response = await submitKyc(harness, session, makeKycForm());

    await expectError(response, 403, "EMAIL_NOT_VERIFIED");
    expect(harness.client.db.select().from(kycSubmissions).all()).toHaveLength(0);
  });

  it("rejects a second submission while one is pending with 409 CONFLICT", async () => {
    const user = verifiedUser(harness);
    const { session } = await submitPending(harness, user);

    const duplicate = await submitKyc(harness, session, makeKycForm({ idNumber: "CIN-999999" }));

    await expectError(duplicate, 409, "CONFLICT");
    expect(harness.client.db.select().from(kycSubmissions).all()).toHaveLength(1);
  });

  it("allows a rejected user to resubmit and keeps the previous submission", async () => {
    const user = verifiedUser(harness);
    const { session, submission } = await submitPending(harness, user);
    const { admin, session: adminAuth } = adminSession(harness);

    const rejected = await request(harness.app, `/api/v1/admin/kyc/${submission.id}/reject`, {
      cookies: adminAuth.cookies,
      csrf: adminAuth.csrfToken,
      json: { reason: "Document illisible" },
    });
    expect(rejected.status).toBe(200);
    expect((await rejected.json()) as { data: KycView }).toMatchObject({
      data: { id: submission.id, status: "REJECTED", reviewed_by: admin.id },
    });

    const resubmitted = await submitKyc(harness, session, makeKycForm({ idNumber: "CIN-654321" }));
    expect(resubmitted.status).toBe(201);

    const rows = harness.client.db.select().from(kycSubmissions).all();
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.status === "REJECTED")).toHaveLength(1);
    expect(rows.filter((row) => row.status === "PENDING")).toHaveLength(1);
  });

  it("rate-limits the 21st submission per user per hour with 429 RATE_LIMITED", async () => {
    const user = verifiedUser(harness);
    const session = sessionFor(harness, user);

    const first = await submitKyc(harness, session, makeKycForm());
    expect(first.status).toBe(201);

    for (let attempt = 2; attempt <= 20; attempt += 1) {
      const duplicate = await submitKyc(harness, session, makeKycForm());
      await expectError(duplicate, 409, "CONFLICT");
    }

    const denied = await submitKyc(harness, session, makeKycForm());
    await expectError(denied, 429, "RATE_LIMITED");
    expect(denied.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(Number(denied.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
  });
});

describe("GET /api/v1/kyc", () => {
  it("returns the not-submitted status and no submission for a fresh account", async () => {
    const user = verifiedUser(harness);
    const session = sessionFor(harness, user);

    const response = await request(harness.app, "/api/v1/kyc", {
      cookies: session.cookies,
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: { status: "not_submitted", latest_submission: null },
    });
  });

  it("returns only the latest summary and no document data after a submission", async () => {
    const user = verifiedUser(harness);
    const { session, submission } = await submitPending(harness, user);

    const response = await request(harness.app, "/api/v1/kyc", {
      cookies: session.cookies,
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as KycOwnerResponse;
    expect(body.data.status).toBe("pending");
    expect(body.data.latest_submission).toEqual({
      id: submission.id,
      status: "pending",
      submitted_at: harness.clock.now(),
      reviewed_at: null,
      rejection_reason: null,
    });
    expect(Object.keys(body.data.latest_submission ?? {}).sort()).toEqual([
      "id",
      "rejection_reason",
      "reviewed_at",
      "status",
      "submitted_at",
    ]);
    expect(JSON.stringify(body)).not.toContain("document");
  });

  it("returns the rejection reason to the owner after a rejection", async () => {
    const user = verifiedUser(harness);
    const { session, submission } = await submitPending(harness, user);
    const { session: adminAuth } = adminSession(harness);

    const rejected = await request(harness.app, `/api/v1/admin/kyc/${submission.id}/reject`, {
      cookies: adminAuth.cookies,
      csrf: adminAuth.csrfToken,
      json: { reason: "Photo floue" },
    });
    expect(rejected.status).toBe(200);

    const response = await request(harness.app, "/api/v1/kyc", {
      cookies: session.cookies,
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as KycOwnerResponse;
    expect(body.data.status).toBe("rejected");
    expect(body.data.latest_submission).toMatchObject({
      id: submission.id,
      status: "rejected",
      rejection_reason: "Photo floue",
      reviewed_at: harness.clock.now(),
    });
  });
});

describe("GET /api/v1/admin/kyc", () => {
  function seed(h: TestHttpApp): {
    admin: UserRow;
    session: AuthSessionCookies;
    rows: ReturnType<typeof createKycSubmission>[];
  } {
    const admin = createAdmin(h.client, { emailVerifiedAt: h.clock.now() });
    const session = createAuthSession(h, admin);
    const now = h.clock.now();

    const firstUser = createUser(h.client, { kycStatus: "REJECTED" });
    const secondUser = createUser(h.client, { kycStatus: "APPROVED" });
    const thirdUser = createUser(h.client, { kycStatus: "PENDING" });

    const rows = [
      createKycSubmission(h.client, {
        user: firstUser,
        status: "REJECTED",
        rejectionReason: "Pièce expirée",
        reviewedBy: admin.id,
        reviewedAt: now - 3_000,
        createdAt: now - 3_000,
      }),
      createKycSubmission(h.client, {
        user: secondUser,
        status: "APPROVED",
        reviewedBy: admin.id,
        reviewedAt: now - 2_000,
        createdAt: now - 2_000,
      }),
      createKycSubmission(h.client, {
        user: thirdUser,
        status: "PENDING",
        createdAt: now - 1_000,
      }),
    ];

    return { admin, session, rows };
  }

  it("returns the paginated snake_case views newest first without the document path", async () => {
    const { session, rows } = seed(harness);

    const response = await request(harness.app, "/api/v1/admin/kyc", {
      cookies: session.cookies,
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as KycListResponse;
    expect(body.page).toBe(1);
    expect(body.limit).toBe(20);
    expect(body.total).toBe(3);
    expect(body.data.map((view) => view.id)).toEqual([rows[2]?.id, rows[1]?.id, rows[0]?.id]);

    for (const view of body.data) {
      expectKycView(view);
    }
    expect(JSON.stringify(body)).not.toContain("document_path");
    expect(JSON.stringify(body)).not.toContain("document_url");
  });

  it("filters by a lowercase status", async () => {
    const { session, rows } = seed(harness);

    const response = await request(harness.app, "/api/v1/admin/kyc?status=pending", {
      cookies: session.cookies,
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as KycListResponse;
    expect(body.total).toBe(1);
    expect(body.data).toHaveLength(1);
    expect(body.data[0]?.id).toBe(rows[2]?.id);
    expect(body.data[0]?.status).toBe("PENDING");
  });

  it("paginates with page and limit and keeps the total", async () => {
    const admin = createAdmin(harness.client, { emailVerifiedAt: harness.clock.now() });
    const session = createAuthSession(harness, admin);
    const now = harness.clock.now();
    const rows = Array.from({ length: 5 }, (_, index) =>
      createKycSubmission(harness.client, {
        user: createUser(harness.client),
        createdAt: now - (5 - index) * 1_000,
      }),
    );

    const response = await request(harness.app, "/api/v1/admin/kyc?page=2&limit=2", {
      cookies: session.cookies,
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as KycListResponse;
    expect(body.page).toBe(2);
    expect(body.limit).toBe(2);
    expect(body.total).toBe(5);
    expect(body.data).toHaveLength(2);
    expect(body.data.map((view) => view.id)).toEqual([rows[2]?.id, rows[1]?.id]);
  });

  it.each([
    ["page=0", "page=0"],
    ["negative page", "page=-1"],
    ["non-numeric page", "page=abc"],
    ["limit=0", "limit=0"],
    ["limit above 50", "limit=51"],
    ["unknown status", "status=unknown"],
    ["uppercase status", "status=PENDING"],
  ])("rejects an invalid query (%s) with 422 VALIDATION_ERROR", async (_label, query) => {
    const { session } = seed(harness);

    const response = await request(harness.app, `/api/v1/admin/kyc?${query}`, {
      cookies: session.cookies,
    });

    await expectError(response, 422, "VALIDATION_ERROR");
  });
});

describe("GET /api/v1/admin/kyc/:id", () => {
  it("returns the view with the exact document URL and no stored path", async () => {
    const { session } = adminSession(harness);
    const owner = createUser(harness.client, { kycStatus: "PENDING" });
    const row = createKycSubmission(harness.client, {
      user: owner,
      status: "PENDING",
      fullName: "Karim Haddad",
    });

    const response = await request(harness.app, `/api/v1/admin/kyc/${row.id}`, {
      cookies: session.cookies,
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: KycView & { document_url: string } };
    expect(Object.keys(body.data).sort()).toEqual([...KYC_VIEW_KEYS, "document_url"].sort());
    expect(body.data.document_url).toBe(`/api/v1/admin/kyc/${row.id}/document`);
    expect(body.data.document_mime).toBe("image/jpeg");
    expect(body.data.reviewed_by).toBeNull();
    expect(body.data.reviewed_at).toBeNull();
    expect(body.data.id).toBe(String(row.id));
  });

  it("returns 404 NOT_FOUND for a missing submission", async () => {
    const { session } = adminSession(harness);
    const owner = createUser(harness.client);
    const existing = createKycSubmission(harness.client, { user: owner });

    const control = await request(harness.app, `/api/v1/admin/kyc/${existing.id}`, {
      cookies: session.cookies,
    });
    expect(control.status).toBe(200);

    const response = await request(
      harness.app,
      `/api/v1/admin/kyc/${harness.crypto.randomUuid()}`,
      { cookies: session.cookies },
    );

    await expectError(response, 404, "NOT_FOUND");
  });
});

describe("GET /api/v1/admin/kyc/:id/document", () => {
  it("returns the exact bytes, detected MIME, and an attachment with the random stored filename", async () => {
    const user = verifiedUser(harness);
    const { submission } = await submitPending(harness, user);
    const { session } = adminSession(harness);

    const response = await request(harness.app, `/api/v1/admin/kyc/${submission.id}/document`, {
      cookies: session.cookies,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/jpeg");

    const disposition = response.headers.get("content-disposition");
    expect(disposition?.toLowerCase()).toContain("attachment");
    const filename = /filename="?([^";]+)"?/i.exec(disposition ?? "")?.[1];
    expect(filename).toBeDefined();
    expect(filename).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$/);
    expect(filename).not.toBe("identite.jpg");

    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(bytes).toEqual(JPEG_BYTES);
  });

  it("returns 403 FORBIDDEN to the owner and to another non-admin user", async () => {
    const owner = verifiedUser(harness);
    const { submission } = await submitPending(harness, owner);
    const another = verifiedUser(harness);
    const ownerSession = sessionFor(harness, owner);
    const anotherSession = sessionFor(harness, another);

    const asOwner = await request(harness.app, `/api/v1/admin/kyc/${submission.id}/document`, {
      cookies: ownerSession.cookies,
    });
    await expectError(asOwner, 403, "FORBIDDEN");

    const asAnother = await request(harness.app, `/api/v1/admin/kyc/${submission.id}/document`, {
      cookies: anotherSession.cookies,
    });
    await expectError(asAnother, 403, "FORBIDDEN");
  });

  it("returns 404 NOT_FOUND for a missing submission or a missing stored file", async () => {
    const { session } = adminSession(harness);
    const missingId = harness.crypto.randomUuid();

    const missingSubmission = await request(
      harness.app,
      `/api/v1/admin/kyc/${missingId}/document`,
      { cookies: session.cookies },
    );
    await expectError(missingSubmission, 404, "NOT_FOUND");

    const user = verifiedUser(harness);
    const { submission } = await submitPending(harness, user);
    const row = harness.client.db
      .select()
      .from(kycSubmissions)
      .where(eq(kycSubmissions.id, submission.id))
      .get();
    if (row !== undefined) {
      unlinkSync(path.join(harness.uploadDir, row.documentPath));
    }

    const missingFile = await request(harness.app, `/api/v1/admin/kyc/${submission.id}/document`, {
      cookies: session.cookies,
    });
    await expectError(missingFile, 404, "NOT_FOUND");
  });
});

describe("POST /api/v1/admin/kyc/:id/approve", () => {
  it("approves a pending submission, records the admin and clock, and updates the owner", async () => {
    const user = verifiedUser(harness);
    const { submission } = await submitPending(harness, user);
    const { admin, session } = adminSession(harness);

    const response = await request(harness.app, `/api/v1/admin/kyc/${submission.id}/approve`, {
      method: "POST",
      cookies: session.cookies,
      csrf: session.csrfToken,
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: KycView };
    expectKycView(body.data);
    expect(body.data).toMatchObject({
      id: submission.id,
      user_id: user.id,
      status: "APPROVED",
      reviewed_by: admin.id,
      reviewed_at: harness.clock.now(),
      rejection_reason: null,
    });

    expect(
      harness.client.db.select().from(users).where(eq(users.id, user.id)).get()?.kycStatus,
    ).toBe("APPROVED");

    const ownerSession = sessionFor(harness, user);
    const ownerStatus = await request(harness.app, "/api/v1/kyc", {
      cookies: ownerSession.cookies,
    });
    expect(((await ownerStatus.json()) as KycOwnerResponse).data.status).toBe("approved");
  });

  it("returns 409 CONFLICT for a non-pending submission", async () => {
    const user = verifiedUser(harness);
    const { submission } = await submitPending(harness, user);
    const { session } = adminSession(harness);

    const first = await request(harness.app, `/api/v1/admin/kyc/${submission.id}/approve`, {
      method: "POST",
      cookies: session.cookies,
      csrf: session.csrfToken,
    });
    expect(first.status).toBe(200);

    const second = await request(harness.app, `/api/v1/admin/kyc/${submission.id}/approve`, {
      method: "POST",
      cookies: session.cookies,
      csrf: session.csrfToken,
    });
    await expectError(second, 409, "CONFLICT");
  });

  it("returns 404 NOT_FOUND for a missing submission", async () => {
    const { session } = adminSession(harness);
    const owner = createUser(harness.client);
    const existing = createKycSubmission(harness.client, { user: owner });

    const control = await request(harness.app, `/api/v1/admin/kyc/${existing.id}/approve`, {
      method: "POST",
      cookies: session.cookies,
      csrf: session.csrfToken,
    });
    expect(control.status).toBe(200);

    const response = await request(
      harness.app,
      `/api/v1/admin/kyc/${harness.crypto.randomUuid()}/approve`,
      { method: "POST", cookies: session.cookies, csrf: session.csrfToken },
    );
    await expectError(response, 404, "NOT_FOUND");
  });
});

describe("POST /api/v1/admin/kyc/:id/reject", () => {
  it("rejects a pending submission with a trimmed reason and updates the owner status", async () => {
    const user = verifiedUser(harness);
    const { submission } = await submitPending(harness, user);
    const { admin, session } = adminSession(harness);

    const response = await request(harness.app, `/api/v1/admin/kyc/${submission.id}/reject`, {
      cookies: session.cookies,
      csrf: session.csrfToken,
      json: { reason: "  Document illisible  " },
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: KycView };
    expectKycView(body.data);
    expect(body.data).toMatchObject({
      id: submission.id,
      user_id: user.id,
      status: "REJECTED",
      rejection_reason: "Document illisible",
      reviewed_by: admin.id,
      reviewed_at: harness.clock.now(),
    });

    expect(
      harness.client.db.select().from(users).where(eq(users.id, user.id)).get()?.kycStatus,
    ).toBe("REJECTED");
  });

  it("rejects an empty, too short, or too long reason with 422 and keeps the submission pending", async () => {
    const user = verifiedUser(harness);
    const { submission } = await submitPending(harness, user);
    const { session } = adminSession(harness);

    for (const reason of ["", "ab", "x".repeat(501)]) {
      const response = await request(harness.app, `/api/v1/admin/kyc/${submission.id}/reject`, {
        cookies: session.cookies,
        csrf: session.csrfToken,
        json: { reason },
      });
      await expectError(response, 422, "VALIDATION_ERROR");
    }

    expect(
      harness.client.db
        .select()
        .from(kycSubmissions)
        .where(eq(kycSubmissions.id, submission.id))
        .get()?.status,
    ).toBe("PENDING");
  });

  it("rejects a missing reason and unreadable JSON with 422 and 400", async () => {
    const user = verifiedUser(harness);
    const { submission } = await submitPending(harness, user);
    const { session } = adminSession(harness);

    const missing = await request(harness.app, `/api/v1/admin/kyc/${submission.id}/reject`, {
      cookies: session.cookies,
      csrf: session.csrfToken,
      json: {},
    });
    await expectError(missing, 422, "VALIDATION_ERROR");

    const malformed = await request(harness.app, `/api/v1/admin/kyc/${submission.id}/reject`, {
      cookies: session.cookies,
      csrf: session.csrfToken,
      raw: "{",
    });
    await expectError(malformed, 400, "MALFORMED_REQUEST");
  });

  it("returns 409 CONFLICT after the submission has already been reviewed", async () => {
    const user = verifiedUser(harness);
    const { submission } = await submitPending(harness, user);
    const { session } = adminSession(harness);

    const first = await request(harness.app, `/api/v1/admin/kyc/${submission.id}/reject`, {
      cookies: session.cookies,
      csrf: session.csrfToken,
      json: { reason: "Document illisible" },
    });
    expect(first.status).toBe(200);

    const second = await request(harness.app, `/api/v1/admin/kyc/${submission.id}/reject`, {
      cookies: session.cookies,
      csrf: session.csrfToken,
      json: { reason: "Encore refusé" },
    });
    await expectError(second, 409, "CONFLICT");
  });

  it("returns 404 NOT_FOUND for a missing submission", async () => {
    const { session } = adminSession(harness);
    const owner = createUser(harness.client);
    const existing = createKycSubmission(harness.client, { user: owner });

    const control = await request(harness.app, `/api/v1/admin/kyc/${existing.id}/reject`, {
      cookies: session.cookies,
      csrf: session.csrfToken,
      json: { reason: "Document lisible" },
    });
    expect(control.status).toBe(200);

    const response = await request(
      harness.app,
      `/api/v1/admin/kyc/${harness.crypto.randomUuid()}/reject`,
      { cookies: session.cookies, csrf: session.csrfToken, json: { reason: "Document lisible" } },
    );
    await expectError(response, 404, "NOT_FOUND");
  });
});

describe("KYC auth gates", () => {
  it("returns 401 UNAUTHENTICATED for anonymous KYC reads and writes", async () => {
    const csrf = await fetchCsrf(harness.app);
    const cookies = { [CSRF_COOKIE]: csrf.token };

    const read = await request(harness.app, "/api/v1/kyc", { cookies });
    await expectError(read, 401, "UNAUTHENTICATED");

    const write = await submitAnonymous(harness, csrf.token);
    await expectError(write, 401, "UNAUTHENTICATED");
  });

  it("returns 401 UNAUTHENTICATED for the admin list, detail, document, approve, and reject routes", async () => {
    const csrf = await fetchCsrf(harness.app);
    const cookies = { [CSRF_COOKIE]: csrf.token };
    const id = harness.crypto.randomUuid();

    for (const routePath of [
      "/api/v1/admin/kyc",
      `/api/v1/admin/kyc/${id}`,
      `/api/v1/admin/kyc/${id}/document`,
    ]) {
      const response = await request(harness.app, routePath, { cookies });
      await expectError(response, 401, "UNAUTHENTICATED");
    }

    for (const action of ["approve", "reject"]) {
      const response = await request(harness.app, `/api/v1/admin/kyc/${id}/${action}`, {
        cookies,
        csrf: csrf.token,
        json: { reason: "Document lisible" },
      });
      await expectError(response, 401, "UNAUTHENTICATED");
    }
  });

  it("returns 403 FORBIDDEN to a buyer/seller on every admin KYC route", async () => {
    const user = verifiedUser(harness);
    const session = sessionFor(harness, user);
    const row = createKycSubmission(harness.client, { user });

    for (const routePath of [
      "/api/v1/admin/kyc",
      `/api/v1/admin/kyc/${row.id}`,
      `/api/v1/admin/kyc/${row.id}/document`,
    ]) {
      const response = await request(harness.app, routePath, { cookies: session.cookies });
      await expectError(response, 403, "FORBIDDEN");
    }

    for (const action of ["approve", "reject"]) {
      const response = await request(harness.app, `/api/v1/admin/kyc/${row.id}/${action}`, {
        cookies: session.cookies,
        csrf: session.csrfToken,
        json: { reason: "Document lisible" },
      });
      await expectError(response, 403, "FORBIDDEN");
    }
  });
});

async function submitAnonymous(h: TestHttpApp, csrfToken: string): Promise<Response> {
  return request(h.app, "/api/v1/kyc", {
    cookies: { [CSRF_COOKIE]: csrfToken },
    csrf: csrfToken,
    form: makeKycForm(),
  });
}
