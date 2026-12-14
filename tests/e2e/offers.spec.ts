import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  E2E_BASE_URL,
  E2E_OFFERS_NON_KYC_EMAIL,
  E2E_OFFERS_PASSWORD,
  offerCounterRowId,
  offerListingId,
  offerListingTitle,
  offerRowId,
  offerSellerEmail,
  offerUserEmail,
} from "./env.js";
import { expectNoPageProblems, expectPageShell, login, watchPage } from "./support.js";

// M5-07 offer and Buy Now UI contract (manager-defined, PLAN.md §5.3–§5.5, §11,
// docs/API.md §7–§8, D-26):
// - French, server-rendered offer/Buy Now/list/counter pages with accessible labels.
// - Anonymous visitors are redirected to /connexion with a next target; non-KYC users
//   see the French identity notice and no transaction form; non-parties get a 403 page.
// - Every POST form carries a CSRF token and an idempotency key and works without JS.
// - Offer and Buy Now previews show the listing minimum, shipping, fee, hold and total.
// - Buyer and seller lists expose the French status badges, actions and empty states.
// - Withdraw, counter, counter response, seller accept and seller reject all show the
//   documented French success notice and update the listing state.
// - No address field appears anywhere in these flows, and no page overflows at 390 px.
// - M9-02 pins the remaining offers acceptance: the buyer/seller detail pages
//   (amounts, expiry, no buyer-only actions for the seller), the countered
//   parent's link into the counter response page, an expired counter detail,
//   the seller counter form's French 403 for a non-seller, counter amount
//   validation, status filters on both lists (labelled "Statut" select plus a
//   "Filtrer" submit, option labels matching the French badges), no-JS
//   withdraw/counter/Buy Now chains, and 390 px overflow on the detail,
//   counter-response and Buy Now pages. Mutating/read-only M9-02 fixtures are
//   dedicated per-project seeds (env.ts/server.ts) so nothing here races the
//   shared M5-07 scenarios.

const OFFER_STATUS_PENDING = "En attente";
const OFFER_STATUS_COUNTERED = "Contre-offerte";
const OFFER_STATUS_WITHDRAWN = "Retirée";
const OFFER_STATUS_REJECTED = "Refusée";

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

function offerEntry(page: Page, title: string): Locator {
  return page
    .locator('tr, [role="row"], [role="listitem"], article, li')
    .filter({ hasText: title })
    .first();
}

function amountPattern(amount: string): RegExp {
  return new RegExp(`${amount.replace(/\./g, "\\.")}\\s*AM`, "i");
}

async function expectAmount(page: Page, amount: string): Promise<void> {
  await expect(page.getByText(amountPattern(amount)).first()).toBeVisible();
}

async function expectText(page: Page, pattern: RegExp): Promise<void> {
  await expect(page.getByText(pattern).first()).toBeVisible();
}

async function expectNotice(page: Page, pattern: RegExp): Promise<void> {
  await expect(page.getByText(pattern).first()).toBeVisible();
}

/**
 * Chromium logs a console error for an expected 4xx full-page navigation. Drop
 * only that resource-load line; every other console error still fails the test.
 */
function withoutExpectedResourceConsoleErrors(errors: string[], status: number): string[] {
  const pattern = new RegExp(
    `^Failed to load resource: the server responded with a status of ${status} \\(`,
  );
  return errors.filter((line) => !pattern.test(line));
}

async function expectNoHorizontalOverflow(page: Page, path: string): Promise<void> {
  const overflow = (await page.evaluate(
    "document.documentElement.scrollWidth - document.documentElement.clientWidth",
  )) as number;
  expect(overflow, `horizontal overflow on ${path}`).toBeLessThanOrEqual(1);
}

async function expectNoAddressFields(page: Page): Promise<void> {
  const offenders = (await page.evaluate(`(() => {
    const pattern = /adresse|address|postal|code postal|\\brue\\b|\\bstreet\\b|\\bzip\\b/i;
    const controls = Array.from(document.querySelectorAll("input, select, textarea"));

    return controls
      .filter((element) => element.type !== "hidden")
      .filter((element) => {
        const labels = element.labels
          ? Array.from(element.labels).map((label) => label.textContent || "")
          : [];
        const values = [
          element.getAttribute("name"),
          element.id,
          element.getAttribute("placeholder"),
          element.getAttribute("aria-label"),
          element.getAttribute("autocomplete"),
          ...labels,
        ];
        return values.some((value) => value !== null && pattern.test(value));
      })
      .map((element) => element.outerHTML.slice(0, 160));
  })()`)) as string[];

  expect(offenders, "address-like form controls").toEqual([]);
  await expect(page.getByText(/adresse (?:de )?livraison|adresse postale/i)).toHaveCount(0);
}

async function expectLoginRedirect(page: Page, nextPath: string): Promise<void> {
  await expect(page).toHaveURL((url) => {
    if (url.pathname !== "/connexion") {
      return false;
    }
    return url.searchParams.get("next") === nextPath;
  });
}

async function loginOffersUser(page: Page, role: string, scenario: string): Promise<void> {
  await login(page, offerUserEmail(role, scenario, project()), E2E_OFFERS_PASSWORD);
}

/**
 * Apply a list status filter through its UI contract: a select labelled with
 * "Statut" whose option labels are the French status badges, submitted with
 * the "Filtrer" button. The query parameter name is the implementer's choice.
 */
async function applyStatusFilter(page: Page, statusLabel: string): Promise<void> {
  await page.getByLabel(/statut/i).selectOption({ label: statusLabel });
  await page.getByRole("button", { name: "Filtrer", exact: true }).click();
  await expectPageShell(page);
}

test("anonymous visitors are redirected to login with a next target from every offer page", async ({
  page,
}) => {
  const currentProject = project();
  const problems = watchPage(page);
  const targets = [
    `/annonces/${offerListingId("happy", currentProject)}/offrir`,
    `/annonces/${offerListingId("buy-now", currentProject)}/acheter`,
    "/offres",
    `/offres/${offerRowId("withdraw", currentProject)}`,
    "/vendre/offres",
    `/vendre/offres/${offerRowId("sell-counter", currentProject)}/contre`,
  ];

  for (const target of targets) {
    await page.goto(target);
    await expectLoginRedirect(page, target);
    await expectPageShell(page);
  }

  expectNoPageProblems(problems);
});

