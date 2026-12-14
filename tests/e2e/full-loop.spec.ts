import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import {
  E2E_ADMIN_EMAIL,
  E2E_ADMIN_PASSWORD,
  E2E_BASE_URL,
  E2E_DIR,
  E2E_FULL_LOOP_PASSWORD,
  type E2EFullLoopScenario,
  fullLoopBuyerEmail,
  fullLoopListingId,
  fullLoopListingTitle,
  fullLoopOrderId,
  fullLoopSellerEmail,
  fullLoopSellerName,
} from "./env.js";
import {
  expectNoPageProblems,
  expectPageShell,
  login,
  type PageProblems,
  watchPage,
} from "./support.js";

// M9-07 full-loop E2E contract (PLAN.md §2.3 demo promise, §5 flows;
// docs/DEMO.md five-minute script): four browser loops, all driven through
// the UI wherever the acceptance names a step.
// 1. Browse → top up → buy AM (500 MAD → 499 AM, 1 AM fee) → offer 350 AM
//    (hold 380, fee 2) → seller counter 400 AM → buyer accepts (escrow 430)
//    → ship → confirm → admin advances 7 days → escrow releases to the
//    seller → buyer reviews (note visible on order, listing and profile).
// 2. Buy Now: 500 AM ask + 30 shipping + 1 AM fee = 531 AM, escrow 530 AM.
// 3. Buyer cancels a FUNDED Buy Now order before shipment (escrow refunded,
//    1 AM fee kept), then a second order whose seller never ships is
//    auto-cancelled by the sweep past the ship-by deadline (same refund).
// 4. Three seeded DELIVERED orders: the buyer opens each dispute in the UI,
//    the admin resolves refund / release / split in the UI, and order
//    status, zero escrow and exact wallet credits are asserted (the split
//    total 480,01 AM pins the odd-cent remainder: 240,00 / 240,01).
// Money is asserted exactly on the wallet stat cards and the order price
// rows, never from loose page text.
//
// Clock containment (the simulated clock is global and the sweep is
// irreversible): this file runs in a serial describe; the two
// clock-sensitive loops (1 and 3) hold a filesystem lock shared by both
// Playwright projects for their whole test — an order created at simulated
// +7d anchors its deadlines there, so the other project's advance could
// never pass them — the advanced window itself is only the
// advance+reset round-trip (the swept state is asserted after the reset),
// and the offset is restored to 0 in a finally (plus a best-effort reset
// in afterAll).
// server.ts hardens every seeded non-terminal deadline to +30 days and the
// harness session TTL to 30 days so no other spec's fixtures or sessions
// can expire inside the window.

const CLOCK_LOCK_DIR = path.join(E2E_DIR, "full-loop-clock.lock");

function project(): string {
  return test.info().project.name;
}

function formWithButton(root: Page | Locator, buttonName: string): Locator {
  return root
    .locator("form")
    .filter({ has: root.getByRole("button", { name: buttonName, exact: true }) });
}

function control(root: Page | Locator, name: string): Locator {
  return root
    .getByRole("button", { name, exact: true })
    .or(root.getByRole("link", { name, exact: true }));
}

async function expectHiddenFormFields(form: Locator): Promise<void> {
  const csrf = form.locator('input[type="hidden"][name="csrf_token"]');
  await expect(csrf).toHaveCount(1);
  await expect(csrf).toHaveValue(/.+/);

  const idempotency = form.locator('input[type="hidden"][name="idempotency_key"]');
  await expect(idempotency).toHaveCount(1);
  await expect(idempotency).toHaveValue(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  );
}

function amountPattern(amount: string): RegExp {
  return new RegExp(`${amount.replace(/\./g, "\\.")}\\s*AM`, "i");
}

async function expectAmount(page: Page, amount: string): Promise<void> {
  await expect(page.getByText(amountPattern(amount)).first()).toBeVisible();
}

function priceRow(page: Page, label: string): Locator {
  return page.locator(".price-row").filter({ has: page.getByText(label, { exact: true }) });
}

function statValue(page: Page, label: string): Locator {
  return page
    .locator(".stat-card")
    .filter({ has: page.getByText(label, { exact: true }) })
    .locator(".stat-value");
}

async function expectStat(page: Page, label: string, expected: string | RegExp): Promise<void> {
  await expect(statValue(page, label)).toHaveText(expected);
}

async function expectStatusBadge(page: Page, label: string): Promise<void> {
  const badge = page
    .locator(".badge")
    .filter({ hasText: new RegExp(`^${label}$`) })
    .first();
  if ((await badge.count()) > 0) {
    await expect(badge).toBeVisible();
    return;
  }
  await expect(page.getByText(label, { exact: true }).first()).toBeVisible();
}

async function expectFlash(page: Page, pattern: RegExp): Promise<void> {
  const status = page.getByRole("status").filter({ hasText: pattern }).first();
  if ((await status.count()) > 0) {
    await expect(status).toBeVisible();
    return;
  }
  await expect(page.getByText(pattern).first()).toBeVisible();
}

function listEntry(page: Page, title: string): Locator {
  return page
    .locator('tr, [role="row"], [role="listitem"], article, li')
    .filter({ hasText: title })
    .first();
}

