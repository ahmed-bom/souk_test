import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { notifications } from "../../src/db/schema.js";
import {
  type AuthSessionCookies,
  createAuthSession,
  createTestHttpApp,
  createUser,
  request,
  type TestHttpApp,
  type UserRow,
} from "../helpers/index.js";

// M7-10 notifications PAGE contract (manager-pinned; PLAN.md §11.3 page map,
// docs/API.md §10):
// - GET /notifications is authenticated-only (requirePageAuth pattern):
//   anonymous visitors redirect (303) to /connexion. The page renders the
//   caller's notifications newest-first with French title/body, a formatted
//   date, a link anchor when the stored link is non-null, and a "Non lue"
//   badge on unread items only.
// - ?unread=true shows only unread items, with a "Toutes les notifications"
//   back-link; the unfiltered page links to the filter via
//   "Non lues uniquement" (href /notifications?unread=true).
// - POST /notifications/:id/lire (CSRF) marks one read and 303s back to
//   /notifications; repeat submits are idempotent (read_at unchanged).
//   Another user's id -> French 403 error page with the row unchanged;
//   an unknown id -> French 404 error page.
// - POST /notifications/tout-lire (CSRF) marks all of the caller's
//   notifications read and 303s back; other users are untouched.
// - Empty states (French): no notifications at all -> "Aucune
//   notification."; the unread filter with none unread -> text containing
//   "Aucune notification non lue".
// - Missing CSRF on either POST -> 403 CSRF_INVALID with no state change.
//
// Tests use the real Hono app, real services, real temporary SQLite, real
// sessions/CSRF, and the injected clock. Notification rows are direct-insert
// preconditions (the established factory pattern from
// tests/integration/notifications.test.ts); the behaviour under test is the
// page rendering and the page POSTs, verified through the real API reads.
// No domain, service, or database mock.

let harness: TestHttpApp;
let owner: UserRow;
let other: UserRow;
let ownerSession: AuthSessionCookies;
let otherSession: AuthSessionCookies;

type ApiNotification = { id: string; read_at: number | null };

const BADGE_NODE = />\s*Non lue\s*</;

function seedNotification(input: {
  userId: string;
  title: string;
  body: string;
  link?: string | null;
  readAt?: number | null;
  createdAt: number;
}): string {
  const id = randomUUID();
  harness.client.db
    .insert(notifications)
    .values({
      id,
      userId: input.userId,
      type: "WALLET_TOPUP",
      title: input.title,
      body: input.body,
      link: input.link ?? null,
      readAt: input.readAt ?? null,
      createdAt: input.createdAt,
    })
    .run();
  return id;
}

function readAtOf(id: string): number | null {
  const row = harness.client.db
    .select({ readAt: notifications.readAt })
    .from(notifications)
    .where(eq(notifications.id, id))
    .get();
  if (row === undefined) {
    throw new Error(`notification ${id} missing`);
  }
  return row.readAt;
}