test("non-KYC users see a French identity notice and no offer, Buy Now, or seller transaction form", async ({
  page,
}) => {
  const currentProject = project();
  const problems = watchPage(page);
  await login(page, E2E_OFFERS_NON_KYC_EMAIL, E2E_OFFERS_PASSWORD);

  const offerPath = `/annonces/${offerListingId("happy", currentProject)}/offrir`;
  await page.goto(offerPath);
  await expectPageShell(page);
  await expect(page.getByText(/vérification d['’]identité.*requise/i).first()).toBeVisible();
  await expect(page.locator('main a[href^="/kyc"]').first()).toBeVisible();
  await expect(page.getByLabel("Montant de l'offre (AM)", { exact: true })).toHaveCount(0);
  await expect(control(page, "Envoyer l'offre")).toHaveCount(0);

  const buyPath = `/annonces/${offerListingId("buy-now", currentProject)}/acheter`;
  await page.goto(buyPath);
  await expectPageShell(page);
  await expect(page.getByText(/vérification d['’]identité.*requise/i).first()).toBeVisible();
  await expect(page.locator('main a[href^="/kyc"]').first()).toBeVisible();
  await expect(control(page, "Confirmer l'achat")).toHaveCount(0);

  await page.goto("/vendre/offres");
  await expectPageShell(page);
  await expect(page.getByText(/vérification d['’]identité.*requise/i).first()).toBeVisible();
  await expect(page.locator('main a[href^="/kyc"]').first()).toBeVisible();
  await expect(page.getByRole("table")).toHaveCount(0);
  await expect(control(page, "Accepter l'offre")).toHaveCount(0);
  await expect(control(page, "Refuser l'offre")).toHaveCount(0);
  await expect(control(page, "Faire une contre-offre")).toHaveCount(0);

  expectNoPageProblems(problems);
});

test("a non-party gets the French 403 page on another user's offer detail", async ({ page }) => {
  const currentProject = project();
  const problems = watchPage(page);
  await loginOffersUser(page, "observer", "idor");

  const response = await page.goto(`/offres/${offerRowId("withdraw", currentProject)}`);
  expect(response?.status()).toBe(403);
  await expectPageShell(page);
  await expect(page.getByText(/403|accès|autoris|interdit|refus/i).first()).toBeVisible();
  await expect(page.getByText(/600,00\s*AM/)).toHaveCount(0);
  expectNoPageProblems({
    consoleErrors: withoutExpectedResourceConsoleErrors(problems.consoleErrors, 403),
    failedRequests: problems.failedRequests.filter(
      (line) => !/GET .*\/offres\/.* — HTTP 403/.test(line),
    ),
  });
});

test("offer form shows minimum, shipping, fee, hold and total and creates a pending offer", async ({
  page,
}) => {
  const currentProject = project();
  const listingId = offerListingId("happy", currentProject);
  const listingTitle = offerListingTitle("happy", currentProject);
  const problems = watchPage(page);

  await loginOffersUser(page, "buyer", "happy");
  await page.goto(`/annonces/${listingId}/offrir`);
  await expectPageShell(page);

  await expect(page.getByRole("heading", { name: /Faire une offre/i }).first()).toBeVisible();
  await expect(page.getByLabel("Montant de l'offre (AM)", { exact: true })).toBeVisible();
  for (const label of [
    "Offre minimum",
    "Frais de livraison",
    "Frais de service",
    "Retenue",
    "Total si acceptée",
    /Économie par rapport à l['’]achat immédiat/,
  ]) {
    const pattern = typeof label === "string" ? new RegExp(label, "i") : label;
    await expect(page.getByText(pattern).first()).toBeVisible();
  }
  await expectAmount(page, "500,00");
  await expectAmount(page, "30,00");
  await expectAmount(page, "2,00");
  await expectNoAddressFields(page);

  const form = formWithButton(page, "Envoyer l'offre");
  await expectHiddenFormFields(form);
  await page.getByLabel("Montant de l'offre (AM)", { exact: true }).fill("600");
  await page.getByRole("button", { name: "Envoyer l'offre", exact: true }).click();
  await expectPageShell(page);
  await expectNotice(page, /Offre envoyée/i);
  await expectNoAddressFields(page);

  await page.goto("/offres");
  await expectPageShell(page);
  await expect(page.getByRole("heading", { name: "Mes offres", exact: true })).toBeVisible();
  const entry = offerEntry(page, listingTitle);
  await expect(entry).toBeVisible();
  await expect(entry).toContainText(OFFER_STATUS_PENDING);
  await expectNoAddressFields(page);

  await page.goto(`/annonces/${listingId}`);
  await expectPageShell(page);
  await expect(page.getByRole("heading", { level: 1, name: listingTitle })).toBeVisible();
  await expect(page.getByText(/\b1\s*offre\b/i).first()).toBeVisible();

  expectNoPageProblems(problems);
});

test("offer validation rejects below minimum and at or above ask without creating an offer", async ({
  page,
}) => {
  const currentProject = project();
  const listingId = offerListingId("validation", currentProject);
  const listingTitle = offerListingTitle("validation", currentProject);
  const problems = watchPage(page);

  await loginOffersUser(page, "buyer", "validation");
  await page.goto(`/annonces/${listingId}/offrir`);
  await expectPageShell(page);

  const amountInput = page.getByLabel("Montant de l'offre (AM)", { exact: true });
  const submit = page.getByRole("button", { name: "Envoyer l'offre", exact: true });

  await amountInput.fill("400");
  await submit.click();
  await expectPageShell(page);
  const belowMinimumError = page
    .getByRole("alert")
    .filter({ hasText: /montant|offre|minimum|prix|invalide|inférieur|demandé|doit/i })
    .first();
  await expect(belowMinimumError).toBeVisible();
  // The server-rendered preview must reflect the entered amount: 400 + 30 shipping,
  // 2 AM fee, and 599 AM saved against Buy Now at the 1,000 AM ask.
  await expectAmount(page, "430,00");
  await expectAmount(page, "432,00");
  await expectAmount(page, "599,00");

  for (const invalid of ["1000", "1200"]) {
    await page.getByLabel("Montant de l'offre (AM)", { exact: true }).fill(invalid);
    await page.getByRole("button", { name: "Envoyer l'offre", exact: true }).click();
    await expectPageShell(page);
    await expect(
      page
        .getByRole("alert")
        .filter({ hasText: /montant|offre|minimum|maximum|prix|invalide|demandé|doit/i })
        .first(),
    ).toBeVisible();
  }

  await page.goto("/offres");
  await expectPageShell(page);
  await expect(page.getByText("Aucune offre pour le moment.", { exact: true })).toBeVisible();

  await page.goto(`/annonces/${listingId}`);
  await expectPageShell(page);
  await expect(page.getByRole("heading", { level: 1, name: listingTitle })).toBeVisible();
  await expect(page.getByText(/aucune offre/i).first()).toBeVisible();

  expectNoPageProblems({
    consoleErrors: withoutExpectedResourceConsoleErrors(problems.consoleErrors, 422),
    failedRequests: problems.failedRequests.filter(
      (line) => !/POST .*\/offrir .*HTTP 4\d\d/.test(line),
    ),
  });
});

test("buyer withdraws a pending offer and sees the French success notice and withdrawn status", async ({
  page,
}) => {
  const currentProject = project();
  const offerId = offerRowId("withdraw", currentProject);
  const listingTitle = offerListingTitle("withdraw", currentProject);
  const problems = watchPage(page);

  await loginOffersUser(page, "buyer", "withdraw");
  await page.goto("/offres");
  await expectPageShell(page);
  await expect(page.getByRole("heading", { name: "Mes offres", exact: true })).toBeVisible();
  const entry = offerEntry(page, listingTitle);
  await expect(entry).toBeVisible();
  await expect(entry).toContainText(OFFER_STATUS_PENDING);
  await expectNoAddressFields(page);

  await page.goto(`/offres/${offerId}`);
  await expectPageShell(page);
  await expect(page.getByText(listingTitle).first()).toBeVisible();
  await expect(page.getByText(OFFER_STATUS_PENDING, { exact: true }).first()).toBeVisible();
  await expectNoAddressFields(page);

  const form = formWithButton(page, "Retirer l'offre");
  await expectHiddenFormFields(form);
  await form.getByRole("button", { name: "Retirer l'offre", exact: true }).click();
  await expectPageShell(page);
  await expectNotice(page, /Offre retirée/i);

  await page.goto("/offres");
  await expectPageShell(page);
  const withdrawn = offerEntry(page, listingTitle);
  await expect(withdrawn).toContainText(OFFER_STATUS_WITHDRAWN);

  expectNoPageProblems(problems);
});

test("Buy Now confirmation shows ask, shipping, 1 AM fee and total, then sells the listing", async ({
  browser,
  page,
}) => {
  const currentProject = project();
  const listingId = offerListingId("buy-now", currentProject);
  const listingTitle = offerListingTitle("buy-now", currentProject);
  const problems = watchPage(page);

  await loginOffersUser(page, "buyer", "buy-now");
  await page.goto(`/annonces/${listingId}`);
  await expectPageShell(page);
  await expect(page.getByRole("link", { name: "Acheter maintenant", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Acheter maintenant", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/annonces/${listingId}/acheter(?:[?#]|$)`));
  await expectPageShell(page);

  await expect(
    page.getByRole("heading", { name: "Acheter maintenant", exact: true }),
  ).toBeVisible();
  for (const label of ["Prix demandé", "Frais de livraison", "Frais de service", "Total"]) {
    await expect(page.getByText(new RegExp(label, "i")).first()).toBeVisible();
  }
  await expectAmount(page, "800,00");
  await expectAmount(page, "30,00");
  await expectAmount(page, "1,00");
  await expectAmount(page, "831,00");
  await expectNoAddressFields(page);

  const form = formWithButton(page, "Confirmer l'achat");
  await expectHiddenFormFields(form);
  await form.getByRole("button", { name: "Confirmer l'achat", exact: true }).click();
  await expectPageShell(page);
  await expectNotice(page, /Achat immédiat confirmé/i);

  await page.goto(`/annonces/${listingId}`);
  await expectPageShell(page);
  await expect(page.getByRole("heading", { level: 1, name: listingTitle })).toBeVisible();
  await expect(page.getByText(/plus active|vendue/i).first()).toBeVisible();
  await expect(control(page, "Acheter maintenant")).toHaveCount(0);
  await expect(control(page, "Faire une offre")).toHaveCount(0);

  const secondContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const secondPage = await secondContext.newPage();
  const secondProblems = watchPage(secondPage);
  try {
    await login(
      secondPage,
      offerUserEmail("observer", "buy-now", currentProject),
      E2E_OFFERS_PASSWORD,
    );
    await secondPage.goto(`/annonces/${listingId}`);
    await expectPageShell(secondPage);
    await expect(secondPage.getByText(/plus active|vendue/i).first()).toBeVisible();
    await expect(control(secondPage, "Acheter maintenant")).toHaveCount(0);
    await expect(control(secondPage, "Faire une offre")).toHaveCount(0);
    expectNoPageProblems(secondProblems);
  } finally {
    await secondContext.close();
  }

  expectNoPageProblems(problems);
});

test("seller counter form creates a counter and the buyer sees Contre-offerte", async ({
  browser,
  page,
}) => {
  const currentProject = project();
  const offerId = offerRowId("sell-counter", currentProject);
  const listingTitle = offerListingTitle("sell-counter", currentProject);
  const problems = watchPage(page);

  await login(page, offerSellerEmail(currentProject), E2E_OFFERS_PASSWORD);
  await page.goto("/vendre/offres");
  await expectPageShell(page);
  await expect(page.getByRole("heading", { name: "Offres reçues", exact: true })).toBeVisible();
  const entry = offerEntry(page, listingTitle);
  await expect(entry).toBeVisible();
  await expect(control(entry, "Accepter l'offre")).toBeVisible();
  await expect(control(entry, "Refuser l'offre")).toBeVisible();
  await expect(control(entry, "Faire une contre-offre")).toBeVisible();
  await expectNoAddressFields(page);

  await control(entry, "Faire une contre-offre").click();
  await expect(page).toHaveURL(new RegExp(`/vendre/offres/${offerId}/contre(?:[?#]|$)`));
  await expectPageShell(page);
  await expect(page.getByRole("heading", { name: /Contre-offre/i }).first()).toBeVisible();
  await expect(page.getByLabel("Montant de la contre-offre (AM)", { exact: true })).toBeVisible();
  await expectAmount(page, "600,00");
  await expectText(page, /1[.\s\u00a0\u202f]?000,00\s*AM/i);
  await expectNoAddressFields(page);

  const form = formWithButton(page, "Envoyer la contre-offre");
  await expectHiddenFormFields(form);
  await page.getByLabel("Montant de la contre-offre (AM)", { exact: true }).fill("700");
  await form.getByRole("button", { name: "Envoyer la contre-offre", exact: true }).click();
  await expectPageShell(page);
  await expectNotice(page, /Contre-offre envoyée/i);

  await page.goto("/vendre/offres");
  await expectPageShell(page);
  await expect(page.getByText("Contre-offre en attente", { exact: true }).first()).toBeVisible();

  const buyerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const buyerPage = await buyerContext.newPage();
  const buyerProblems = watchPage(buyerPage);
  try {
    await login(
      buyerPage,
      offerUserEmail("buyer", "sell-counter", currentProject),
      E2E_OFFERS_PASSWORD,
    );
    await buyerPage.goto("/offres");
    await expectPageShell(buyerPage);
    await expect(buyerPage.getByText(listingTitle).first()).toBeVisible();
    await expect(
      buyerPage.getByText(OFFER_STATUS_COUNTERED, { exact: true }).first(),
    ).toBeVisible();
    await expectNoAddressFields(buyerPage);
    expectNoPageProblems(buyerProblems);
  } finally {
    await buyerContext.close();
  }

  expectNoPageProblems(problems);
});

test("buyer rejects a seller counter from the counter response page", async ({ page }) => {
  const currentProject = project();
  const counterId = offerCounterRowId("counter-reject", currentProject);
  const problems = watchPage(page);

  await loginOffersUser(page, "buyer", "counter-reject");
  await page.goto(`/offres/${counterId}`);
  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { name: /Répondre à la contre-offre/i }).first(),
  ).toBeVisible();
  await expectAmount(page, "600,00");
  await expectAmount(page, "700,00");
  await expect(
    page.getByRole("button", { name: "Accepter la contre-offre", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Refuser la contre-offre", exact: true }),
  ).toBeVisible();
  await expectNoAddressFields(page);

  const form = formWithButton(page, "Refuser la contre-offre");
  await expectHiddenFormFields(form);
  await form.getByRole("button", { name: "Refuser la contre-offre", exact: true }).click();
  await expectPageShell(page);
  await expectNotice(page, /Contre-offre refusée/i);

  expectNoPageProblems(problems);
});

test("buyer accepts a seller counter, gets the notice, and the listing becomes sold", async ({
  page,
}) => {
  const currentProject = project();
  const counterId = offerCounterRowId("counter-accept", currentProject);
  const listingId = offerListingId("counter-accept", currentProject);
  const listingTitle = offerListingTitle("counter-accept", currentProject);
  const problems = watchPage(page);

  await loginOffersUser(page, "buyer", "counter-accept");
  await page.goto(`/offres/${counterId}`);
  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { name: /Répondre à la contre-offre/i }).first(),
  ).toBeVisible();
  await expectNoAddressFields(page);

  const form = formWithButton(page, "Accepter la contre-offre");
  await expectHiddenFormFields(form);
  await form.getByRole("button", { name: "Accepter la contre-offre", exact: true }).click();
  await expectPageShell(page);
  await expectNotice(page, /Contre-offre acceptée/i);

  await page.goto(`/annonces/${listingId}`);
  await expectPageShell(page);
  await expect(page.getByRole("heading", { level: 1, name: listingTitle })).toBeVisible();
  await expect(page.getByText(/plus active|vendue/i).first()).toBeVisible();
  await expect(control(page, "Acheter maintenant")).toHaveCount(0);
  await expect(control(page, "Faire une offre")).toHaveCount(0);

  expectNoPageProblems(problems);
});

test("seller accepts a pending offer, shows Offre acceptée, and closes the listing", async ({
  page,
}) => {
  const currentProject = project();
  const listingId = offerListingId("sell-accept", currentProject);
  const listingTitle = offerListingTitle("sell-accept", currentProject);
  const problems = watchPage(page);

  await login(page, offerSellerEmail(currentProject), E2E_OFFERS_PASSWORD);
  await page.goto("/vendre/offres");
  await expectPageShell(page);
  const entry = offerEntry(page, listingTitle);
  await expect(entry).toBeVisible();

  const form = formWithButton(entry, "Accepter l'offre");
  await expectHiddenFormFields(form);
  await form.getByRole("button", { name: "Accepter l'offre", exact: true }).click();
  await expectPageShell(page);
  await expectNotice(page, /Offre acceptée/i);

  await page.goto(`/annonces/${listingId}`);
  await expectPageShell(page);
  await expect(page.getByRole("heading", { level: 1, name: listingTitle })).toBeVisible();
  await expect(page.getByText(/plus active|vendue/i).first()).toBeVisible();
  await expect(control(page, "Acheter maintenant")).toHaveCount(0);
  await expect(control(page, "Faire une offre")).toHaveCount(0);

  expectNoPageProblems(problems);
});

test("seller rejects a pending offer, shows Offre refusée, and the buyer sees Refusée", async ({
  browser,
  page,
}) => {
  const currentProject = project();
  const listingTitle = offerListingTitle("sell-reject", currentProject);
  const problems = watchPage(page);

  await login(page, offerSellerEmail(currentProject), E2E_OFFERS_PASSWORD);
  await page.goto("/vendre/offres");
  await expectPageShell(page);
  const entry = offerEntry(page, listingTitle);
  await expect(entry).toBeVisible();

  const form = formWithButton(entry, "Refuser l'offre");
  await expectHiddenFormFields(form);
  await form.getByRole("button", { name: "Refuser l'offre", exact: true }).click();
  await expectPageShell(page);
  await expectNotice(page, /Offre refusée/i);

  const buyerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const buyerPage = await buyerContext.newPage();
  const buyerProblems = watchPage(buyerPage);
  try {
    await login(
      buyerPage,
      offerUserEmail("buyer", "sell-reject", currentProject),
      E2E_OFFERS_PASSWORD,
    );
    await buyerPage.goto("/offres");
    await expectPageShell(buyerPage);
    const rejected = offerEntry(buyerPage, listingTitle);
    await expect(rejected).toContainText(OFFER_STATUS_REJECTED);
    expectNoPageProblems(buyerProblems);
  } finally {
    await buyerContext.close();
  }

  expectNoPageProblems(problems);
});

test("buyer offers list renders the French accepted, expired, and cancelled statuses", async ({
  page,
}) => {
  const problems = watchPage(page);

  await loginOffersUser(page, "buyer", "statuses");
  await page.goto("/offres");
  await expectPageShell(page);
  await expect(page.getByRole("heading", { name: "Mes offres", exact: true })).toBeVisible();
  for (const status of ["Acceptée", "Expirée", "Annulée"]) {
    await expect(page.getByText(status, { exact: true }).first()).toBeVisible();
  }
  await expectNoAddressFields(page);

  expectNoPageProblems(problems);
});

test("buyer offers and seller received offers show their French empty states", async ({
  browser,
  page,
}) => {
  const currentProject = project();
  const buyerProblems = watchPage(page);

  await loginOffersUser(page, "buyer", "empty");
  await page.goto("/offres");
  await expectPageShell(page);
  await expect(page.getByRole("heading", { name: "Mes offres", exact: true })).toBeVisible();
  await expect(page.getByText("Aucune offre pour le moment.", { exact: true })).toBeVisible();
  await expectNoAddressFields(page);
  expectNoPageProblems(buyerProblems);

  const sellerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const sellerPage = await sellerContext.newPage();
  const sellerProblems = watchPage(sellerPage);
  try {
    await login(sellerPage, offerUserEmail("seller", "empty", currentProject), E2E_OFFERS_PASSWORD);
    await sellerPage.goto("/vendre/offres");
    await expectPageShell(sellerPage);
    await expect(
      sellerPage.getByRole("heading", { name: "Offres reçues", exact: true }),
    ).toBeVisible();
    await expect(
      sellerPage.getByText("Aucune offre reçue pour le moment.", { exact: true }),
    ).toBeVisible();
    await expectNoAddressFields(sellerPage);
    expectNoPageProblems(sellerProblems);
  } finally {
    await sellerContext.close();
  }
});

test("offer creation and seller rejection work with JavaScript disabled", async ({ browser }) => {
  const currentProject = project();
  const listingId = offerListingId("no-js", currentProject);
  const listingTitle = offerListingTitle("no-js", currentProject);

  const buyerContext = await browser.newContext({
    baseURL: E2E_BASE_URL,
    javaScriptEnabled: false,
  });
  const buyerPage = await buyerContext.newPage();
  const buyerProblems = watchPage(buyerPage);
  try {
    await login(buyerPage, offerUserEmail("buyer", "no-js", currentProject), E2E_OFFERS_PASSWORD);
    await buyerPage.goto(`/annonces/${listingId}/offrir`);
    await expectPageShell(buyerPage);
    await buyerPage.getByLabel("Montant de l'offre (AM)", { exact: true }).fill("600");
    await buyerPage.getByRole("button", { name: "Envoyer l'offre", exact: true }).click();
    await expectPageShell(buyerPage);
    await expectNotice(buyerPage, /Offre envoyée/i);

    await buyerPage.goto("/offres");
    await expectPageShell(buyerPage);
    const entry = offerEntry(buyerPage, listingTitle);
    await expect(entry).toContainText(OFFER_STATUS_PENDING);
    await expectNoAddressFields(buyerPage);
    expectNoPageProblems(buyerProblems);
  } finally {
    await buyerContext.close();
  }

  const sellerContext = await browser.newContext({
    baseURL: E2E_BASE_URL,
    javaScriptEnabled: false,
  });
  const sellerPage = await sellerContext.newPage();
  const sellerProblems = watchPage(sellerPage);
  try {
    await login(sellerPage, offerSellerEmail(currentProject), E2E_OFFERS_PASSWORD);
    await sellerPage.goto("/vendre/offres");
    await expectPageShell(sellerPage);
    const entry = offerEntry(sellerPage, listingTitle);
    await expect(entry).toBeVisible();
    await entry.getByRole("button", { name: "Refuser l'offre", exact: true }).click();
    await expectPageShell(sellerPage);
    await expectNotice(sellerPage, /Offre refusée/i);
    expectNoPageProblems(sellerProblems);
  } finally {
    await sellerContext.close();
  }
});

test("offer, buyer list, seller list and counter form have no horizontal overflow at 390 px", async ({
  browser,
  page,
}) => {
  const currentProject = project();
  const problems = watchPage(page);
  await loginOffersUser(page, "buyer", "mobile");
  await page.setViewportSize({ width: 390, height: 844 });

  const offerPath = `/annonces/${offerListingId("mobile", currentProject)}/offrir`;
  for (const path of [offerPath, "/offres"]) {
    await page.goto(path);
    await expectPageShell(page);
    await expectNoHorizontalOverflow(page, path);
  }
  await page.goto(offerPath);
  await expect(page.getByLabel("Montant de l'offre (AM)", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Envoyer l'offre", exact: true })).toBeVisible();
  await expectNoAddressFields(page);

  const sellerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const sellerPage = await sellerContext.newPage();
  const sellerProblems = watchPage(sellerPage);
  try {
    await login(sellerPage, offerSellerEmail(currentProject), E2E_OFFERS_PASSWORD);
    await sellerPage.setViewportSize({ width: 390, height: 844 });

    await sellerPage.goto("/vendre/offres");
    await expectPageShell(sellerPage);
    await expectNoHorizontalOverflow(sellerPage, "/vendre/offres");
    await expect(control(sellerPage, "Accepter l'offre").first()).toBeVisible();

    const counterPath = `/vendre/offres/${offerRowId("mobile", currentProject)}/contre`;
    await sellerPage.goto(counterPath);
    await expectPageShell(sellerPage);
    await expectNoHorizontalOverflow(sellerPage, counterPath);
    await expect(
      sellerPage.getByLabel("Montant de la contre-offre (AM)", { exact: true }),
    ).toBeVisible();
    await expect(
      sellerPage.getByRole("button", { name: "Envoyer la contre-offre", exact: true }),
    ).toBeVisible();
    await expectNoAddressFields(sellerPage);
    expectNoPageProblems(sellerProblems);
  } finally {
    await sellerContext.close();
  }

  expectNoPageProblems(problems);
});

test("buyer pending offer detail shows amount, shipping, fee, hold and expiry with the withdraw form", async ({
  page,
}) => {
  const currentProject = project();
  const problems = watchPage(page);

  await loginOffersUser(page, "buyer", "mobile");
  await page.goto(`/offres/${offerRowId("mobile", currentProject)}`);
  await expectPageShell(page);
  await expect(page.getByRole("heading", { name: "Détail de l'offre", exact: true })).toBeVisible();
  await expect(page.getByText(offerListingTitle("mobile", currentProject)).first()).toBeVisible();
  await expect(page.getByText(OFFER_STATUS_PENDING, { exact: true }).first()).toBeVisible();
  for (const label of [
    "Montant de l'offre",
    "Frais de livraison",
    "Frais de service",
    "Retenue",
    "Expiration",
  ]) {
    await expect(page.getByText(label, { exact: true }).first()).toBeVisible();
  }
  await expectAmount(page, "600,00");
  await expectAmount(page, "30,00");
  await expectAmount(page, "2,00");
  await expectAmount(page, "630,00");
  await expect(page.getByText(/\d{1,2}.*\d{4}/).first()).toBeVisible();
  await expectNoAddressFields(page);

  const form = formWithButton(page, "Retirer l'offre");
  await expectHiddenFormFields(form);
  await expect(form.getByRole("button", { name: "Retirer l'offre", exact: true })).toBeVisible();

  expectNoPageProblems(problems);
});

test("seller reaches the received offer detail from the seller list without buyer-only actions", async ({
  page,
}) => {
  const currentProject = project();
  const problems = watchPage(page);

  await login(page, offerSellerEmail(currentProject), E2E_OFFERS_PASSWORD);
  await page.goto("/vendre/offres");
  await expectPageShell(page);
  const entry = offerEntry(page, offerListingTitle("mobile", currentProject));
  await expect(entry).toBeVisible();
  await entry
    .getByRole("link", { name: offerListingTitle("mobile", currentProject), exact: true })
    .click();
  await expect(page).toHaveURL(
    new RegExp(`/offres/${offerRowId("mobile", currentProject)}(?:[?#]|$)`),
  );
  await expectPageShell(page);
  await expect(page.getByRole("heading", { name: "Détail de l'offre", exact: true })).toBeVisible();
  await expect(page.getByText(OFFER_STATUS_PENDING, { exact: true }).first()).toBeVisible();
  await expectAmount(page, "600,00");
  await expectAmount(page, "630,00");
  await expect(control(page, "Retirer l'offre")).toHaveCount(0);
  await expect(control(page, "Accepter la contre-offre")).toHaveCount(0);
  await expect(control(page, "Refuser la contre-offre")).toHaveCount(0);
  await expectNoAddressFields(page);

  expectNoPageProblems(problems);
});

test("buyer countered parent detail links into the pending counter response page", async ({
  page,
}) => {
  const currentProject = project();
  const problems = watchPage(page);

  await loginOffersUser(page, "buyer", "countered-detail");
  await page.goto(`/offres/${offerRowId("countered-detail", currentProject)}`);
  await expectPageShell(page);
  await expect(page.getByRole("heading", { name: "Détail de l'offre", exact: true })).toBeVisible();
  await expect(page.getByText(OFFER_STATUS_COUNTERED, { exact: true }).first()).toBeVisible();
  await expect(control(page, "Retirer l'offre")).toHaveCount(0);
  await expectNoAddressFields(page);

  const link = page.getByRole("link", { name: "Voir la contre-offre", exact: true });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute(
    "href",
    `/offres/${offerCounterRowId("countered-detail", currentProject)}`,
  );
  await link.click();
  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { name: /Répondre à la contre-offre/i }).first(),
  ).toBeVisible();
  await expectAmount(page, "600,00");
  await expectAmount(page, "700,00");
  await expect(
    page.getByRole("button", { name: "Accepter la contre-offre", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Refuser la contre-offre", exact: true }),
  ).toBeVisible();
  await expectNoAddressFields(page);

  expectNoPageProblems(problems);
});

test("an expired seller counter shows the generic expired detail with no response actions", async ({
  page,
}) => {
  const currentProject = project();
  const problems = watchPage(page);

  await loginOffersUser(page, "buyer", "counter-expired");
  await page.goto(`/offres/${offerCounterRowId("counter-expired", currentProject)}`);
  await expectPageShell(page);
  await expect(page.getByRole("heading", { name: "Détail de l'offre", exact: true })).toBeVisible();
  await expect(page.getByText("Expirée", { exact: true }).first()).toBeVisible();
  await expectAmount(page, "700,00");
  await expectAmount(page, "30,00");
  await expectAmount(page, "0,00");
  await expectAmount(page, "730,00");
  await expect(control(page, "Accepter la contre-offre")).toHaveCount(0);
  await expect(control(page, "Refuser la contre-offre")).toHaveCount(0);
  await expect(control(page, "Retirer l'offre")).toHaveCount(0);
  await expectNoAddressFields(page);

  expectNoPageProblems(problems);
});

test("a non-seller gets the French 403 page on the seller counter form and unknown offers show the French 404", async ({
  page,
}) => {
  const currentProject = project();
  const problems = watchPage(page);

  // The buyer is a party to this offer but not its seller: the counter form
  // is seller-only, whatever the offer's current status.
  await loginOffersUser(page, "buyer", "sell-counter");
  const forbidden = await page.goto(
    `/vendre/offres/${offerRowId("sell-counter", currentProject)}/contre`,
  );
  expect(forbidden?.status()).toBe(403);
  await expectPageShell(page);
  await expect(page.getByText(/Accès refusé/i).first()).toBeVisible();
  await expect(page.getByLabel("Montant de la contre-offre (AM)", { exact: true })).toHaveCount(0);
  await expect(control(page, "Envoyer la contre-offre")).toHaveCount(0);

  const missing = await page.goto("/offres/00000000-0000-4000-8000-000000000000");
  expect(missing?.status()).toBe(404);
  await expectPageShell(page);
  await expect(page.getByText(/Offre introuvable/i).first()).toBeVisible();
  await expect(page.getByText(/Montant de l'offre/i)).toHaveCount(0);

  expectNoPageProblems({
    consoleErrors: withoutExpectedResourceConsoleErrors(
      withoutExpectedResourceConsoleErrors(problems.consoleErrors, 403),
      404,
    ),
    failedRequests: problems.failedRequests.filter(
      (line) => !/GET .*\/offres\/.* — HTTP (?:403|404)/.test(line),
    ),
  });
});

test("seller counter validation rejects amounts at or below the offer and above the ask", async ({
  page,
}) => {
  const currentProject = project();
  const problems = watchPage(page);

  await login(page, offerSellerEmail(currentProject), E2E_OFFERS_PASSWORD);
  await page.goto(`/vendre/offres/${offerRowId("mobile", currentProject)}/contre`);
  await expectPageShell(page);
  await expect(page.getByRole("heading", { name: /Contre-offre/i }).first()).toBeVisible();
  await expectAmount(page, "600,00");
  await expectText(page, /1[.\s\u00a0\u202f]?000,00\s*AM/i);

  for (const invalid of ["600", "500", "1001", "1200"]) {
    await page.getByLabel("Montant de la contre-offre (AM)", { exact: true }).fill(invalid);
    await page.getByRole("button", { name: "Envoyer la contre-offre", exact: true }).click();
    await expectPageShell(page);
    await expect(page.getByRole("alert").first()).toBeVisible();
    await expect(page.getByLabel("Montant de la contre-offre (AM)", { exact: true })).toBeVisible();
  }

  // No counter was created: the offer is still pending on the seller list
  // with its accept/reject/counter actions.
  await page.goto("/vendre/offres");
  await expectPageShell(page);
  const entry = offerEntry(page, offerListingTitle("mobile", currentProject));
  await expect(entry).toBeVisible();
  await expect(entry).toContainText(OFFER_STATUS_PENDING);
  await expect(control(entry, "Accepter l'offre")).toBeVisible();
  await expect(control(entry, "Faire une contre-offre")).toBeVisible();
  await expectNoAddressFields(page);

  expectNoPageProblems({
    consoleErrors: withoutExpectedResourceConsoleErrors(problems.consoleErrors, 422),
    failedRequests: problems.failedRequests.filter(
      (line) => !/POST .*\/contre .*HTTP 4\d\d/.test(line),
    ),
  });
});

test("buyer offers status filter restricts the list to the selected French status", async ({
  page,
}) => {
  const currentProject = project();
  const title = offerListingTitle("filters", currentProject);
  const problems = watchPage(page);

  await loginOffersUser(page, "buyer", "filters");
  await page.goto("/offres");
  await expectPageShell(page);
  await expect(page.getByRole("heading", { name: "Mes offres", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: title, exact: true })).toHaveCount(6);

  await applyStatusFilter(page, "En attente");
  await expect(page.getByRole("link", { name: title, exact: true })).toHaveCount(1);
  const pending = offerEntry(page, title);
  await expect(pending).toContainText(OFFER_STATUS_PENDING);
  await expect(pending).toContainText(/600,00\s*AM/);
  await expect(page.getByText(/610,00\s*AM/)).toHaveCount(0);
  await expect(page.getByText(/550,00\s*AM/)).toHaveCount(0);

  await applyStatusFilter(page, "Acceptée");
  await expect(page.getByRole("link", { name: title, exact: true })).toHaveCount(1);
  const accepted = offerEntry(page, title);
  await expect(accepted).toContainText("Acceptée");
  await expect(accepted).toContainText(/550,00\s*AM/);
  await expect(page.getByText(/600,00\s*AM/)).toHaveCount(0);

  await applyStatusFilter(page, "Contre-offerte");
  await expect(page.getByRole("link", { name: title, exact: true })).toHaveCount(0);
  await expect(page.getByText("Aucune offre pour le moment.", { exact: true })).toBeVisible();
  await expectNoAddressFields(page);

  expectNoPageProblems(problems);
});

test("seller received offers status filter restricts the list to the selected French status", async ({
  page,
}) => {
  const currentProject = project();
  const title = offerListingTitle("filters", currentProject);
  const problems = watchPage(page);

  await login(page, offerUserEmail("seller", "filters", currentProject), E2E_OFFERS_PASSWORD);
  await page.goto("/vendre/offres");
  await expectPageShell(page);
  await expect(page.getByRole("heading", { name: "Offres reçues", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: title, exact: true })).toHaveCount(6);

  await applyStatusFilter(page, "En attente");
  await expect(page.getByRole("link", { name: title, exact: true })).toHaveCount(1);
  const pending = offerEntry(page, title);
  await expect(pending).toContainText(/600,00\s*AM/);
  await expect(control(pending, "Accepter l'offre")).toBeVisible();
  await expect(control(pending, "Refuser l'offre")).toBeVisible();
  await expect(control(pending, "Faire une contre-offre")).toBeVisible();
  await expect(page.getByText(/610,00\s*AM/)).toHaveCount(0);

  await applyStatusFilter(page, "Acceptée");
  await expect(page.getByRole("link", { name: title, exact: true })).toHaveCount(1);
  const accepted = offerEntry(page, title);
  await expect(accepted).toContainText("Acceptée");
  await expect(accepted).toContainText(/550,00\s*AM/);
  await expect(control(page, "Accepter l'offre")).toHaveCount(0);

  await applyStatusFilter(page, "Contre-offerte");
  await expect(page.getByRole("link", { name: title, exact: true })).toHaveCount(0);
  await expect(page.getByText("Aucune offre reçue pour le moment.", { exact: true })).toBeVisible();
  await expectNoAddressFields(page);

  expectNoPageProblems(problems);
});

test("buyer withdrawal works with JavaScript disabled", async ({ browser }) => {
  const currentProject = project();
  const context = await browser.newContext({
    baseURL: E2E_BASE_URL,
    javaScriptEnabled: false,
  });
  const page = await context.newPage();
  const problems = watchPage(page);
  try {
    await login(
      page,
      offerUserEmail("buyer", "nojs-withdraw", currentProject),
      E2E_OFFERS_PASSWORD,
    );
    await page.goto(`/offres/${offerRowId("nojs-withdraw", currentProject)}`);
    await expectPageShell(page);
    await page.getByRole("button", { name: "Retirer l'offre", exact: true }).click();
    await expectPageShell(page);
    await expectNotice(page, /Offre retirée/i);

    await page.goto("/offres");
    await expectPageShell(page);
    const entry = offerEntry(page, offerListingTitle("nojs-withdraw", currentProject));
    await expect(entry).toContainText(OFFER_STATUS_WITHDRAWN);
    await expectNoAddressFields(page);
    expectNoPageProblems(problems);
  } finally {
    await context.close();
  }
});

test("seller counter creation and buyer counter acceptance work with JavaScript disabled", async ({
  browser,
}) => {
  const currentProject = project();

  const sellerContext = await browser.newContext({
    baseURL: E2E_BASE_URL,
    javaScriptEnabled: false,
  });
  const sellerPage = await sellerContext.newPage();
  const sellerProblems = watchPage(sellerPage);
  try {
    await login(sellerPage, offerSellerEmail(currentProject), E2E_OFFERS_PASSWORD);
    await sellerPage.goto("/vendre/offres");
    await expectPageShell(sellerPage);
    const entry = offerEntry(sellerPage, offerListingTitle("nojs-counter", currentProject));
    await expect(entry).toBeVisible();
    await entry.getByRole("link", { name: "Faire une contre-offre", exact: true }).click();
    await expectPageShell(sellerPage);
    await sellerPage.getByLabel("Montant de la contre-offre (AM)", { exact: true }).fill("700");
    await sellerPage.getByRole("button", { name: "Envoyer la contre-offre", exact: true }).click();
    await expectPageShell(sellerPage);
    await expectNotice(sellerPage, /Contre-offre envoyée/i);
    expectNoPageProblems(sellerProblems);
  } finally {
    await sellerContext.close();
  }

  const buyerContext = await browser.newContext({
    baseURL: E2E_BASE_URL,
    javaScriptEnabled: false,
  });
  const buyerPage = await buyerContext.newPage();
  const buyerProblems = watchPage(buyerPage);
  try {
    await login(
      buyerPage,
      offerUserEmail("buyer", "nojs-counter", currentProject),
      E2E_OFFERS_PASSWORD,
    );
    // The counter was created through the UI, so its id is server-generated:
    // reach it through the buyer list entry, exactly as a buyer would.
    await buyerPage.goto("/offres");
    await expectPageShell(buyerPage);
    const buyerEntry = offerEntry(buyerPage, offerListingTitle("nojs-counter", currentProject));
    await expect(buyerEntry).toContainText(OFFER_STATUS_COUNTERED);
    await buyerEntry
      .getByRole("link", { name: offerListingTitle("nojs-counter", currentProject), exact: true })
      .click();
    await expectPageShell(buyerPage);
    await expect(
      buyerPage.getByRole("heading", { name: /Répondre à la contre-offre/i }).first(),
    ).toBeVisible();
    await buyerPage.getByRole("button", { name: "Accepter la contre-offre", exact: true }).click();
    await expectPageShell(buyerPage);
    await expectNotice(buyerPage, /Contre-offre acceptée/i);

    await buyerPage.goto(`/annonces/${offerListingId("nojs-counter", currentProject)}`);
    await expectPageShell(buyerPage);
    await expect(buyerPage.getByText(/plus active|vendue/i).first()).toBeVisible();
    await expect(control(buyerPage, "Acheter maintenant")).toHaveCount(0);
    expectNoPageProblems(buyerProblems);
  } finally {
    await buyerContext.close();
  }
});

test("Buy Now works with JavaScript disabled", async ({ browser }) => {
  const currentProject = project();
  const context = await browser.newContext({
    baseURL: E2E_BASE_URL,
    javaScriptEnabled: false,
  });
  const page = await context.newPage();
  const problems = watchPage(page);
  try {
    await login(page, offerUserEmail("buyer", "nojs-buy-now", currentProject), E2E_OFFERS_PASSWORD);
    await page.goto(`/annonces/${offerListingId("nojs-buy-now", currentProject)}`);
    await expectPageShell(page);
    await page.getByRole("link", { name: "Acheter maintenant", exact: true }).click();
    await expectPageShell(page);
    await expect(
      page.getByRole("heading", { name: "Acheter maintenant", exact: true }),
    ).toBeVisible();
    await expectAmount(page, "800,00");
    await expectAmount(page, "831,00");
    await page.getByRole("button", { name: "Confirmer l'achat", exact: true }).click();
    await expectPageShell(page);
    await expectNotice(page, /Achat immédiat confirmé/i);

    await page.goto(`/annonces/${offerListingId("nojs-buy-now", currentProject)}`);
    await expectPageShell(page);
    await expect(page.getByText(/plus active|vendue/i).first()).toBeVisible();
    await expect(control(page, "Acheter maintenant")).toHaveCount(0);
    await expectNoAddressFields(page);
    expectNoPageProblems(problems);
  } finally {
    await context.close();
  }
});

test("offer detail, counter response and Buy Now confirmation have no horizontal overflow at 390 px", async ({
  page,
}) => {
  const currentProject = project();
  const problems = watchPage(page);

  await loginOffersUser(page, "buyer", "mobile");
  await page.setViewportSize({ width: 390, height: 844 });
  const detailPath = `/offres/${offerRowId("mobile", currentProject)}`;
  await page.goto(detailPath);
  await expectPageShell(page);
  await expectNoHorizontalOverflow(page, detailPath);
  await expect(page.getByRole("button", { name: "Retirer l'offre", exact: true })).toBeVisible();

  await loginOffersUser(page, "buyer", "countered-detail");
  await page.setViewportSize({ width: 390, height: 844 });
  const counterPath = `/offres/${offerCounterRowId("countered-detail", currentProject)}`;
  await page.goto(counterPath);
  await expectPageShell(page);
  await expectNoHorizontalOverflow(page, counterPath);
  await expect(
    page.getByRole("button", { name: "Accepter la contre-offre", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Refuser la contre-offre", exact: true }),
  ).toBeVisible();

  await loginOffersUser(page, "buyer", "happy");
  await page.setViewportSize({ width: 390, height: 844 });
  const buyPath = `/annonces/${offerListingId("happy", currentProject)}/acheter`;
  await page.goto(buyPath);
  await expectPageShell(page);
  await expectNoHorizontalOverflow(page, buyPath);
  await expect(page.getByRole("button", { name: "Confirmer l'achat", exact: true })).toBeVisible();
  await expectNoAddressFields(page);

  expectNoPageProblems(problems);
});