async function selectFrenchOption(select: Locator, pattern: RegExp): Promise<void> {
  const option = select.locator("option").filter({ hasText: pattern }).first();
  await expect(option).toHaveCount(1);
  const label = (await option.textContent())?.trim() ?? "";
  expect(label.length).toBeGreaterThan(0);
  await select.selectOption({ label });
}

type Actor = {
  context: BrowserContext;
  page: Page;
  problems: PageProblems;
};

async function loginActor(browser: Browser, email: string): Promise<Actor> {
  const context = await browser.newContext({ baseURL: E2E_BASE_URL });
  const page = await context.newPage();
  const problems = watchPage(page);
  await login(page, email, E2E_FULL_LOOP_PASSWORD);
  return { context, page, problems };
}

async function closeActor(actor: Actor | null): Promise<void> {
  if (actor !== null) {
    await actor.context.close();
  }
}

function idFromHref(href: string, prefix: string): string {
  const match = new RegExp(`^${prefix}/([^/?#]+)`).exec(href);
  if (match === null) {
    throw new Error(`Unexpected href ${JSON.stringify(href)} for ${prefix}`);
  }
  return match[1] as string;
}

/**
 * Serialise the clock-sensitive loops across the chromium/mobile workers.
 * Loops 1 and 3 hold this lock for their whole test, not only around the
 * advance: an order/offer created by one project at simulated +7d anchors
 * its deadlines there, so the other project's own +7d advance (from offset
 * 0) could never pass them. Loops 2 and 4 do not depend on the clock.
 */
