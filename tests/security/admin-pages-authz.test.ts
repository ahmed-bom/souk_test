import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createAdmin,
  createAuthSession,
  createKycUser,
  createListing,
  createOrder,
  createSuspendedUser,
  createTestHttpApp,
  createUser,
  DAY_MS,
  request,
  type TestHttpApp,
  type UserRow,
} from "../helpers/index.js";
import { postWelcomeBonus } from "../helpers/wallet.js";

// M7-09 milestone-gap pin (manager audit): the M7-08 E2E matrix
// (tests/e2e/admin.spec.ts ADMIN_ROUTES) covers the admin LIST pages for
// anonymous/non-admin actors, and tests/security/ssr-pages-authz.test.ts
// covers the M2 admin KYC pages, but no test exercised the M7 admin DETAIL
// page routes (/admin/utilisateurs/:id, /admin/commandes/:id,
// /admin/registre/:id) for anonymous or non-admin actors. Each detail route
// is registered separately, so a missing admin guard on one would leak.
// - Anonymous visitors are redirected (303) to /connexion from every admin
//   list and detail page (demo mode on, so /admin/demo is registered too).
// - Authenticated non-admins get the French 403 error page on every one of
//   those routes, with no target user/order/transaction data leaked.
// - A suspended admin's session is revoked on load, so the visitor is
//   treated as anonymous (redirect), exactly as on the admin APIs.
// - Admin positive control: every detail route renders its real fixture
//   (target e-mail, listing title, balanced welcome-bonus transaction).
//
// Tests use the real Hono app, real services, real temporary SQLite, real
// sessions/CSRF, and the injected clock. No domain, service, or database
// mock. Fixtures are factory rows used only as preconditions.

let harness: TestHttpApp;
let admin: UserRow;
let nonAdmin: UserRow;
let target: UserRow;
let suspendedAdmin: UserRow;
let detailRoutes: string[];
let allRoutes: string[];

beforeEach(() => {
  harness = createTestHttpApp({ env: { DEMO_MODE: "true" } });
  admin = createAdmin(harness.client, { email: "pages-admin@example.com" });
  nonAdmin = createKycUser(harness.client, { email: "pages-nonadmin@example.com" });
  target = createUser(harness.client, {
    email: "pages-target@example.com",
    name: "Cible Matrice",
    kycStatus: "APPROVED",
  });
  suspendedAdmin = createSuspendedUser(harness.client, {
    email: "pages-suspended-admin@example.com",
    role: "ADMIN",
  });

  const now = harness.clock.now();
  const listing = createListing(harness.client, {
    seller: target,
    now,
    title: "Annonce matrice confidentielle",
  });
  const order = createOrder(harness.client, {
    listing,
    buyer: nonAdmin,
    status: "FUNDED",
    now,
    createdAt: now - DAY_MS,
    shipByAt: now + 3 * DAY_MS,
  });
  const transactionId = postWelcomeBonus(harness.client, target.id);

  detailRoutes = [
    `/admin/utilisateurs/${target.id}`,
    `/admin/commandes/${order.id}`,
    `/admin/registre/${transactionId}`,
  ];
  allRoutes = [
    "/admin",
    "/admin/utilisateurs",
    "/admin/categories",
    "/admin/annonces",
    "/admin/commandes",
    "/admin/litiges",
    "/admin/registre",
    "/admin/emails",
    "/admin/audit",
    "/admin/demo",
    ...detailRoutes,
  ];
});

afterEach(() => {
  harness.cleanup();
});

describe("admin page authz matrix (list + detail routes)", () => {
  it("redirects anonymous visitors to login from every admin page route", async () => {
    for (const routePath of allRoutes) {
      const response = await request(harness.app, routePath);
      expect([302, 303], routePath).toContain(response.status);
      expect(response.headers.get("location") ?? "", routePath).toMatch(/^\/connexion/);
    }
  });

  it("treats a suspended admin as anonymous on every admin page route", async () => {
    const session = createAuthSession(harness, suspendedAdmin);
    for (const routePath of allRoutes) {
      const response = await request(harness.app, routePath, { cookies: session.cookies });
      expect([302, 303], routePath).toContain(response.status);
      expect(response.headers.get("location") ?? "", routePath).toMatch(/^\/connexion/);
    }
  });

  it("gives authenticated non-admins the French 403 page without leaking data", async () => {
    const session = createAuthSession(harness, nonAdmin);
    for (const routePath of allRoutes) {
      const response = await request(harness.app, routePath, { cookies: session.cookies });
      expect(response.status, routePath).toBe(403);
      const body = await response.text();
      expect(body, routePath).toContain("403");
      expect(body, routePath).not.toContain(target.email);
      expect(body, routePath).not.toContain("Annonce matrice confidentielle");
    }
  });

  it("renders every admin detail page for an admin (positive control)", async () => {
    const session = createAuthSession(harness, admin);

    const userDetail = await request(harness.app, detailRoutes[0] ?? "", {
      cookies: session.cookies,
    });
    expect(userDetail.status).toBe(200);
    expect(await userDetail.text()).toContain(target.email);

    const orderDetail = await request(harness.app, detailRoutes[1] ?? "", {
      cookies: session.cookies,
    });
    expect(orderDetail.status).toBe(200);
    expect(await orderDetail.text()).toContain("Annonce matrice confidentielle");

    const transactionDetail = await request(harness.app, detailRoutes[2] ?? "", {
      cookies: session.cookies,
    });
    expect(transactionDetail.status).toBe(200);
    expect(await transactionDetail.text()).toContain("Transaction équilibrée");
  });
});
