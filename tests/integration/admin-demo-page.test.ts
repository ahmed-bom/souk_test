import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AuthSessionCookies,
  createAdmin,
  createAuthSession,
  createTestHttpApp,
  request,
  type TestHttpApp,
} from "../helpers/index.js";

// M10-07 demo controls page contract, demo-mode-off surface (manager-pinned;
// TASKS.md M10-07 acceptance "Hidden when demo mode is off", closing the
// M10-01 demo-off dashboard decision that was shipped unpinned):
// - DEMO_MODE=false: GET /admin/demo is 404 and POST /admin/demo/avancer is
//   404 (both routes unregistered). The /admin dashboard still renders 200
//   for an admin but without the "Horloge de démonstration" section, without
//   any /admin/demo link, and without the demo banner.
// - DEMO_MODE=true (control case): GET /admin/demo as admin is 200 with the
//   simulated date and every pinned control, and GET /admin shows the demo
//   clock section linking to /admin/demo, so the demo-off absences above are
//   discriminating rather than vacuous.
//
// Already pinned elsewhere and not duplicated in intent: the generic
// demo-off route surface (GET/POST demo page routes, panel/banner absence on
// home, login, and authenticated pages) lives in
// tests/integration/demo-pages.test.ts, and the demo-on dashboard sections
// in tests/integration/admin-dashboard-page.test.ts. The GET/POST 404s are
// re-pinned here only as manager-pinned parts of the demo-off dashboard
// surface; the genuinely new pins are the /admin dashboard hiding.
//
// Real Hono app, real services, real temporary SQLite, real admin session
// and CSRF. No domain, service, or database mock.

describe("demo controls page with DEMO_MODE=false", () => {
  let harness: TestHttpApp;
  let adminSession: AuthSessionCookies;

  beforeEach(() => {
    harness = createTestHttpApp({ env: { DEMO_MODE: "false" } });
    expect(harness.config.demoMode).toBe(false);
    const admin = createAdmin(harness.client, {
      email: "admin-demo-page-off-admin@example.com",
    });
    adminSession = createAuthSession(harness, admin);
  });

  afterEach(() => {
    harness.cleanup();
  });

  it("GET /admin/demo is 404 and POST /admin/demo/avancer is 404", async () => {
    const getResponse = await request(harness.app, "/admin/demo", {
      cookies: adminSession.cookies,
    });
    expect(getResponse.status).toBe(404);

    const postResponse = await request(harness.app, "/admin/demo/avancer", {
      method: "POST",
      cookies: adminSession.cookies,
      csrf: adminSession.csrfToken,
      headers: { "Idempotency-Key": "11111111-1111-4111-8111-111111111111" },
      urlencoded: { csrf_token: adminSession.csrfToken, unit: "hours", amount: "1" },
    });
    expect(postResponse.status).toBe(404);
  });

  it("GET /admin renders 200 without the demo clock section, demo link, or banner", async () => {
    const response = await request(harness.app, "/admin", { cookies: adminSession.cookies });
    expect(response.status).toBe(200);
    const body = await response.text();

    // Positive control: this is the real admin dashboard, not an error page.
    expect(body).toContain("Administration");
    expect(body).toContain("Commandes récentes");

    expect(body).not.toContain("Horloge de démonstration");
    expect(body).not.toContain("Contrôles de démonstration");
    expect(body).not.toContain('href="/admin/demo"');
    expect(body).not.toContain("toutes les sommes affichées sont fictives");
    expect(body).not.toContain("Date simulée");
  });
});

describe("demo controls page with DEMO_MODE=true (control case)", () => {
  let harness: TestHttpApp;
  let adminSession: AuthSessionCookies;

  beforeEach(() => {
    harness = createTestHttpApp({ env: { DEMO_MODE: "true" } });
    expect(harness.config.demoMode).toBe(true);
    const admin = createAdmin(harness.client, {
      email: "admin-demo-page-on-admin@example.com",
    });
    adminSession = createAuthSession(harness, admin);
  });

  afterEach(() => {
    harness.cleanup();
  });

  it("GET /admin/demo as admin is 200 with the simulated date and every control", async () => {
    const response = await request(harness.app, "/admin/demo", {
      cookies: adminSession.cookies,
    });
    expect(response.status).toBe(200);
    const body = await response.text();

    expect(body).toContain("Date simulée");
    expect(body).toContain("Avancer d'1 heure");
    expect(body).toContain("Avancer d'1 jour");
    expect(body).toContain("Avancer de 7 jours");
    expect(body).toContain("Réinitialiser l'horloge");
    expect(body).toContain("Réinitialiser la démo");
    expect(body).toContain('action="/admin/demo/avancer"');
  });

  it("GET /admin shows the demo clock section linking to /admin/demo", async () => {
    const response = await request(harness.app, "/admin", { cookies: adminSession.cookies });
    expect(response.status).toBe(200);
    const body = await response.text();

    expect(body).toContain("Horloge de démonstration");
    expect(body).toContain('href="/admin/demo"');
    expect(body).toContain("Date simulée");
  });
});