async function acquireClockLock(): Promise<void> {
  const deadline = Date.now() + 180_000;
  for (;;) {
    try {
      await mkdir(CLOCK_LOCK_DIR);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      try {
        const info = await stat(CLOCK_LOCK_DIR);
        if (Date.now() - info.mtimeMs > 180_000) {
          await rm(CLOCK_LOCK_DIR, { recursive: true, force: true });
        }
      } catch {
        // The holder released the lock between mkdir and stat; retry.
      }
      if (Date.now() > deadline) {
        throw new Error("Timed out waiting for the full-loop clock lock");
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

async function releaseClockLock(): Promise<void> {
  await rm(CLOCK_LOCK_DIR, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * Advance the shared simulated clock by 7 days (the sweep runs inside the
 * advance request), then reset the offset to 0 immediately — even on
 * failure. The caller must hold the clock lock (loops 1 and 3 acquire it
 * for their whole test) and asserts the swept state (order completed /
 * auto-cancelled) after this returns: the swept rows persist after the
 * reset, so the advanced window is only the advance+reset round-trip.
 */
async function advanceSevenDays(adminPage: Page): Promise<void> {
  try {
    await adminPage.goto("/admin/demo");
    await expectPageShell(adminPage);
    await adminPage
      .getByRole("button", { name: /Avancer de 7 jours/ })
      .first()
      .click();
    await expect(adminPage).toHaveURL(/\/admin\/demo(?:[?#]|$)/);
    await expectPageShell(adminPage);
  } finally {
    try {
      await adminPage.goto("/admin/demo");
      await adminPage
        .getByRole("button", { name: /Réinitialiser l['’]horloge/ })
        .first()
        .click();
      await expectPageShell(adminPage);
    } catch {
      // Best effort only: the afterAll hook retries the reset, and the
      // caller's assertions are state-based, so a raced reset from
      // demo.spec.ts cannot undo the sweep this advance already ran.
    }
  }
}

async function expectWallet(
  page: Page,
  expected: {
    mad?: string | RegExp;
    amAvailable?: string | RegExp;
    held?: string;
    escrow?: string;
  },
): Promise<void> {
  await page.goto("/portefeuille");
  await expectPageShell(page);
  if (expected.mad !== undefined) {
    await expectStat(page, "MAD disponible", expected.mad);
  }
  if (expected.amAvailable !== undefined) {
    await expectStat(page, "AM disponible", expected.amAvailable);
  }
  if (expected.held !== undefined) {
    await expectStat(page, "AM retenu", expected.held);
  }
  if (expected.escrow !== undefined) {
    await expectStat(page, "AM en séquestre", expected.escrow);
  }
}

test.describe("parcours complets de bout en bout (serial, horloge verrouillée)", () => {
  test.describe.configure({ mode: "serial" });

  test.afterAll(async ({ browser }) => {
    const context = await browser.newContext({ baseURL: E2E_BASE_URL });
    const page = await context.newPage();
    try {
      await login(page, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD);
      await page.goto("/admin/demo");
      const reset = page.getByRole("button", { name: /Réinitialiser l['’]horloge/ }).first();
      if ((await reset.count()) > 0) {
        await reset.click().catch(() => undefined);
      }
    } catch {
      // Best effort: every advance already resets in its finally block.
    } finally {
      await context.close();
    }
  });

  test("boucle complète : offre, contre-offre, expédition, libération après 7 jours et avis", async ({
    browser,
  }) => {
    test.setTimeout(300_000);
    const current = project();
    const scenario: E2EFullLoopScenario = "offer-counter";
    const listingId = fullLoopListingId(scenario, current);
    const listingTitle = fullLoopListingTitle(scenario, current);
    const reviewComment = "Article conforme à la description, vendeur sérieux et rapide.";

    let buyer: Actor | null = null;
    let seller: Actor | null = null;
    let admin: Actor | null = null;
    await acquireClockLock();
    try {
      buyer = await loginActor(browser, fullLoopBuyerEmail(scenario, current));
      seller = await loginActor(browser, fullLoopSellerEmail(scenario, current));
      admin = await loginActor(browser, E2E_ADMIN_EMAIL);

      // Browse: the public list, then the seeded listing detail (ask 450 AM,
      // minimum 250 AM, shipping 30 AM, price drop disabled).
      const buyerPage = buyer.page;
      await buyerPage.goto("/annonces");
      await expectPageShell(buyerPage);
      await expect(
        buyerPage.getByRole("heading", { level: 1, name: "Explorer les annonces" }),
      ).toBeVisible();
      await buyerPage.goto(`/annonces/${listingId}`);
      await expectPageShell(buyerPage);
      await expect(buyerPage.getByRole("heading", { level: 1, name: listingTitle })).toBeVisible();
      await expectAmount(buyerPage, "450,00");
      await expect(buyerPage.getByText("Offre minimum", { exact: true }).first()).toBeVisible();
      await expectAmount(buyerPage, "250,00");
      await expect(
        buyerPage.getByText("Frais de livraison", { exact: true }).first(),
      ).toBeVisible();
      await expectAmount(buyerPage, "30,00");
      await expect(
        buyerPage.getByText(fullLoopSellerName(scenario, current)).first(),
      ).toBeVisible();

      // Top up 1 000 fake MAD, then buy 500 AM: 499 AM credited, 1 AM fee.
      await expectWallet(buyerPage, {
        mad: "0,00 MAD",
        amAvailable: "0,00 AM",
        held: "0,00 AM",
        escrow: "0,00 AM",
      });
      const topup = formWithButton(buyerPage, "Ajouter des MAD de démonstration");
      await topup.getByLabel("Montant (MAD)").fill("1000");
      await topup.getByRole("button", { name: "Ajouter des MAD de démonstration" }).click();
      await expectStat(buyerPage, "MAD disponible", /^1[.\s\u00a0\u202f]?000,00 MAD$/);

      const buy = formWithButton(buyerPage, "Acheter des AM");
      await buy.getByLabel("Montant (MAD)").fill("500");
      await buy.getByRole("button", { name: "Acheter des AM" }).click();
      await expectStat(buyerPage, "AM disponible", "499,00 AM");
      await expectStat(buyerPage, "MAD disponible", "500,00 MAD");

      // Offer 350 AM: hold 380 AM (350 + 30 shipping), fee 2 AM.
      await buyerPage.goto(`/annonces/${listingId}`);
      await expectPageShell(buyerPage);
      await buyerPage.getByRole("link", { name: "Faire une offre", exact: true }).click();
      await expect(buyerPage).toHaveURL(new RegExp(`/annonces/${listingId}/offrir(?:[?#]|$)`));
      await expectPageShell(buyerPage);
      await expect(
        buyerPage.getByRole("heading", { name: /Faire une offre/i }).first(),
      ).toBeVisible();
      for (const label of ["Offre minimum", "Frais de livraison", "Frais de service", "Retenue"]) {
        await expect(buyerPage.getByText(label, { exact: true }).first()).toBeVisible();
      }
      await expectAmount(buyerPage, "250,00");
      await expectAmount(buyerPage, "2,00");
      const offerForm = formWithButton(buyerPage, "Envoyer l'offre");
      await expectHiddenFormFields(offerForm);
      await buyerPage.getByLabel("Montant de l'offre (AM)", { exact: true }).fill("350");
      await offerForm.getByRole("button", { name: "Envoyer l'offre", exact: true }).click();
      await expectPageShell(buyerPage);
      await expect(buyerPage.getByText(/Offre envoyée/i).first()).toBeVisible();

      await buyerPage.goto("/offres");
      await expectPageShell(buyerPage);
      const offerEntryRow = listEntry(buyerPage, listingTitle);
      await expect(offerEntryRow).toBeVisible();
      await expect(offerEntryRow).toContainText("En attente");
      const offerHref = await offerEntryRow
        .getByRole("link", { name: listingTitle, exact: true })
        .getAttribute("href");
      if (offerHref === null) {
        throw new Error("The buyer offer row has no link href");
      }
      const offerId = idFromHref(offerHref, "/offres");

      await buyerPage.goto(`/offres/${offerId}`);
      await expectPageShell(buyerPage);
      await expect(
        buyerPage.getByRole("heading", { name: "Détail de l'offre", exact: true }),
      ).toBeVisible();
      await expect(buyerPage.getByText("En attente", { exact: true }).first()).toBeVisible();
      await expectAmount(buyerPage, "350,00");
      await expectAmount(buyerPage, "380,00");
      await expectWallet(buyerPage, { amAvailable: "117,00 AM", held: "380,00 AM" });

      // The price drop is disabled on this fixture: the ask stays 450 AM.
      await buyerPage.goto(`/annonces/${listingId}`);
      await expectPageShell(buyerPage);
      await expectAmount(buyerPage, "450,00");
      await expect(buyerPage.getByText(/\b1\s*offre\b/i).first()).toBeVisible();

      // Seller counters at 400 AM: no new fee, the hold does not move.
      const sellerPage = seller.page;
      await sellerPage.goto("/vendre/offres");
      await expectPageShell(sellerPage);
      const sellerEntry = listEntry(sellerPage, listingTitle);
      await expect(sellerEntry).toBeVisible();
      await expect(sellerEntry).toContainText("En attente");
      await control(sellerEntry, "Faire une contre-offre").click();
      await expect(sellerPage).toHaveURL(new RegExp(`/vendre/offres/${offerId}/contre(?:[?#]|$)`));
      await expectPageShell(sellerPage);
      await expectAmount(sellerPage, "350,00");
      await expectAmount(sellerPage, "450,00");
      const counterForm = formWithButton(sellerPage, "Envoyer la contre-offre");
      await expectHiddenFormFields(counterForm);
      await sellerPage.getByLabel("Montant de la contre-offre (AM)", { exact: true }).fill("400");
      await counterForm
        .getByRole("button", { name: "Envoyer la contre-offre", exact: true })
        .click();
      await expectPageShell(sellerPage);
      await expect(sellerPage.getByText(/Contre-offre envoyée/i).first()).toBeVisible();

      await expectWallet(buyerPage, { amAvailable: "117,00 AM", held: "380,00 AM" });

      // Buyer accepts the counter: only the 50 AM difference joins the hold,
      // escrow becomes 430 AM (400 + 30), the 2 AM fee is unchanged.
      await buyerPage.goto("/offres");
      await expectPageShell(buyerPage);
      const counteredEntry = listEntry(buyerPage, listingTitle);
      await expect(counteredEntry).toContainText("Contre-offerte");
      // The list row links straight to the counter, so reach the response
      // page through the countered parent detail, as a buyer would from the
      // offer history: parent → "Voir la contre-offre" → response page.
      await buyerPage.goto(`/offres/${offerId}`);
      await expectPageShell(buyerPage);
      await expect(buyerPage.getByText("Contre-offerte", { exact: true }).first()).toBeVisible();
      await buyerPage.getByRole("link", { name: "Voir la contre-offre", exact: true }).click();
      await expectPageShell(buyerPage);
      await expect(
        buyerPage.getByRole("heading", { name: /Répondre à la contre-offre/i }).first(),
      ).toBeVisible();
      await expectAmount(buyerPage, "350,00");
      await expectAmount(buyerPage, "400,00");
      const acceptForm = formWithButton(buyerPage, "Accepter la contre-offre");
      await expectHiddenFormFields(acceptForm);
      await acceptForm
        .getByRole("button", { name: "Accepter la contre-offre", exact: true })
        .click();
      await expectPageShell(buyerPage);
      await expect(buyerPage.getByText(/Contre-offre acceptée/i).first()).toBeVisible();

      await expectWallet(buyerPage, {
        amAvailable: "67,00 AM",
        held: "0,00 AM",
        escrow: "430,00 AM",
      });

      await buyerPage.goto("/commandes");
      await expectPageShell(buyerPage);
      const orderEntryRow = listEntry(buyerPage, listingTitle);
      await expect(orderEntryRow).toBeVisible();
      const orderHref = await orderEntryRow
        .getByRole("link", { name: listingTitle, exact: true })
        .or(buyerPage.locator("a[href^='/commandes/']"))
        .first()
        .getAttribute("href");
      if (orderHref === null) {
        throw new Error("The buyer order row has no link href");
      }
      const orderId = idFromHref(orderHref, "/commandes");

      await buyerPage.goto(`/commandes/${orderId}`);
      await expectPageShell(buyerPage);
      await expectStatusBadge(buyerPage, "Séquestre");
      await expect(priceRow(buyerPage, "Prix de l'article")).toContainText(amountPattern("400,00"));
      await expect(priceRow(buyerPage, "Frais de livraison")).toContainText(amountPattern("30,00"));
      await expect(priceRow(buyerPage, "Total")).toContainText(amountPattern("430,00"));
      await expect(priceRow(buyerPage, "Frais de service")).toContainText(amountPattern("2,00"));
      await expect(priceRow(buyerPage, "Séquestre")).toContainText(amountPattern("430,00"));

      await buyerPage.goto(`/annonces/${listingId}`);
      await expectPageShell(buyerPage);
      await expect(buyerPage.getByText(/plus active|vendue/i).first()).toBeVisible();
      await expect(control(buyerPage, "Acheter maintenant")).toHaveCount(0);
      await expect(control(buyerPage, "Faire une offre")).toHaveCount(0);

      // Seller ships with carrier and tracking.
      await sellerPage.goto(`/commandes/${orderId}`);
      await expectPageShell(sellerPage);
      await expectStatusBadge(sellerPage, "Séquestre");
      const shipForm = formWithButton(sellerPage, "Expédier");
      await expectHiddenFormFields(shipForm);
      await sellerPage.getByLabel("Transporteur", { exact: true }).fill("Amana");
      await sellerPage.getByLabel("Numéro de suivi", { exact: true }).fill("LOOP-12345");
      await shipForm.getByRole("button", { name: "Expédier", exact: true }).click();
      await expectPageShell(sellerPage);
      await expectFlash(sellerPage, /expédi/i);
      await expectStatusBadge(sellerPage, "Expédiée");
      await expect(priceRow(sellerPage, "Transporteur")).toContainText("Amana");
      await expect(priceRow(sellerPage, "Numéro de suivi")).toContainText("LOOP-12345");

      // Buyer confirms delivery: the seven-day dispute window opens.
      await buyerPage.goto(`/commandes/${orderId}`);
      await expectPageShell(buyerPage);
      await expectStatusBadge(buyerPage, "Expédiée");
      const confirmForm = formWithButton(buyerPage, "Confirmer la réception");
      await expectHiddenFormFields(confirmForm);
      await confirmForm
        .getByRole("button", { name: "Confirmer la réception", exact: true })
        .click();
      await expectPageShell(buyerPage);
      await expectStatusBadge(buyerPage, "Livrée");
      await expect(
        buyerPage.getByRole("link", { name: "Ouvrir un litige", exact: true }),
      ).toBeVisible();
      await expect(priceRow(buyerPage, "Séquestre")).toContainText(amountPattern("430,00"));

      // Admin time travel: 7 days, sweep releases the escrow, clock resets.
      // The released state persists after the reset, so assert it afterwards
      // and keep the advanced window to the advance+reset round-trip.
      await advanceSevenDays(admin.page);
      await buyerPage.goto(`/commandes/${orderId}`);
      await expectPageShell(buyerPage);
      await expectStatusBadge(buyerPage, "Terminée");
      await expect(priceRow(buyerPage, "Séquestre")).toContainText(amountPattern("0,00"));
      await expect(buyerPage.locator(".order-timeline")).toContainText(
        "Séquestre versé au vendeur",
      );
      await expectWallet(sellerPage, { amAvailable: "430,00 AM", escrow: "0,00 AM" });

      // Buyer reviews the completed order; the rating shows everywhere.
      await buyerPage.goto(`/commandes/${orderId}`);
      await expectPageShell(buyerPage);
      await expectStatusBadge(buyerPage, "Terminée");
      await buyerPage.getByRole("link", { name: "Laisser un avis", exact: true }).click();
      await expectPageShell(buyerPage);
      await expect(
        buyerPage.getByRole("heading", { level: 1, name: "Laisser un avis", exact: true }),
      ).toBeVisible();
      await expect(
        buyerPage.getByText("Note actuelle : aucun avis pour le moment", { exact: true }),
      ).toBeVisible();
      await buyerPage.getByLabel("Note", { exact: true }).selectOption("5");
      await buyerPage.getByLabel("Commentaire (facultatif)", { exact: true }).fill(reviewComment);
      await formWithButton(buyerPage, "Publier l'avis")
        .getByRole("button", { name: "Publier l'avis", exact: true })
        .click();
      await expectPageShell(buyerPage);
      await expect(buyerPage).toHaveURL(new RegExp(`/commandes/${orderId}(?:[?#]|$)`));
      await expect(buyerPage.getByText(reviewComment, { exact: true })).toBeVisible();
      await expect(buyerPage.getByText("5,0 / 5", { exact: true }).first()).toBeVisible();
      await expect(buyerPage.locator(".order-timeline")).toContainText("Avis reçu");

      await buyerPage.goto(`/annonces/${listingId}`);
      await expectPageShell(buyerPage);
      await expect(buyerPage.locator(".seller-rating").first()).toHaveText("5,0 / 5 — 1 avis");
      await expect(buyerPage.locator(".seller-stars").first()).toHaveText("★★★★★");

      await buyerPage.getByRole("link", { name: "Voir le profil du vendeur" }).click();
      await expect(buyerPage).toHaveURL(/\/vendeurs\//);
      await expectPageShell(buyerPage);
      await expect(buyerPage.locator(".seller-rating").first()).toHaveText("5,0 / 5 — 1 avis");
      await expect(buyerPage.locator(".seller-stars").first()).toHaveText("★★★★★");
      await expectStat(buyerPage, "Avis", "1");
      await expectStat(buyerPage, "Articles vendus", "1");

      expectNoPageProblems(buyer.problems);
      expectNoPageProblems(seller.problems);
      expectNoPageProblems(admin.problems);
    } finally {
      await releaseClockLock();
      await closeActor(buyer);
      await closeActor(seller);
      await closeActor(admin);
    }
  });

  test("boucle achat immédiat : prix, frais de 1 AM, séquestre et annonce vendue", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const current = project();
    const scenario: E2EFullLoopScenario = "buy-now";
    const listingId = fullLoopListingId(scenario, current);
    const listingTitle = fullLoopListingTitle(scenario, current);

    let buyer: Actor | null = null;
    let seller: Actor | null = null;
    try {
      buyer = await loginActor(browser, fullLoopBuyerEmail(scenario, current));
      const buyerPage = buyer.page;

      // Seeded setup: 2 000 MAD converted once, so 1 999 AM available, 0 MAD.
      await expectWallet(buyerPage, {
        mad: "0,00 MAD",
        amAvailable: /^1[.\s\u00a0\u202f]?999,00 AM$/,
        held: "0,00 AM",
        escrow: "0,00 AM",
      });

      await buyerPage.goto(`/annonces/${listingId}`);
      await expectPageShell(buyerPage);
      await expect(buyerPage.getByRole("heading", { level: 1, name: listingTitle })).toBeVisible();
      await expectAmount(buyerPage, "500,00");
      await expectAmount(buyerPage, "250,00");
      await expect(
        buyerPage.getByRole("link", { name: "Acheter maintenant", exact: true }),
      ).toBeVisible();
      await buyerPage.getByRole("link", { name: "Acheter maintenant", exact: true }).click();
      await expect(buyerPage).toHaveURL(new RegExp(`/annonces/${listingId}/acheter(?:[?#]|$)`));
      await expectPageShell(buyerPage);
      await expect(
        buyerPage.getByRole("heading", { name: "Acheter maintenant", exact: true }),
      ).toBeVisible();
      for (const label of ["Prix demandé", "Frais de livraison", "Frais de service", "Total"]) {
        await expect(buyerPage.getByText(label, { exact: true }).first()).toBeVisible();
      }
      await expectAmount(buyerPage, "500,00");
      await expectAmount(buyerPage, "30,00");
      await expectAmount(buyerPage, "1,00");
      await expectAmount(buyerPage, "531,00");

      const form = formWithButton(buyerPage, "Confirmer l'achat");
      await expectHiddenFormFields(form);
      await form.getByRole("button", { name: "Confirmer l'achat", exact: true }).click();
      await expectPageShell(buyerPage);
      await expect(buyerPage.getByText(/Achat immédiat confirmé/i).first()).toBeVisible();

      await buyerPage.goto("/commandes");
      await expectPageShell(buyerPage);
      const entry = listEntry(buyerPage, listingTitle);
      await expect(entry).toBeVisible();
      await expect(entry).toContainText("Séquestre");
      const href = await buyerPage.locator("a[href^='/commandes/']").first().getAttribute("href");
      if (href === null) {
        throw new Error("The operations list has no order link");
      }
      const orderId = idFromHref(href, "/commandes");

      await buyerPage.goto(`/commandes/${orderId}`);
      await expectPageShell(buyerPage);
      await expectStatusBadge(buyerPage, "Séquestre");
      await expect(priceRow(buyerPage, "Prix de l'article")).toContainText(amountPattern("500,00"));
      await expect(priceRow(buyerPage, "Frais de livraison")).toContainText(amountPattern("30,00"));
      await expect(priceRow(buyerPage, "Total")).toContainText(amountPattern("530,00"));
      await expect(priceRow(buyerPage, "Frais de service")).toContainText(amountPattern("1,00"));
      await expect(priceRow(buyerPage, "Séquestre")).toContainText(amountPattern("530,00"));

      // 1 999 − 531 = 1 468 AM available; the seller is paid only after the
      // dispute window, so their wallet is still at zero.
      await expectWallet(buyerPage, {
        amAvailable: /^1[.\s\u00a0\u202f]?468,00 AM$/,
        held: "0,00 AM",
        escrow: "530,00 AM",
      });

      await buyerPage.goto(`/annonces/${listingId}`);
      await expectPageShell(buyerPage);
      await expect(buyerPage.getByText(/plus active|vendue/i).first()).toBeVisible();
      await expect(control(buyerPage, "Acheter maintenant")).toHaveCount(0);
      await expect(control(buyerPage, "Faire une offre")).toHaveCount(0);

      seller = await loginActor(browser, fullLoopSellerEmail(scenario, current));
      await expectWallet(seller.page, { amAvailable: "0,00 AM", escrow: "0,00 AM" });

      expectNoPageProblems(buyer.problems);
      expectNoPageProblems(seller.problems);
    } finally {
      await closeActor(buyer);
      await closeActor(seller);
    }
  });

  test("boucle annulations : l'acheteur annule avant expédition, puis le défaut d'expédition annule automatiquement", async ({
    browser,
  }) => {
    test.setTimeout(300_000);
    const current = project();
    await acquireClockLock();
    try {
      // --- Buyer cancels before shipment: escrow refunded, 1 AM fee kept. ---
      const cancelScenario: E2EFullLoopScenario = "buyer-cancel";
      let cancelBuyer: Actor | null = null;
      try {
        cancelBuyer = await loginActor(browser, fullLoopBuyerEmail(cancelScenario, current));
        const page = cancelBuyer.page;
        const listingId = fullLoopListingId(cancelScenario, current);
        const listingTitle = fullLoopListingTitle(cancelScenario, current);

        await expectWallet(page, { amAvailable: "999,00 AM", escrow: "0,00 AM" });
        await page.goto(`/annonces/${listingId}`);
        await expectPageShell(page);
        await page.getByRole("link", { name: "Acheter maintenant", exact: true }).click();
        await expectPageShell(page);
        await expectAmount(page, "421,00");
        await formWithButton(page, "Confirmer l'achat")
          .getByRole("button", { name: "Confirmer l'achat", exact: true })
          .click();
        await expectPageShell(page);
        await expect(page.getByText(/Achat immédiat confirmé/i).first()).toBeVisible();

        await page.goto("/commandes");
        await expectPageShell(page);
        const entry = listEntry(page, listingTitle);
        await expect(entry).toBeVisible();
        const href = await page.locator("a[href^='/commandes/']").first().getAttribute("href");
        if (href === null) {
          throw new Error("The operations list has no order link");
        }
        const orderId = idFromHref(href, "/commandes");

        await page.goto(`/commandes/${orderId}`);
        await expectPageShell(page);
        await expectStatusBadge(page, "Séquestre");
        await expect(priceRow(page, "Séquestre")).toContainText(amountPattern("420,00"));

        await page.getByRole("link", { name: "Annuler la commande", exact: true }).click();
        await expectPageShell(page);
        await expect(
          page.getByRole("heading", { level: 1, name: "Annuler la commande", exact: true }),
        ).toBeVisible();
        await expect(priceRow(page, "Total")).toContainText(amountPattern("420,00"));
        await expect(priceRow(page, "Séquestre")).toContainText(amountPattern("420,00"));
        await expect(page.getByText(/rembourse le montant sous séquestre/i).first()).toBeVisible();
        await expect(page.getByText(/frais de service restent acquis/i).first()).toBeVisible();
        const cancelForm = formWithButton(page, "Confirmer l'annulation");
        await expectHiddenFormFields(cancelForm);
        await cancelForm
          .getByRole("button", { name: "Confirmer l'annulation", exact: true })
          .click();
        await expectPageShell(page);
        await expectFlash(page, /annul/i);
        await expectStatusBadge(page, "Annulée");
        await expect(priceRow(page, "Séquestre")).toContainText(amountPattern("0,00"));
        await expect(page.locator(".order-timeline").locator("li")).toHaveCount(2);
        await expect(page.locator(".order-timeline")).toContainText("Commande annulée");

        // 999 − 1 AM fee kept = 998 AM available, nothing left in escrow.
        await expectWallet(page, { amAvailable: "998,00 AM", held: "0,00 AM", escrow: "0,00 AM" });
        expectNoPageProblems(cancelBuyer.problems);
      } finally {
        await closeActor(cancelBuyer);
      }

      // --- Seller never ships: past the deadline the sweep auto-cancels. ---
      const noShipScenario: E2EFullLoopScenario = "no-ship";
      let noShipBuyer: Actor | null = null;
      let admin: Actor | null = null;
      let noShipSeller: Actor | null = null;
      try {
        noShipBuyer = await loginActor(browser, fullLoopBuyerEmail(noShipScenario, current));
        const page = noShipBuyer.page;
        const listingId = fullLoopListingId(noShipScenario, current);
        const listingTitle = fullLoopListingTitle(noShipScenario, current);

        await page.goto(`/annonces/${listingId}`);
        await expectPageShell(page);
        await page.getByRole("link", { name: "Acheter maintenant", exact: true }).click();
        await expectPageShell(page);
        await formWithButton(page, "Confirmer l'achat")
          .getByRole("button", { name: "Confirmer l'achat", exact: true })
          .click();
        await expectPageShell(page);
        await expect(page.getByText(/Achat immédiat confirmé/i).first()).toBeVisible();

        await page.goto("/commandes");
        await expectPageShell(page);
        const entry = listEntry(page, listingTitle);
        await expect(entry).toBeVisible();
        const href = await page.locator("a[href^='/commandes/']").first().getAttribute("href");
        if (href === null) {
          throw new Error("The operations list has no order link");
        }
        const orderId = idFromHref(href, "/commandes");

        await page.goto(`/commandes/${orderId}`);
        await expectPageShell(page);
        await expectStatusBadge(page, "Séquestre");
        await expect(priceRow(page, "Séquestre")).toContainText(amountPattern("420,00"));

        admin = await loginActor(browser, E2E_ADMIN_EMAIL);
        await advanceSevenDays(admin.page);
        await page.goto(`/commandes/${orderId}`);
        await expectPageShell(page);
        await expectStatusBadge(page, "Annulée");
        await expect(priceRow(page, "Séquestre")).toContainText(amountPattern("0,00"));
        await expect(page.locator(".order-timeline")).toContainText("Commande annulée");
        await expectWallet(page, { amAvailable: "998,00 AM", escrow: "0,00 AM" });

        noShipSeller = await loginActor(browser, fullLoopSellerEmail(noShipScenario, current));
        await expectWallet(noShipSeller.page, { amAvailable: "0,00 AM", escrow: "0,00 AM" });

        expectNoPageProblems(noShipBuyer.problems);
        expectNoPageProblems(admin.problems);
        expectNoPageProblems(noShipSeller.problems);
      } finally {
        await closeActor(noShipBuyer);
        await closeActor(admin);
        await closeActor(noShipSeller);
      }
    } finally {
      await releaseClockLock();
    }
  });

  test("boucle litiges : remboursement, versement au vendeur et partage avec reste impair", async ({
    browser,
  }) => {
    test.setTimeout(300_000);
    const current = project();

    const resolutions = [
      {
        scenario: "dispute-refund" as E2EFullLoopScenario,
        total: "530,00",
        decisionPattern: /rembours/i,
        disputeBadge: "Remboursé",
        orderBadge: "Remboursée",
        buyerAfter: "530,00 AM",
        sellerAfter: "0,00 AM",
        note: "Article non conforme, remboursement accepté pour la boucle complète.",
      },
      {
        scenario: "dispute-release" as E2EFullLoopScenario,
        total: "630,00",
        decisionPattern: /vers|libér|vendeur/i,
        disputeBadge: "Versé au vendeur",
        orderBadge: "Terminée",
        buyerAfter: "0,00 AM",
        sellerAfter: "630,00 AM",
        note: "Preuves de livraison fournies, versement au vendeur pour la boucle.",
      },
      {
        scenario: "dispute-split" as E2EFullLoopScenario,
        total: "480,01",
        decisionPattern: /partag/i,
        disputeBadge: "Partagé",
        orderBadge: "Partagée",
        buyerAfter: "240,00 AM",
        sellerAfter: "240,01 AM",
        note: "Partage du séquestre entre les deux parties pour la boucle.",
      },
    ] as const;

    let admin: Actor | null = null;
    try {
      admin = await loginActor(browser, E2E_ADMIN_EMAIL);
      const adminPage = admin.page;

      for (const resolution of resolutions) {
        const { scenario } = resolution;
        const orderId = fullLoopOrderId(scenario, current);
        let buyer: Actor | null = null;
        let seller: Actor | null = null;
        try {
          buyer = await loginActor(browser, fullLoopBuyerEmail(scenario, current));
          const buyerPage = buyer.page;

          await expectWallet(buyerPage, {
            amAvailable: "0,00 AM",
            escrow: `${resolution.total} AM`,
          });
          await buyerPage.goto(`/commandes/${orderId}`);
          await expectPageShell(buyerPage);
          await expectStatusBadge(buyerPage, "Livrée");
          await expect(priceRow(buyerPage, "Total")).toContainText(amountPattern(resolution.total));
          await expect(priceRow(buyerPage, "Séquestre")).toContainText(
            amountPattern(resolution.total),
          );

          // The buyer opens the dispute through the UI form.
          await buyerPage.getByRole("link", { name: "Ouvrir un litige", exact: true }).click();
          await expectPageShell(buyerPage);
          await expect(
            buyerPage.getByRole("heading", { level: 1, name: "Ouvrir un litige", exact: true }),
          ).toBeVisible();
          const description = `La boucle ${scenario} présente un défaut constaté à la réception du colis.`;
          await selectFrenchOption(buyerPage.getByLabel("Motif", { exact: true }), /conforme/i);
          await buyerPage.getByLabel("Description", { exact: true }).fill(description);
          const disputeForm = formWithButton(buyerPage, "Ouvrir le litige");
          await expectHiddenFormFields(disputeForm);
          await disputeForm.getByRole("button", { name: "Ouvrir le litige", exact: true }).click();
          await expectPageShell(buyerPage);
          await expect(buyerPage).toHaveURL(/\/litiges\/[^/?#]+(?:[?#]|$)/);
          const disputeId = idFromHref(new URL(buyerPage.url()).pathname, "/litiges");
          await expect(
            buyerPage.getByRole("heading", { level: 1, name: "Litige", exact: true }),
          ).toBeVisible();
          await expectStatusBadge(buyerPage, "Ouvert");
          await expect(buyerPage.getByText(description, { exact: true })).toBeVisible();

          // The admin resolves through the UI resolution form.
          await adminPage.goto(`/litiges/${disputeId}`);
          await expectPageShell(adminPage);
          await expectStatusBadge(adminPage, "Ouvert");
          const decision = adminPage.getByLabel("Décision", { exact: true });
          await expect(decision).toBeVisible();
          await selectFrenchOption(decision, resolution.decisionPattern);
          await adminPage.getByLabel("Note", { exact: true }).fill(resolution.note);
          const resolveForm = formWithButton(adminPage, "Résoudre le litige");
          await expectHiddenFormFields(resolveForm);
          await resolveForm
            .getByRole("button", { name: "Résoudre le litige", exact: true })
            .click();
          await expectPageShell(adminPage);
          await expect(adminPage).toHaveURL(new RegExp(`/litiges/${disputeId}(?:[?#]|$)`));
          await expectStatusBadge(adminPage, resolution.disputeBadge);
          await expect(adminPage.getByText(resolution.note, { exact: true })).toBeVisible();
          await expect(control(adminPage, "Résoudre le litige")).toHaveCount(0);

          // Order page: terminal status, zero escrow, exact wallet credits.
          await buyerPage.goto(`/commandes/${orderId}`);
          await expectPageShell(buyerPage);
          await expectStatusBadge(buyerPage, resolution.orderBadge);
          await expect(priceRow(buyerPage, "Séquestre")).toContainText(amountPattern("0,00"));
          await expectWallet(buyerPage, {
            amAvailable: resolution.buyerAfter,
            escrow: "0,00 AM",
          });

          seller = await loginActor(browser, fullLoopSellerEmail(scenario, current));
          await expectWallet(seller.page, {
            amAvailable: resolution.sellerAfter,
            escrow: "0,00 AM",
          });

          expectNoPageProblems(buyer.problems);
          expectNoPageProblems(seller.problems);
        } finally {
          await closeActor(buyer);
          await closeActor(seller);
        }
      }

      expectNoPageProblems(admin.problems);
    } finally {
      await closeActor(admin);
    }
  });
});
