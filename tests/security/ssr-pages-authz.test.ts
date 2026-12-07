import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  emailOutbox,
  emailTokens,
  kycSubmissions,
  ledgerTransactions,
  sessions,
  users,
} from "../../src/db/schema.js";
import {
  CSRF_COOKIE,
  createAdmin,
  createAuthSession,
  createKycSubmission,
  createSuspendedUser,
  createTestHttpApp,
  createUnverifiedUser,
  createUser,
  fetchCsrf,
  request,
  type TestHttpApp,
  type UserRow,
} from "../helpers/index.js";

// M2-09 fixed security contract for the SSR pages (manager-defined):
// - Anonymous visitors are redirected (303) from /kyc, /admin/kyc, and /admin/kyc/:id.
// - Authenticated non-admins get a 403 HTML error page on every admin KYC page/action,
//   without leaking queue rows or submission details.
// - Every SSR form POST requires the CSRF token (missing, mismatched, or cross-origin all
//   fail with 403 CSRF_INVALID) and leaves no side effects.
// - Unverified users cannot submit KYC from the page even if they forge the form.
// - Verification and reset flows enforce single use and revoke sessions on reset.
// - The registration success page exposes the verification link only when DEMO_MODE=true.
// - A user's /kyc page never shows another user's submission data.
//
// Tests use the real app, real services, real temporary SQLite, real sessions/CSRF/rate
// limiting, and real file storage. No domain, service, or database mock.

const VALID_PASSWORD = "Secret123";
const NEW_PASSWORD = "Nouveau456";
const OTHER_PASSWORD = "AutreMot789";
const DAY_MS = 86_400_000;

const JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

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

async function expectCsrfError(response: Response): Promise<ErrorEnvelope> {
  expect(response.status).toBe(403);
  const body = (await response.json()) as ErrorEnvelope;
  expect(body.error.code).toBe("CSRF_INVALID");
  expect(body.error.message).toBe("Jeton CSRF invalide.");
  expect(body.error.details).toEqual({});
  return body;
}

async function anonymousCsrf(
  h: TestHttpApp,
): Promise<{ token: string; cookies: Record<string, string> }> {
  const csrf = await fetchCsrf(h.app);
  return { token: csrf.token, cookies: { [CSRF_COOKIE]: csrf.token } };
}

function kycForm(csrfToken?: string): FormData {
  const form = new FormData();
  if (csrfToken !== undefined) {
    form.set("csrf_token", csrfToken);
  }
  form.set("full_name", "Karim Haddad");
  form.set("id_type", "CIN");
  form.set("id_number", "CIN-123456");
  form.set("document", new File([JPEG_BYTES], "identite.jpg", { type: "image/jpeg" }));
  return form;
}

function getUserByEmail(h: TestHttpApp, email: string): UserRow {
  const row = h.client.db.select().from(users).where(eq(users.email, email)).get();
  if (row === undefined) {
    throw new Error(`Expected user ${email} in the database`);
  }
  return row;
}

function countSessions(h: TestHttpApp): number {
  return h.client.db.select().from(sessions).all().length;
}

function sessionExists(h: TestHttpApp, token: string): boolean {
  return (
    h.client.db
      .select()
      .from(sessions)
      .where(eq(sessions.tokenHash, h.crypto.sha256Hex(token)))
      .get() !== undefined
  );
}

function outboxCount(h: TestHttpApp, email: string): number {
  return h.client.db.select().from(emailOutbox).where(eq(emailOutbox.toEmail, email)).all().length;
}

function outboxTokenLink(h: TestHttpApp, email: string): string {
  const row = h.client.sqlite
    .prepare("SELECT token_link FROM email_outbox WHERE to_email = ? ORDER BY rowid DESC LIMIT 1")
    .get(email) as { token_link: string | null } | undefined;
  if (row?.token_link === null || row?.token_link === undefined) {
    throw new Error(`Expected a token link in the outbox for ${email}`);
  }
  return row.token_link;
}

function tokenFromLink(link: string): string {
  const token = new URL(link, "http://localhost").searchParams.get("token");
  if (token === null || token === "") {
    throw new Error(`Expected a token in ${link}`);
  }
  return token;
}

function tokenUsedAt(h: TestHttpApp, token: string): number | null {
  const row = h.client.sqlite
    .prepare("SELECT used_at FROM email_tokens WHERE token_hash = ?")
    .get(h.crypto.hashToken(token)) as { used_at: number | null } | undefined;
  if (row === undefined) {
    throw new Error("Expected an email token row");
  }
  return row.used_at;
}

