import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AuthSessionCookies,
  CSRF_COOKIE,
  createAdmin,
  createAuthSession,
  createTestHttpApp,
  createUser,
  fetchCsrf,
  findSetCookie,
  request,
  SESSION_COOKIE,
  type TestHttpApp,
} from "../helpers/index.js";

// M7-08 demo/admin page contract at HTTP level (manager-pinned, PLAN.md
// §11.3/§12, docs/API.md §12). The browser flows live in
// tests/e2e/admin.spec.ts and tests/e2e/demo.spec.ts; this file pins the
// demo-mode on/off surface of the page routes with no browser:
// - DEMO_MODE=false: GET / and /connexion carry neither the one-click panel
//   ("Comptes de démonstration") nor the simulated-date banner, and neither
//   does an authenticated page (/kyc, /commandes); GET /admin/demo as admin
//   is 404, the demo page routes (GET + the three POST controls) are
//   unregistered, and POST /demo/login/:accountKey is 404.
// - DEMO_MODE=true: GET / (anon) shows the panel with a POST form per fixed
//   account key; GET /admin/demo anon redirects to /connexion, admin gets
//   200 with "Date simulée"; POST /demo/login/karim for a seeded Karim
//   issues a session and 303s to /, an unknown key is 404, and a suspended
//   demo account redirects to /connexion.
//
// Real Hono app, real services, real temporary SQLite, real sessions and
// CSRF. No mocks.

const DEMO_ACCOUNT_KEYS = [
  "admin",
  "amina",
  "youssef",
  "salma",
  "karim",
  "fatima",
  "mehdi",
  "nadia",
] as const;

describe("demo pages with DEMO_MODE=false", () => {
  let harness: TestHttpApp;

  beforeEach(() => {
    harness = createTestHttpApp({ env: { DEMO_MODE: "false" } });
  });

  afterEach(() => {
    harness.cleanup();
  });

  it("home and login pages show neither the panel nor the simulated date", async () => {
    for (const path of ["/", "/connexion"]) {
      const response = await request(harness.app, path);
      expect(response.status, path).toBe(200);
      const body = await response.text();
      expect(body, path).not.toContain("Comptes de démonstration");
      expect(body, path).not.toContain("Date simulée");
    }
  });

  it("GET /admin/demo as admin is 404 when demo mode is off", async () => {
    const admin = createAdmin(harness.client);
    const session: AuthSessionCookies = createAuthSession(harness, admin);

    const response = await request(harness.app, "/admin/demo", {
      cookies: session.cookies,
    });
    expect(response.status).toBe(404);
  });

  it("authenticated pages carry no demo banner when demo mode is off", async () => {
    const user = createUser(harness.client, { kycStatus: "APPROVED" });
    const session = createAuthSession(harness, user);

    for (const path of ["/kyc", "/commandes"]) {
      const response = await request(harness.app, path, { cookies: session.cookies });
      expect(response.status, path).toBe(200);
      const body = await response.text();
      expect(body, path).not.toContain("toutes les sommes affichées sont fictives");
      expect(body, path).not.toContain("Date simulée");
    }
  });

  it("demo page routes are unregistered when demo mode is off", async () => {
    const anon = await request(harness.app, "/admin/demo");
    expect(anon.status).toBe(404);

    const admin = createAdmin(harness.client);
    const session = createAuthSession(harness, admin);
    for (const path of [
      "/admin/demo/avancer",
      "/admin/demo/horloge/reinitialiser",
      "/admin/demo/reinitialiser",
    ]) {
      const response = await request(harness.app, path, {
        method: "POST",
        cookies: session.cookies,
        csrf: session.csrfToken,
        headers: { "Idempotency-Key": "11111111-1111-4111-8111-111111111111" },
        urlencoded: { csrf_token: session.csrfToken, unit: "hours", amount: "1" },
      });
      expect(response.status, path).toBe(404);
    }
  });

  it("POST /demo/login/karim is 404 when demo mode is off", async () => {
    const csrf = await fetchCsrf(harness.app);

    const response = await request(harness.app, "/demo/login/karim", {
      method: "POST",
      cookies: { [CSRF_COOKIE]: csrf.token },
      csrf: csrf.token,
      urlencoded: { csrf_token: csrf.token },
    });
    expect(response.status).toBe(404);
    expect(findSetCookie(response, SESSION_COOKIE)).toBeUndefined();
  });
});

