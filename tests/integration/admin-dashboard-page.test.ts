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

// M10-01 admin dashboard PAGE preview contract (manager-pinned French copy;
// PLAN.md §11.3 /admin page map):
// - GET /admin renders four preview section headings in main: "Commandes
//   récentes", "KYC en attente", "Litiges ouverts", "Horloge de
//   démonstration", each with its footer link: "Toutes les commandes" ->
//   /admin/commandes, "Voir la file KYC" -> /admin/kyc, "Tous les litiges" ->
//   /admin/litiges, "Contrôles de démonstration" -> /admin/demo.
// - Empty lists render the pinned French empty states: "Aucune commande
//   récente." / "Aucune vérification en attente." / "Aucun litige ouvert.",
//   with no order-detail (/admin/commandes/<id>), KYC-detail
//   (/admin/kyc/<id>), or dispute (/litiges/<id>) links on the page.
//
// The seeded E2E harness can never be empty (it seeds many orders and open
// disputes and forbids the demo dataset), so the empty states are pinned
// here instead: real Hono app, real services, real temporary SQLite, real
// admin session. The only precondition is a factory admin on an otherwise
// empty database (no orders, disputes, or KYC submissions at all), proven
// with direct row counts before the page is trusted. No domain, service,
// or database mock.

let harness: TestHttpApp;
let adminSession: AuthSessionCookies;

beforeEach(() => {
  harness = createTestHttpApp({ env: { DEMO_MODE: "true" } });
  const admin = createAdmin(harness.client, { email: "dashboard-page-admin@example.com" });
  adminSession = createAuthSession(harness, admin);
});

afterEach(() => {
  harness.cleanup();
});

describe("GET /admin page preview sections", () => {
  it("renders the four headings, footer links, and French empty states on an empty database", async () => {
    expect(countRows(harness.client, "orders")).toBe(0);
    expect(countRows(harness.client, "disputes")).toBe(0);
    expect(countRows(harness.client, "kyc_submissions")).toBe(0);

    const response = await request(harness.app, "/admin", { cookies: adminSession.cookies });
    expect(response.status).toBe(200);
    const body = await response.text();

    for (const heading of [
      "Commandes récentes",
      "KYC en attente",
      "Litiges ouverts",
      "Horloge de démonstration",
    ]) {
      expect(body, heading).toContain(heading);
    }

    expect(body).toContain("Aucune commande récente.");
    expect(body).toContain("Aucune vérification en attente.");
    expect(body).toContain("Aucun litige ouvert.");

    for (const footer of [
      ["Toutes les commandes", "/admin/commandes"],
      ["Voir la file KYC", "/admin/kyc"],
      ["Tous les litiges", "/admin/litiges"],
      ["Contrôles de démonstration", "/admin/demo"],
    ] as const) {
      expect(body, footer[0]).toContain(footer[0]);
      expect(body, footer[1]).toContain(`href="${footer[1]}"`);
    }

    expect(body).not.toMatch(/href="\/admin\/commandes\/[^"]+"/);
    expect(body).not.toMatch(/href="\/admin\/kyc\/[^"]+"/);
    expect(body).not.toMatch(/href="\/litiges\/[^"]+"/);
  });
});
