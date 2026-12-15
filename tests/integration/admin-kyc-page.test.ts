import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AuthSessionCookies,
  countRows,
  createAdmin,
  createAuthSession,
  createTestHttpApp,
  request,
  type TestHttpApp,
} from "../helpers/index.js";

// M10-02 admin KYC queue PAGE contract, empty state (manager-pinned):
// - GET /admin/kyc on an empty database renders the French empty state
//   "Aucune vérification d'identité pour ce filtre." and its `.table-wrap`
//   still carries tabindex="0" (unconditionally, rows or empty — the M9-06
//   seller precedent; the populated state is pinned in
//   tests/e2e/admin-kyc.spec.ts).
//
// Justification for the integration layer: the shared E2E database can
// never be empty for every statut — the harness seeds submissions and
// parallel specs keep creating pending/approved/rejected ones — so the
// empty-queue wrap cannot be produced there. Pinned here instead: real
// Hono app, real services, real temporary SQLite, real admin session. The
// only precondition is a factory admin on an otherwise empty database
// (zero KYC submissions, proven with a direct row count). No domain,
// service, or database mock.

let harness: TestHttpApp;
let adminSession: AuthSessionCookies;

beforeEach(() => {
  harness = createTestHttpApp({ env: { DEMO_MODE: "true" } });
  const admin = createAdmin(harness.client, { email: "kyc-page-admin@example.com" });
  adminSession = createAuthSession(harness, admin);
});

afterEach(() => {
  harness.cleanup();
});

describe("GET /admin/kyc page (empty queue)", () => {
  it("renders the French empty state with a keyboard-focusable table-wrap", async () => {
    expect(countRows(harness.client, "kyc_submissions")).toBe(0);

    const response = await request(harness.app, "/admin/kyc", { cookies: adminSession.cookies });
    expect(response.status).toBe(200);
    const body = await response.text();

    // Hono JSX escapes the apostrophe as &#39; in the raw HTML.
    expect(body).toContain("Vérifications d");
    expect(body).toContain("Aucune vérification d");
    expect(body).toContain("identité pour ce filtre.");

    // P3 added the sk-table-wrap token alongside table-wrap, so the class
    // attribute may carry additional tokens. Equal strength: the div must
    // still carry the exact `table-wrap` class token (checked by splitting
    // the class attribute, not by substring) and tabindex="0" below.
    const wrapTag = /<div[^>]*class="[^"]*\btable-wrap\b[^"]*"[^>]*>/.exec(body)?.[0] ?? "";
    const wrapClasses = (/class="([^"]*)"/.exec(wrapTag)?.[1] ?? "").split(/\s+/).filter(Boolean);
    expect(wrapClasses, "empty queue table-wrap class token").toContain("table-wrap");
    expect(wrapTag, "empty queue table-wrap tag").toContain('tabindex="0"');
  });
});