function storedDocumentFiles(h: TestHttpApp): string[] {
  if (!existsSync(h.uploadDir)) {
    return [];
  }
  const entries = readdirSync(h.uploadDir, { recursive: true }) as string[];
  return entries.filter((entry) => /\.(jpg|jpeg|png|pdf)$/i.test(entry));
}

type RegistrationResult = {
  email: string;
  csrf: { token: string; cookies: Record<string, string> };
  response: Response;
  body: string;
};

async function registerThroughPage(
  h: TestHttpApp,
  options: { name?: string; email: string } = { email: "karim-page@example.com" },
): Promise<RegistrationResult> {
  const csrf = await anonymousCsrf(h);
  const response = await request(h.app, "/inscription", {
    cookies: csrf.cookies,
    urlencoded: {
      csrf_token: csrf.token,
      name: options.name ?? "Karim Haddad",
      email: options.email,
      password: VALID_PASSWORD,
    },
  });
  return { email: options.email, csrf, response, body: await response.text() };
}

describe("SSR page authorization", () => {
  it("redirects anonymous visitors from protected pages to the login page", async () => {
    const owner = createUser(harness.client);
    const submission = createKycSubmission(harness.client, { user: owner, status: "PENDING" });
    const csrf = await anonymousCsrf(harness);

    for (const routePath of ["/kyc", "/admin/kyc", `/admin/kyc/${submission.id}`]) {
      const response = await request(harness.app, routePath, { cookies: csrf.cookies });
      expect(response.status, routePath).toBe(303);
      expect(response.headers.get("location"), routePath).toBe("/connexion");
      expect(await response.text(), routePath).toBe("");
    }

    const anonymousKyc = await request(harness.app, "/kyc", {
      cookies: csrf.cookies,
      form: kycForm(csrf.token),
    });
    expect(anonymousKyc.status).toBe(303);
    expect(anonymousKyc.headers.get("location")).toBe("/connexion");

    for (const action of ["approuver", "rejeter"]) {
      const response = await request(harness.app, `/admin/kyc/${submission.id}/${action}`, {
        cookies: csrf.cookies,
        urlencoded: { csrf_token: csrf.token, reason: "Motif valide" },
      });
      expect(response.status, action).toBe(303);
      expect(response.headers.get("location"), action).toBe("/connexion");
    }

    expect(harness.client.db.select().from(kycSubmissions).all()).toHaveLength(1);
    expect(
      harness.client.db
        .select()
        .from(kycSubmissions)
        .where(eq(kycSubmissions.id, submission.id))
        .get()?.status,
    ).toBe("PENDING");
  });

  it("gives a non-admin an HTML 403 on admin KYC pages without leaking submission data", async () => {
    const owner = createUser(harness.client, {
      email: "secret-owner@example.com",
      name: "Proprietaire Secret",
    });
    const submission = createKycSubmission(harness.client, {
      user: owner,
      fullName: "Titulaire Secret",
      idNumber: "SECRET-123",
      status: "PENDING",
    });
    const intruder = createUser(harness.client, { email: "intruder@example.com" });
    const intruderSession = createAuthSession(harness, intruder);

    for (const routePath of ["/admin/kyc", `/admin/kyc/${submission.id}`]) {
      const response = await request(harness.app, routePath, {
        cookies: intruderSession.cookies,
      });
      expect(response.status, routePath).toBe(403);
      expect(response.headers.get("content-type"), routePath).toContain("text/html");
      const body = await response.text();
      expect(body, routePath).toContain("Accès refusé");

      for (const secret of [
        owner.email,
        owner.name,
        submission.id,
        submission.fullName,
        submission.idNumber,
        "Vérifications d'identité",
      ]) {
        expect(body, `${routePath} must not leak ${secret}`).not.toContain(secret);
      }
    }

    const admin = createAdmin(harness.client, { emailVerifiedAt: harness.clock.now() });
    const adminSession = createAuthSession(harness, admin);
    const queue = await request(harness.app, "/admin/kyc", { cookies: adminSession.cookies });
    expect(queue.status).toBe(200);
    const queueBody = await queue.text();
    expect(queueBody).toContain(owner.email);
    expect(queueBody).toContain(submission.fullName);

    const detail = await request(harness.app, `/admin/kyc/${submission.id}`, {
      cookies: adminSession.cookies,
    });
    expect(detail.status).toBe(200);
    const detailBody = await detail.text();
    expect(detailBody).toContain(submission.idNumber);
  });

  it("rejects non-admin SSR approve and reject actions without changing the submission", async () => {
    const owner = createUser(harness.client, { kycStatus: "PENDING" });
    const submission = createKycSubmission(harness.client, { user: owner, status: "PENDING" });
    const intruder = createUser(harness.client, { email: "review-intruder@example.com" });
    const intruderSession = createAuthSession(harness, intruder);

    for (const action of ["approuver", "rejeter"]) {
      const response = await request(harness.app, `/admin/kyc/${submission.id}/${action}`, {
        cookies: intruderSession.cookies,
        urlencoded: { csrf_token: intruderSession.csrfToken, reason: "Motif valide" },
      });
      expect(response.status, action).toBe(403);
      expect(response.headers.get("content-type"), action).toContain("text/html");
      expect(await response.text(), action).toContain("Accès refusé");
    }

    const row = harness.client.db
      .select()
      .from(kycSubmissions)
      .where(eq(kycSubmissions.id, submission.id))
      .get();
    expect(row?.status).toBe("PENDING");
    expect(row?.reviewedBy).toBeNull();
    expect(row?.rejectionReason).toBeNull();
    expect(
      harness.client.db.select().from(users).where(eq(users.id, owner.id)).get()?.kycStatus,
    ).toBe("PENDING");
  });

  it("lets an admin approve and reject submissions through the SSR forms", async () => {
    const admin = createAdmin(harness.client, { emailVerifiedAt: harness.clock.now() });
    const adminSession = createAuthSession(harness, admin);
    const approvedOwner = createUser(harness.client, { kycStatus: "PENDING" });
    const approvedSubmission = createKycSubmission(harness.client, {
      user: approvedOwner,
      status: "PENDING",
    });
    const rejectedOwner = createUser(harness.client, { kycStatus: "PENDING" });
    const rejectedSubmission = createKycSubmission(harness.client, {
      user: rejectedOwner,
      status: "PENDING",
    });

    const approve = await request(harness.app, `/admin/kyc/${approvedSubmission.id}/approuver`, {
      cookies: adminSession.cookies,
      urlencoded: { csrf_token: adminSession.csrfToken },
    });
    expect(approve.status).toBe(303);
    expect(approve.headers.get("location")).toBe("/admin/kyc");

    const reject = await request(harness.app, `/admin/kyc/${rejectedSubmission.id}/rejeter`, {
      cookies: adminSession.cookies,
      urlencoded: { csrf_token: adminSession.csrfToken, reason: "Document illisible" },
    });
    expect(reject.status).toBe(303);
    expect(reject.headers.get("location")).toBe("/admin/kyc");

    const approvedRow = harness.client.db
      .select()
      .from(kycSubmissions)
      .where(eq(kycSubmissions.id, approvedSubmission.id))
      .get();
    expect(approvedRow?.status).toBe("APPROVED");
    expect(approvedRow?.reviewedBy).toBe(admin.id);
    expect(
      harness.client.db.select().from(users).where(eq(users.id, approvedOwner.id)).get()?.kycStatus,
    ).toBe("APPROVED");

    const rejectedRow = harness.client.db
      .select()
      .from(kycSubmissions)
      .where(eq(kycSubmissions.id, rejectedSubmission.id))
      .get();
    expect(rejectedRow?.status).toBe("REJECTED");
    expect(rejectedRow?.rejectionReason).toBe("Document illisible");
    expect(rejectedRow?.reviewedBy).toBe(admin.id);
    expect(
      harness.client.db.select().from(users).where(eq(users.id, rejectedOwner.id)).get()?.kycStatus,
    ).toBe("REJECTED");
  });

  it("redirects suspended and expired sessions away from SSR pages and deletes them", async () => {
    const suspended = createSuspendedUser(harness.client, { email: "suspended-page@example.com" });
    const suspendedSession = createAuthSession(harness, suspended);
    expect(sessionExists(harness, suspendedSession.sessionToken)).toBe(true);

    const suspendedResponse = await request(harness.app, "/kyc", {
      cookies: suspendedSession.cookies,
    });
    expect(suspendedResponse.status).toBe(303);
    expect(suspendedResponse.headers.get("location")).toBe("/connexion");
    expect(sessionExists(harness, suspendedSession.sessionToken)).toBe(false);

    const expired = createUser(harness.client, { email: "expired-page@example.com" });
    const expiredSession = createAuthSession(harness, expired);
    harness.advanceClockMs(8 * DAY_MS);

    const expiredResponse = await request(harness.app, "/kyc", {
      cookies: expiredSession.cookies,
    });
    expect(expiredResponse.status).toBe(303);
    expect(expiredResponse.headers.get("location")).toBe("/connexion");
    expect(sessionExists(harness, expiredSession.sessionToken)).toBe(false);
  });
});