async function apiNotifications(
  session: AuthSessionCookies,
  query = "",
): Promise<ApiNotification[]> {
  const response = await request(harness.app, `/api/v1/notifications${query}`, {
    cookies: session.cookies,
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { data: ApiNotification[] };
  return body.data;
}

async function getPage(
  session: AuthSessionCookies | null,
  path: string,
): Promise<{ status: number; location: string | null; body: string }> {
  const response = await request(harness.app, path, {
    ...(session === null ? {} : { cookies: session.cookies }),
  });
  return {
    status: response.status,
    location: response.headers.get("location"),
    body: await response.text(),
  };
}

async function postPageForm(
  session: AuthSessionCookies,
  path: string,
  options: { csrf?: boolean } = {},
): Promise<Response> {
  const withCsrf = options.csrf ?? true;
  return request(harness.app, path, {
    method: "POST",
    cookies: session.cookies,
    ...(withCsrf
      ? { csrf: session.csrfToken, urlencoded: { csrf_token: session.csrfToken } }
      : { urlencoded: {} }),
  });
}

beforeEach(() => {
  harness = createTestHttpApp();
  owner = createUser(harness.client, { email: "notif-page-owner@example.com" });
  other = createUser(harness.client, { email: "notif-page-other@example.com" });
  ownerSession = createAuthSession(harness, owner);
  otherSession = createAuthSession(harness, other);
});

afterEach(() => {
  harness.cleanup();
});

describe("GET /notifications page", () => {
  it("redirects anonymous visitors to /connexion", async () => {
    const page = await getPage(null, "/notifications");
    expect([302, 303]).toContain(page.status);
    expect(page.location ?? "").toMatch(/^\/connexion/);
  });

  it("shows the French empty state when the caller has no notifications", async () => {
    const page = await getPage(ownerSession, "/notifications");
    expect(page.status).toBe(200);
    expect(page.body).toContain("Aucune notification.");
  });

  it("renders newest-first with badge, link, forms and the unread toggle", async () => {
    const base = harness.clock.now() - 3 * 86_400_000;
    seedNotification({
      userId: owner.id,
      title: "Marqueur alpha ancienne",
      body: "Corps alpha marquee.",
      createdAt: base,
    });
    const readId = seedNotification({
      userId: owner.id,
      title: "Marqueur beta deja lue",
      body: "Corps beta marqueur.",
      link: "/commandes",
      readAt: base + 60_000,
      createdAt: base + 1_000,
    });
    const newestId = seedNotification({
      userId: owner.id,
      title: "Marqueur gamma recente",
      body: "Corps gamma marqueur.",
      link: "/portefeuille",
      createdAt: base + 2_000,
    });
    seedNotification({
      userId: other.id,
      title: "Marqueur etranger secret",
      body: "Corps etranger marqueur.",
      createdAt: base + 3_000,
    });

    const page = await getPage(ownerSession, "/notifications");
    expect(page.status).toBe(200);
    // Newest first: gamma, then beta, then alpha; the stranger's row is absent.
    const gammaAt = page.body.indexOf("Marqueur gamma recente");
    const betaAt = page.body.indexOf("Marqueur beta deja lue");
    const alphaAt = page.body.indexOf("Marqueur alpha ancienne");
    expect(gammaAt).toBeGreaterThanOrEqual(0);
    expect(betaAt).toBeGreaterThan(gammaAt);
    expect(alphaAt).toBeGreaterThan(betaAt);
    expect(page.body).not.toContain("Marqueur etranger secret");
    // French body copy and a rendered date (seeded year) are visible.
    expect(page.body).toContain("Corps gamma marqueur.");
    expect(page.body).toContain("2026");
    // Unread badge node present for the unread rows.
    expect(page.body).toMatch(BADGE_NODE);
    // Stored-link anchors render with the exact href targets.
    expect(page.body).toContain('href="/portefeuille"');
    expect(page.body).toContain('href="/commandes"');
    // Per-item mark-read forms only for unread rows, header mark-all form,
    // and the unread-only toggle link.
    expect(page.body).toContain(`action="/notifications/${newestId}/lire"`);
    expect(page.body).not.toContain(`action="/notifications/${readId}/lire"`);
    expect(page.body).toContain('action="/notifications/tout-lire"');
    expect(page.body).toContain("Marquer comme lue");
    expect(page.body).toContain("Tout marquer comme lues");
    expect(page.body).toContain('href="/notifications?unread=true"');
    expect(page.body).toContain("Non lues uniquement");
  });

  it("filters to unread only with ?unread=true and a back-link to all", async () => {
    const base = harness.clock.now() - 86_400_000;
    seedNotification({
      userId: owner.id,
      title: "Marqueur filtre non lue",
      body: "Corps filtre.",
      createdAt: base,
    });
    seedNotification({
      userId: owner.id,
      title: "Marqueur filtre deja lue",
      body: "Corps filtre lue.",
      readAt: base + 60_000,
      createdAt: base + 1_000,
    });

    const page = await getPage(ownerSession, "/notifications?unread=true");
    expect(page.status).toBe(200);
    expect(page.body).toContain("Marqueur filtre non lue");
    expect(page.body).not.toContain("Marqueur filtre deja lue");
    expect(page.body).toMatch(BADGE_NODE);
    expect(page.body).toContain("Toutes les notifications");
    expect(page.body).toContain('href="/notifications"');
  });

  it("shows the French empty-filter text when nothing is unread", async () => {
    seedNotification({
      userId: owner.id,
      title: "Marqueur filtre vide lue",
      body: "Corps filtre vide.",
      readAt: harness.clock.now(),
      createdAt: harness.clock.now() - 1_000,
    });

    const page = await getPage(ownerSession, "/notifications?unread=true");
    expect(page.status).toBe(200);
    expect(page.body).toContain("Aucune notification non lue");
    expect(page.body).not.toContain("Marqueur filtre vide lue");
  });
});

describe("POST /notifications page actions", () => {
  it("marks one notification read (303 back) and is idempotent on repeat", async () => {
    const base = harness.clock.now() - 1_000;
    const id = seedNotification({
      userId: owner.id,
      title: "Marqueur lire une",
      body: "Corps lire une.",
      createdAt: base,
    });
    expect(readAtOf(id)).toBeNull();

    const first = await postPageForm(ownerSession, `/notifications/${id}/lire`);
    expect([302, 303]).toContain(first.status);
    expect(first.headers.get("location") ?? "").toMatch(/^\/notifications/);
    const readAt = readAtOf(id);
    expect(readAt).not.toBeNull();

    const [apiRow] = await apiNotifications(ownerSession);
    expect(apiRow?.id).toBe(id);
    expect(apiRow?.read_at).toBe(readAt);

    const second = await postPageForm(ownerSession, `/notifications/${id}/lire`);
    expect([302, 303]).toContain(second.status);
    expect(readAtOf(id)).toBe(readAt);
  });

  it("rejects marking another user's notification with the French 403 page, unchanged", async () => {
    const id = seedNotification({
      userId: owner.id,
      title: "Marqueur configure",
      body: "Corps configure.",
      createdAt: harness.clock.now() - 1_000,
    });

    const response = await postPageForm(otherSession, `/notifications/${id}/lire`);
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("Accès refusé");
    expect(readAtOf(id)).toBeNull();
  });

  it("returns the French 404 page for an unknown notification id", async () => {
    const response = await postPageForm(ownerSession, `/notifications/${randomUUID()}/lire`);
    expect(response.status).toBe(404);
    expect(await response.text()).toMatch(/introuvable/i);
  });

  it("marks all of the caller's notifications read and leaves other users untouched", async () => {
    const base = harness.clock.now() - 2_000;
    const first = seedNotification({
      userId: owner.id,
      title: "Marqueur tout un",
      body: "Corps tout un.",
      createdAt: base,
    });
    const second = seedNotification({
      userId: owner.id,
      title: "Marqueur tout deux",
      body: "Corps tout deux.",
      createdAt: base + 1_000,
    });
    const stranger = seedNotification({
      userId: other.id,
      title: "Marqueur tout etranger",
      body: "Corps tout etranger.",
      createdAt: base,
    });

    const response = await postPageForm(ownerSession, "/notifications/tout-lire");
    expect([302, 303]).toContain(response.status);
    expect(response.headers.get("location") ?? "").toMatch(/^\/notifications/);
    expect(readAtOf(first)).not.toBeNull();
    expect(readAtOf(second)).not.toBeNull();
    expect(readAtOf(stranger)).toBeNull();

    expect(await apiNotifications(ownerSession, "?unread=true")).toEqual([]);
    expect(await apiNotifications(otherSession, "?unread=true")).toHaveLength(1);
  });

  it("rejects both POSTs without CSRF and changes nothing", async () => {
    const base = harness.clock.now() - 1_000;
    const id = seedNotification({
      userId: owner.id,
      title: "Marqueur sans csrf",
      body: "Corps sans csrf.",
      createdAt: base,
    });

    for (const path of [`/notifications/${id}/lire`, "/notifications/tout-lire"]) {
      const response = await postPageForm(ownerSession, path, { csrf: false });
      expect(response.status, path).toBe(403);
      expect(await response.text(), path).toContain("CSRF_INVALID");
      expect(readAtOf(id), path).toBeNull();
    }
  });
});