describe("demo pages with DEMO_MODE=true", () => {
  let harness: TestHttpApp;

  beforeEach(() => {
    harness = createTestHttpApp({ env: { DEMO_MODE: "true" } });
  });

  afterEach(() => {
    harness.cleanup();
  });

  it("home shows the demo panel with one POST form per fixed account key", async () => {
    const response = await request(harness.app, "/");
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("Comptes de démonstration");
    expect(body).toContain("Date simulée");
    for (const key of DEMO_ACCOUNT_KEYS) {
      expect(body, `/demo/login/${key}`).toContain(`action="/demo/login/${key}"`);
    }
  });

  it("GET /admin/demo redirects anonymous visitors to login", async () => {
    const response = await request(harness.app, "/admin/demo");
    expect([302, 303]).toContain(response.status);
    expect(response.headers.get("location") ?? "").toMatch(/^\/connexion/);
  });

  it("GET /admin/demo as admin renders the simulated date and controls", async () => {
    const admin = createAdmin(harness.client);
    const session = createAuthSession(harness, admin);

    const response = await request(harness.app, "/admin/demo", {
      cookies: session.cookies,
    });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("Date simulée");
    expect(body).toContain("Avancer d'1 heure");
    expect(body).toContain("Avancer d'1 jour");
    expect(body).toContain("Avancer de 7 jours");
    expect(body).toContain("Réinitialiser l'horloge");
    expect(body).toContain("Réinitialiser la démo");
  });

  it("POST /demo/login/karim issues a session and redirects to /", async () => {
    createUser(harness.client, {
      email: "karim@souk.ma",
      name: "Karim Haddad",
      kycStatus: "APPROVED",
    });
    const csrf = await fetchCsrf(harness.app);

    const response = await request(harness.app, "/demo/login/karim", {
      method: "POST",
      cookies: { [CSRF_COOKIE]: csrf.token },
      csrf: csrf.token,
      urlencoded: { csrf_token: csrf.token },
    });
    expect([302, 303]).toContain(response.status);
    expect(response.headers.get("location")).toBe("/");
    expect(findSetCookie(response, SESSION_COOKIE)?.value).toMatch(/.+/);
  });

  it("POST /demo/login/:accountKey with an unknown key is 404 and issues no session", async () => {
    const csrf = await fetchCsrf(harness.app);

    const response = await request(harness.app, "/demo/login/inconnu", {
      method: "POST",
      cookies: { [CSRF_COOKIE]: csrf.token },
      csrf: csrf.token,
      urlencoded: { csrf_token: csrf.token },
    });
    expect(response.status).toBe(404);
    expect(findSetCookie(response, SESSION_COOKIE)).toBeUndefined();
  });

  it("POST /demo/login/:accountKey for a suspended demo account redirects to login", async () => {
    createUser(harness.client, {
      email: "nadia@souk.ma",
      name: "Nadia Berrada",
      status: "SUSPENDED",
      kycStatus: "APPROVED",
    });
    const csrf = await fetchCsrf(harness.app);

    const response = await request(harness.app, "/demo/login/nadia", {
      method: "POST",
      cookies: { [CSRF_COOKIE]: csrf.token },
      csrf: csrf.token,
      urlencoded: { csrf_token: csrf.token },
    });
    expect([302, 303]).toContain(response.status);
    expect(response.headers.get("location") ?? "").toMatch(/^\/connexion/);
    expect(findSetCookie(response, SESSION_COOKIE)).toBeUndefined();
  });
});