describe("SSR page CSRF protection", () => {
  it("rejects anonymous form POSTs without a CSRF token and persists nothing", async () => {
    const csrf = await anonymousCsrf(harness);
    const cases = [
      {
        path: "/inscription",
        fields: {
          name: "Karim Haddad",
          email: "csrf-register@example.com",
          password: VALID_PASSWORD,
        },
      },
      { path: "/connexion", fields: { email: "csrf-login@example.com", password: VALID_PASSWORD } },
      { path: "/mot-de-passe-oublie", fields: { email: "csrf-forgot@example.com" } },
      { path: "/verifier", fields: { token: "csrf-verification-token" } },
      { path: "/reinitialiser", fields: { token: "csrf-reset-token", password: NEW_PASSWORD } },
    ];

    for (const testCase of cases) {
      const response = await request(harness.app, testCase.path, {
        cookies: csrf.cookies,
        urlencoded: testCase.fields,
      });
      await expectCsrfError(response);
    }

    expect(harness.client.db.select().from(users).all()).toHaveLength(0);
    expect(countSessions(harness)).toBe(0);
    expect(harness.client.db.select().from(emailOutbox).all()).toHaveLength(0);
    expect(harness.client.db.select().from(emailTokens).all()).toHaveLength(0);
    expect(harness.client.db.select().from(kycSubmissions).all()).toHaveLength(0);
  });

  it("rejects a mismatched token and a cross-origin form even with a valid token", async () => {
    const csrf = await anonymousCsrf(harness);
    const fields = {
      name: "Karim Haddad",
      email: "csrf-origin@example.com",
      password: VALID_PASSWORD,
    };

    const mismatched = await request(harness.app, "/inscription", {
      cookies: csrf.cookies,
      urlencoded: { csrf_token: harness.crypto.randomCsrfToken(), ...fields },
    });
    await expectCsrfError(mismatched);

    const crossOrigin = await request(harness.app, "/inscription", {
      cookies: csrf.cookies,
      origin: "http://evil.example",
      urlencoded: { csrf_token: csrf.token, ...fields },
    });
    await expectCsrfError(crossOrigin);

    expect(harness.client.db.select().from(users).all()).toHaveLength(0);
  });

  it("rejects KYC and admin review POSTs without a CSRF token", async () => {
    const owner = createUser(harness.client);
    const ownerSession = createAuthSession(harness, owner);

    const kyc = await request(harness.app, "/kyc", {
      cookies: ownerSession.cookies,
      form: kycForm(),
    });
    await expectCsrfError(kyc);
    expect(harness.client.db.select().from(kycSubmissions).all()).toHaveLength(0);
    expect(storedDocumentFiles(harness)).toHaveLength(0);
    expect(
      harness.client.db.select().from(users).where(eq(users.id, owner.id)).get()?.kycStatus,
    ).toBe("NOT_SUBMITTED");

    const admin = createAdmin(harness.client, { emailVerifiedAt: harness.clock.now() });
    const adminSession = createAuthSession(harness, admin);
    const pendingOwner = createUser(harness.client, { kycStatus: "PENDING" });
    const submission = createKycSubmission(harness.client, {
      user: pendingOwner,
      status: "PENDING",
    });

    for (const action of ["approuver", "rejeter"]) {
      const response = await request(harness.app, `/admin/kyc/${submission.id}/${action}`, {
        cookies: adminSession.cookies,
        urlencoded: { reason: "Motif valide" },
      });
      await expectCsrfError(response);
    }

    const row = harness.client.db
      .select()
      .from(kycSubmissions)
      .where(eq(kycSubmissions.id, submission.id))
      .get();
    expect(row?.status).toBe("PENDING");
    expect(row?.reviewedBy).toBeNull();
  });
});

