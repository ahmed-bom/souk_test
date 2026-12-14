import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  categories,
  kycSubmissions,
  ledgerTransactions,
  listings,
  orders,
  sessions,
  users,
} from "../../src/db/schema.js";
import {
  type AuthSessionCookies,
  CSRF_COOKIE,
  createAdmin,
  createAuthSession,
  createCategory,
  createKycSubmission,
  createKycUser,
  createListing,
  createOrder,
  createSuspendedUser,
  createTestHttpApp,
  createUser,
  DAY_MS,
  fetchCsrf,
  getBalances,
  HOUR_MS,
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
// M10-08 addition (describe at the end of this file): the equivalent POST
// authz matrix for every admin page POST — anonymous, buyer, and seller
// actors blocked with no side effects, extending (not duplicating) the
// KYC and demo-off cells already pinned in ssr-pages-authz.test.ts and
// demo-pages.test.ts / admin-demo-page.test.ts (see that describe).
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

describe("admin page POST authz matrix (M10-08)", () => {
  // Audit before writing (covered-before vs new; not duplicated here):
  // - KYC approuver/rejeter: anonymous -> 303 and generic non-admin ->
  //   French 403 with the submission unchanged are already pinned in
  //   ssr-pages-authz.test.ts. New here: the seller-actor cell.
  // - Demo page POSTs with DEMO_MODE=false: unregistered -> 404 for an
  //   admin is pinned in demo-pages.test.ts (all three POSTs) and
  //   admin-demo-page.test.ts (avancer); actor-independent by construction
  //   (registerDemoPages returns without registering any route). New here:
  //   demo-on authz for avancer / horloge-reinitialiser / reinitialiser.
  // - Every other admin page POST (categories create/rename/delete,
  //   annonces retirer, utilisateurs suspendre/reactiver, commandes
  //   annuler) had no page-level authz pin (API-level pins exist in the
  //   API security suites, but each SSR POST route is registered
  //   separately). New here for anonymous, buyer, and seller actors.
  // Actual page-guard behaviour pinned (adminGuard / adminOnly in
  // admin.pages.tsx, demo.pages.tsx): anonymous -> 303 /connexion,
  // authenticated non-admin -> 403 French "Accès refusé" page. Every
  // blocked attempt is otherwise well-formed (the actor's own valid CSRF
  // token, a fresh UUID idempotency key where the route uses one, valid
  // fields) and must leave the target row, balances, sessions, and demo
  // clock unchanged. Buyer = the KYC-approved nonAdmin fixture (buyer on
  // the funded order); seller = the KYC-approved target fixture (seller
  // on the fixture listing and order).

  type PageActor = {
    label: string;
    cookies: Record<string, string>;
    csrfToken: string;
    anonymous: boolean;
  };

  async function pageActors(): Promise<PageActor[]> {
    const csrf = await fetchCsrf(harness.app);
    const buyerSession = createAuthSession(harness, nonAdmin);
    const sellerSession = createAuthSession(harness, target);
    return [
      {
        label: "anonymous",
        cookies: { [CSRF_COOKIE]: csrf.token },
        csrfToken: csrf.token,
        anonymous: true,
      },
      {
        label: "buyer",
        cookies: buyerSession.cookies,
        csrfToken: buyerSession.csrfToken,
        anonymous: false,
      },
      {
        label: "seller",
        cookies: sellerSession.cookies,
        csrfToken: sellerSession.csrfToken,
        anonymous: false,
      },
    ];
  }

  function postPage(actor: PageActor, path: string, fields: Record<string, string> = {}) {
    return request(harness.app, path, {
      cookies: actor.cookies,
      urlencoded: {
        csrf_token: actor.csrfToken,
        idempotency_key: randomUUID(),
        ...fields,
      },
    });
  }

  async function expectBlocked(actor: PageActor, response: Response, label: string): Promise<void> {
    if (actor.anonymous) {
      expect(response.status, label).toBe(303);
      expect(response.headers.get("location"), label).toBe("/connexion");
      return;
    }
    expect(response.status, label).toBe(403);
    expect(response.headers.get("content-type"), label).toContain("text/html");
    const body = await response.text();
    expect(body, label).toContain("Accès refusé");
    expect(body, label).toContain("403");
  }

  function demoOffsetMs(): number {
    return harness.clock.now() - harness.clock.realNow();
  }

  function sessionExists(token: string): boolean {
    return (
      harness.client.db
        .select()
        .from(sessions)
        .where(eq(sessions.tokenHash, harness.crypto.sha256Hex(token)))
        .get() !== undefined
    );
  }

  function ledgerTransactionCount(): number {
    return harness.client.db.select().from(ledgerTransactions).all().length;
  }

  async function adminAdvanceOneHour(): Promise<void> {
    const adminSession: AuthSessionCookies = createAuthSession(harness, admin);
    const response = await request(harness.app, "/admin/demo/avancer", {
      cookies: adminSession.cookies,
      headers: { "Idempotency-Key": randomUUID() },
      urlencoded: { csrf_token: adminSession.csrfToken, unit: "hours", amount: "1" },
    });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/admin/demo");
    expect(demoOffsetMs()).toBe(HOUR_MS);
  }

  it("blocks anonymous, buyer, and seller actors on category create/rename/delete with no side effects", async () => {
    const throwaway = createCategory(harness.client, {
      nameFr: "Catégorie Matrice Panneau",
      slug: "categorie-matrice-panneau",
    });
    const actors = await pageActors();
    const attempts: Array<{ path: string; fields: Record<string, string> }> = [
      { path: "/admin/categories", fields: { name: "Matrice Interdite" } },
      {
        path: `/admin/categories/${throwaway.id}/renommer`,
        fields: { name: "Matrice Renommée" },
      },
      { path: `/admin/categories/${throwaway.id}/supprimer`, fields: {} },
    ];

    for (const actor of actors) {
      for (const attempt of attempts) {
        const response = await postPage(actor, attempt.path, attempt.fields);
        await expectBlocked(actor, response, `${actor.label} POST ${attempt.path}`);
      }
    }

    const row = harness.client.db
      .select()
      .from(categories)
      .where(eq(categories.id, throwaway.id))
      .get();
    expect(row?.nameFr).toBe("Catégorie Matrice Panneau");
    expect(row?.slug).toBe("categorie-matrice-panneau");
    expect(
      harness.client.db
        .select()
        .from(categories)
        .where(eq(categories.nameFr, "Matrice Interdite"))
        .all(),
    ).toHaveLength(0);
    expect(
      harness.client.db
        .select()
        .from(categories)
        .where(eq(categories.nameFr, "Matrice Renommée"))
        .all(),
    ).toHaveLength(0);
  });

  it("blocks anonymous, buyer, and seller actors on admin listing removal with no side effects", async () => {
    const listing = createListing(harness.client, {
      seller: target,
      now: harness.clock.now(),
      title: "Annonce matrice à retirer",
    });
    const actors = await pageActors();
    const ledgerBefore = ledgerTransactionCount();

    for (const actor of actors) {
      const response = await postPage(actor, `/admin/annonces/${listing.id}/retirer`, {
        reason: "Motif matrice valide",
      });
      await expectBlocked(actor, response, `${actor.label} POST /admin/annonces/:id/retirer`);
    }

    const row = harness.client.db.select().from(listings).where(eq(listings.id, listing.id)).get();
    expect(row?.status).toBe("ACTIVE");
    expect(row?.removedAt).toBeNull();
    expect(row?.removalReason).toBeNull();
    expect(ledgerTransactionCount()).toBe(ledgerBefore);
  });

  it("blocks anonymous, buyer, and seller actors on user suspend/reactivate with no side effects", async () => {
    const suspendTarget = createUser(harness.client, {
      email: "matrice-suspendre@example.com",
      kycStatus: "APPROVED",
    });
    const suspendTargetSession = createAuthSession(harness, suspendTarget);
    const reactivateTarget = createSuspendedUser(harness.client, {
      email: "matrice-reactiver@example.com",
    });
    const actors = await pageActors();

    for (const actor of actors) {
      const suspend = await postPage(actor, `/admin/utilisateurs/${suspendTarget.id}/suspendre`, {
        reason: "Motif matrice valide",
      });
      await expectBlocked(actor, suspend, `${actor.label} POST suspendre`);
      const reactivate = await postPage(
        actor,
        `/admin/utilisateurs/${reactivateTarget.id}/reactiver`,
      );
      await expectBlocked(actor, reactivate, `${actor.label} POST reactiver`);
    }

    expect(
      harness.client.db.select().from(users).where(eq(users.id, suspendTarget.id)).get()?.status,
    ).toBe("ACTIVE");
    expect(sessionExists(suspendTargetSession.sessionToken)).toBe(true);
    expect(
      harness.client.db.select().from(users).where(eq(users.id, reactivateTarget.id)).get()?.status,
    ).toBe("SUSPENDED");
  });

  it("blocks anonymous, buyer-party, and seller-party actors on admin order cancellation with balances unchanged", async () => {
    const orderId = (detailRoutes[1] ?? "").split("/").pop() ?? "";
    expect(orderId).not.toBe("");
    const buyerBalancesBefore = getBalances(harness.client, nonAdmin.id);
    const sellerBalancesBefore = getBalances(harness.client, target.id);
    const ledgerBefore = ledgerTransactionCount();
    const actors = await pageActors();

    for (const actor of actors) {
      const response = await postPage(actor, `/admin/commandes/${orderId}/annuler`, {
        reason: "Motif matrice valide",
      });
      await expectBlocked(actor, response, `${actor.label} POST /admin/commandes/:id/annuler`);
    }

    const row = harness.client.db.select().from(orders).where(eq(orders.id, orderId)).get();
    expect(row?.status).toBe("FUNDED");
    expect(row?.cancelledAt).toBeNull();
    expect(row?.cancelReason).toBeNull();
    expect(getBalances(harness.client, nonAdmin.id)).toEqual(buyerBalancesBefore);
    expect(getBalances(harness.client, target.id)).toEqual(sellerBalancesBefore);
    expect(ledgerTransactionCount()).toBe(ledgerBefore);
  });

  it("blocks seller actors on admin KYC approve/reject (anonymous and generic non-admin already pinned in ssr-pages-authz)", async () => {
    const owner = createUser(harness.client, {
      email: "matrice-kyc-owner@example.com",
      kycStatus: "PENDING",
    });
    const submission = createKycSubmission(harness.client, { user: owner, status: "PENDING" });
    const sellerSession = createAuthSession(harness, target);

    for (const action of ["approuver", "rejeter"]) {
      const response = await request(harness.app, `/admin/kyc/${submission.id}/${action}`, {
        cookies: sellerSession.cookies,
        urlencoded: {
          csrf_token: sellerSession.csrfToken,
          idempotency_key: randomUUID(),
          reason: "Motif valide",
        },
      });
      expect(response.status, `seller POST ${action}`).toBe(403);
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

  it("blocks anonymous, buyer, and seller actors on demo time advance with the clock offset unchanged", async () => {
    await adminAdvanceOneHour();
    const actors = await pageActors();

    for (const actor of actors) {
      const response = await postPage(actor, "/admin/demo/avancer", {
        unit: "hours",
        amount: "1",
      });
      await expectBlocked(actor, response, `${actor.label} POST /admin/demo/avancer`);
      expect(demoOffsetMs(), actor.label).toBe(HOUR_MS);
    }
  });

  it("blocks anonymous, buyer, and seller actors on demo clock reset with the clock offset unchanged", async () => {
    await adminAdvanceOneHour();
    const actors = await pageActors();

    for (const actor of actors) {
      const response = await postPage(actor, "/admin/demo/horloge/reinitialiser");
      await expectBlocked(actor, response, `${actor.label} POST horloge/reinitialiser`);
      expect(demoOffsetMs(), actor.label).toBe(HOUR_MS);
    }
  });

  it("blocks anonymous, buyer, and seller actors on demo reset with the database untouched", async () => {
    const actors = await pageActors();
    const usersBefore = harness.client.db.select().from(users).all().length;
    const categoriesBefore = harness.client.db.select().from(categories).all().length;

    for (const actor of actors) {
      const response = await postPage(actor, "/admin/demo/reinitialiser");
      await expectBlocked(actor, response, `${actor.label} POST /admin/demo/reinitialiser`);
    }

    expect(harness.client.db.select().from(users).all()).toHaveLength(usersBefore);
    expect(harness.client.db.select().from(categories).all()).toHaveLength(categoriesBefore);
    expect(harness.client.db.select().from(users).where(eq(users.id, target.id)).get()?.email).toBe(
      target.email,
    );
    expect(demoOffsetMs()).toBe(0);
  });

  it("rejects an admin POST without a CSRF token and leaves the listing unchanged (missing-CSRF spot pin)", async () => {
    const listing = createListing(harness.client, {
      seller: target,
      now: harness.clock.now(),
      title: "Annonce matrice anti-CSRF",
    });
    const adminSession = createAuthSession(harness, admin);
    const ledgerBefore = ledgerTransactionCount();

    const response = await request(harness.app, `/admin/annonces/${listing.id}/retirer`, {
      cookies: adminSession.cookies,
      urlencoded: { idempotency_key: randomUUID(), reason: "Motif matrice valide" },
    });
    expect(response.status).toBe(403);
    const body = (await response.json()) as {
      error: { code: string; message: string; details: Record<string, unknown> };
    };
    expect(body.error.code).toBe("CSRF_INVALID");
    expect(body.error.message).toBe("Jeton CSRF invalide.");
    expect(body.error.details).toEqual({});

    const row = harness.client.db.select().from(listings).where(eq(listings.id, listing.id)).get();
    expect(row?.status).toBe("ACTIVE");
    expect(row?.removedAt).toBeNull();
    expect(row?.removalReason).toBeNull();
    expect(ledgerTransactionCount()).toBe(ledgerBefore);
  });
});