describe("SSR KYC page authorization", () => {
  it("hides the KYC form from unverified users and refuses a forced submission", async () => {
    const user = createUnverifiedUser(harness.client, { email: "unverified-page@example.com" });
    const session = createAuthSession(harness, user);

    const page = await request(harness.app, "/kyc", { cookies: session.cookies });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Veuillez vérifier votre adresse e-mail");
    expect(html).not.toContain('name="document"');
    expect(html).not.toContain('action="/kyc"');

    const response = await request(harness.app, "/kyc", {
      cookies: session.cookies,
      form: kycForm(session.csrfToken),
    });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("Veuillez vérifier votre adresse e-mail");
    expect(harness.client.db.select().from(kycSubmissions).all()).toHaveLength(0);
    expect(
      harness.client.db.select().from(users).where(eq(users.id, user.id)).get()?.kycStatus,
    ).toBe("NOT_SUBMITTED");
    expect(storedDocumentFiles(harness)).toHaveLength(0);
  });

  it("accepts a verified user's multipart KYC submission through the page", async () => {
    const user = createUser(harness.client, { email: "verified-page@example.com" });
    const session = createAuthSession(harness, user);

    const page = await request(harness.app, "/kyc", { cookies: session.cookies });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('name="document"');

    const response = await request(harness.app, "/kyc", {
      cookies: session.cookies,
      form: kycForm(session.csrfToken),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("En attente");

    const rows = harness.client.db.select().from(kycSubmissions).all();
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (row === undefined) {
      throw new Error("Expected one KYC submission");
    }
    expect(row.status).toBe("PENDING");
    expect(row.userId).toBe(user.id);
    expect(existsSync(path.join(harness.uploadDir, row.documentPath))).toBe(true);
    expect(
      harness.client.db.select().from(users).where(eq(users.id, user.id)).get()?.kycStatus,
    ).toBe("PENDING");
  });

  it("shows only the current user's KYC status and never another user's submission", async () => {
    const first = createUser(harness.client, { email: "first-status@example.com" });
    const firstSession = createAuthSession(harness, first);
    const second = createUser(harness.client, {
      email: "second-status@example.com",
      kycStatus: "REJECTED",
    });
    const secondSubmission = createKycSubmission(harness.client, {
      user: second,
      status: "REJECTED",
      fullName: "Second Titulaire",
      idNumber: "SECOND-999",
      rejectionReason: "Motif confidentiel unique",
    });

    const firstPage = await request(harness.app, "/kyc", { cookies: firstSession.cookies });
    expect(firstPage.status).toBe(200);
    const firstBody = await firstPage.text();
    expect(firstBody).toContain("pas encore envoyé de pièce");
    for (const secret of [
      secondSubmission.id,
      secondSubmission.fullName,
      secondSubmission.idNumber,
      "Motif confidentiel unique",
    ]) {
      expect(firstBody).not.toContain(secret);
    }

    const secondSession = createAuthSession(harness, second);
    const secondPage = await request(harness.app, "/kyc", { cookies: secondSession.cookies });
    expect(secondPage.status).toBe(200);
    const secondBody = await secondPage.text();
    expect(secondBody).toContain("Motif confidentiel unique");
    expect(secondBody).toContain("refusée");
  });
});

describe("SSR verification and reset pages", () => {
  it("rejects missing CSRF, verifies the address once, and rejects replay", async () => {
    const registration = await registerThroughPage(harness, {
      email: "verify-page@example.com",
      name: "Verifie Moi",
    });
    expect(registration.response.status).toBe(200);
    const token = tokenFromLink(outboxTokenLink(harness, registration.email));
    expect(getUserByEmail(harness, registration.email).emailVerifiedAt).toBeNull();
    expect(tokenUsedAt(harness, token)).toBeNull();

    const missing = await request(harness.app, "/verifier", {
      cookies: registration.csrf.cookies,
      urlencoded: { token },
    });
    await expectCsrfError(missing);
    expect(getUserByEmail(harness, registration.email).emailVerifiedAt).toBeNull();
    expect(tokenUsedAt(harness, token)).toBeNull();

    const verified = await request(harness.app, "/verifier", {
      cookies: registration.csrf.cookies,
      urlencoded: { csrf_token: registration.csrf.token, token },
    });
    expect(verified.status).toBe(200);
    expect(await verified.text()).toContain("Votre adresse e-mail est maintenant vérifiée.");
    expect(getUserByEmail(harness, registration.email).emailVerifiedAt).not.toBeNull();
    expect(tokenUsedAt(harness, token)).not.toBeNull();
    expect(harness.client.db.select().from(ledgerTransactions).all()).toHaveLength(1);

    const replay = await request(harness.app, "/verifier", {
      cookies: registration.csrf.cookies,
      urlencoded: { csrf_token: registration.csrf.token, token },
    });
    expect(replay.status).toBe(422);
    expect(await replay.text()).toContain("invalide ou a expiré");
    expect(harness.client.db.select().from(ledgerTransactions).all()).toHaveLength(1);
  });

  it("exposes the verification link only when DEMO_MODE is true", async () => {
    const demo = await registerThroughPage(harness, { email: "demo-link@example.com" });
    expect(demo.response.status).toBe(200);
    expect(demo.body).toContain("/verifier?token=");
    expect(demo.body).toContain("Mode démonstration");
    expect(outboxCount(harness, demo.email)).toBe(1);

    const nonDemo = createTestHttpApp({ env: { DEMO_MODE: "false" } });
    try {
      const result = await registerThroughPage(nonDemo, {
        email: "no-demo-link@example.com",
      });
      expect(result.response.status).toBe(200);
      expect(result.body).not.toContain("/verifier?token=");
      expect(result.body).not.toContain("Mode démonstration");
      expect(outboxTokenLink(nonDemo, result.email)).toContain("/verifier?token=");
      expect(getUserByEmail(nonDemo, result.email).emailVerifiedAt).toBeNull();
    } finally {
      nonDemo.cleanup();
    }
  });

  it("protects forgot and reset with CSRF and resets the password once", async () => {
    const user = createUser(harness.client, {
      email: "reset-page@example.com",
      passwordHash: harness.crypto.hashPassword(VALID_PASSWORD),
    });
    const session = createAuthSession(harness, user);
    const originalHash = getUserByEmail(harness, user.email).passwordHash;
    expect(sessionExists(harness, session.sessionToken)).toBe(true);
    const csrf = await anonymousCsrf(harness);

    const forgotMissing = await request(harness.app, "/mot-de-passe-oublie", {
      cookies: csrf.cookies,
      urlencoded: { email: user.email },
    });
    await expectCsrfError(forgotMissing);
    expect(outboxCount(harness, user.email)).toBe(0);

    const forgot = await request(harness.app, "/mot-de-passe-oublie", {
      cookies: csrf.cookies,
      urlencoded: { csrf_token: csrf.token, email: user.email },
    });
    expect(forgot.status).toBe(200);
    expect(await forgot.text()).toContain("Si un compte correspond à cette adresse");
    expect(outboxCount(harness, user.email)).toBe(1);
    const token = tokenFromLink(outboxTokenLink(harness, user.email));

    const resetMissing = await request(harness.app, "/reinitialiser", {
      cookies: csrf.cookies,
      urlencoded: { token, password: NEW_PASSWORD },
    });
    await expectCsrfError(resetMissing);
    expect(getUserByEmail(harness, user.email).passwordHash).toBe(originalHash);
    expect(tokenUsedAt(harness, token)).toBeNull();

    const reset = await request(harness.app, "/reinitialiser", {
      cookies: csrf.cookies,
      urlencoded: { csrf_token: csrf.token, token, password: NEW_PASSWORD },
    });
    expect(reset.status).toBe(200);
    expect(await reset.text()).toContain("Votre mot de passe a été modifié");
    const updatedHash = getUserByEmail(harness, user.email).passwordHash;
    expect(harness.crypto.verifyPassword(NEW_PASSWORD, updatedHash)).toBe(true);
    expect(harness.crypto.verifyPassword(VALID_PASSWORD, updatedHash)).toBe(false);
    expect(tokenUsedAt(harness, token)).not.toBeNull();
    expect(countSessions(harness)).toBe(0);

    const replay = await request(harness.app, "/reinitialiser", {
      cookies: csrf.cookies,
      urlencoded: { csrf_token: csrf.token, token, password: OTHER_PASSWORD },
    });
    expect(replay.status).toBe(422);
    expect(
      harness.crypto.verifyPassword(NEW_PASSWORD, getUserByEmail(harness, user.email).passwordHash),
    ).toBe(true);
  });
});
