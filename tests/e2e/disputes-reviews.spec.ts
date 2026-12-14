import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  disputeFixtureId,
  E2E_ADMIN_EMAIL,
  E2E_ADMIN_PASSWORD,
  E2E_BASE_URL,
  E2E_ORDERS_PASSWORD,
  orderBuyerEmail,
  orderFixtureId,
  orderIntruderEmail,
  orderListingId,
  orderListingTitle,
  orderReviewDisplaySellerName,
  orderReviewNojsSellerName,
  orderReviewSellerEmail,
  orderReviewSplitSellerName,
  orderSellerEmail,
  orderSellerName,
} from "./env.js";
import {
  expectNoPageProblems,
  expectPageShell,
  login,
  type PageProblems,
  watchPage,
} from "./support.js";

// M6-08 dispute and review pages contract (PLAN.md §5.6, §11; docs/API.md §8-§9):
// - Buyer opens one dispute from a DELIVERED order inside the seven-day window
//   through `/commandes/:id/litige`, with French reason options, description, and
//   window guidance; success redirects to `/litiges/:id`.
// - The dispute page is visible to the order's buyer, seller, and admins only.
//   It links the order, shows the reason, description, French status badge, and
//   the resolution note. Only an admin sees the OPEN resolution form.
// - Admin resolves refund, release, or split; the badge and order status update.
// - Buyer reviews a COMPLETED/SPLIT order with no review: "Note actuelle", a 1-5
//   rating, an optional comment, and a success redirect that shows the review.
// - Every form has a hidden CSRF token and UUID idempotency key and works without
//   JavaScript. All pages keep the shared shell and do not overflow at 390 px.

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

async function expectNoHorizontalOverflow(page: Page, path: string): Promise<void> {
  const overflow = (await page.evaluate(
    "document.documentElement.scrollWidth - document.documentElement.clientWidth",
  )) as number;
  expect(overflow, `horizontal overflow on ${path}`).toBeLessThanOrEqual(1);
}

function withoutExpectedHttpProblems(problems: PageProblems, statuses: number[]): PageProblems {
  return {
    consoleErrors: problems.consoleErrors.filter(
      (line) => !statuses.some((status) => line.includes(`status of ${status} (`)),
    ),
    failedRequests: problems.failedRequests.filter(
      (line) => !statuses.some((status) => line.includes(`HTTP ${status}`)),
    ),
  };
}

async function expectLoginRedirect(page: Page, nextPath: string): Promise<void> {
  await expect(page).toHaveURL((url) => {
    if (url.pathname !== "/connexion") {
      return false;
    }
    return url.searchParams.get("next") === nextPath;
  });
}

async function selectFrenchOption(select: Locator, pattern: RegExp): Promise<void> {
  const option = select.locator("option").filter({ hasText: pattern }).first();
  await expect(option).toHaveCount(1);
  const label = (await option.textContent())?.trim() ?? "";
  expect(label.length).toBeGreaterThan(0);
  await select.selectOption({ label });
}

const VALIDATION_MESSAGE_PATTERN =
  /description|motif|caract|minimum|maximum|invalide|trop court|requis|erreur/i;

async function expectFrenchValidationError(page: Page): Promise<void> {
  const alert = page.getByRole("alert").filter({ hasText: VALIDATION_MESSAGE_PATTERN }).first();
  if ((await alert.count()) > 0) {
    await expect(alert).toBeVisible();
    return;
  }

  const invalid = page.locator('[aria-invalid="true"]').first();
  await expect(invalid).toBeVisible();
  const describedBy = await invalid.getAttribute("aria-describedby");
  expect(describedBy?.trim().length ?? 0).toBeGreaterThan(0);
  const errorId = describedBy?.split(/\s+/)[0];
  expect(errorId).toBeDefined();
  await expect(page.locator(`[id="${errorId}"]`)).toHaveText(VALIDATION_MESSAGE_PATTERN);
}

async function expectFrenchRefusal(page: Page, responseStatus: number | undefined): Promise<void> {
  if (responseStatus !== undefined && responseStatus >= 400) {
    expect([403, 404, 409]).toContain(responseStatus);
    await expectPageShell(page);
  }
  await expect(
    page
      .getByText(/403|404|409|accès|autoris|interdit|refus|impossible|réservé|déjà|nécessaire/i)
      .first(),
  ).toBeVisible();
}

async function loginBuyer(page: Page): Promise<void> {
  await login(page, orderBuyerEmail(project()), E2E_ORDERS_PASSWORD);
}

test("anonymous visitors are redirected to login with a next target from dispute and review pages", async ({
  page,
}) => {
  const current = project();
  const problems = watchPage(page);
  const targets = [
    `/commandes/${orderFixtureId("dispute", current)}/litige`,
    `/litiges/${disputeFixtureId("badge-disputed", current)}`,
    `/commandes/${orderFixtureId("review", current)}/avis`,
  ];

  for (const target of targets) {
    await page.goto(target);
    await expectLoginRedirect(page, target);
    await expectPageShell(page);
  }

  expectNoPageProblems(problems);
});

test("buyer opens a dispute with the French form, window guidance and validation", async ({
  page,
}) => {
  const current = project();
  const orderId = orderFixtureId("dispute", current);
  const problems = watchPage(page);

  await loginBuyer(page);
  await page.goto(`/commandes/${orderId}`);
  await expectPageShell(page);
  const disputeLink = page.getByRole("link", { name: "Ouvrir un litige", exact: true });
  await expect(disputeLink).toBeVisible();
  await expect(disputeLink).toHaveAttribute("href", `/commandes/${orderId}/litige`);
  await disputeLink.click();

  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { level: 1, name: "Ouvrir un litige", exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/7\s*jours|sept jours/i).first()).toBeVisible();
  await expect(page.getByText(/fenêtre|délai|après livraison|livraison/i).first()).toBeVisible();

  const reason = page.getByLabel("Motif", { exact: true });
  await expect(reason).toBeVisible();
  for (const pattern of [/description|conforme/i, /endommag/i, /reçu|recu|livr/i, /autre/i]) {
    await expect(reason.locator("option").filter({ hasText: pattern })).toHaveCount(1);
  }

  const description = page.getByLabel("Description", { exact: true });
  await expect(description).toBeVisible();
  const form = formWithButton(page, "Ouvrir le litige");
  await expectHiddenFormFields(form);

  // Bypass native minlength so the server-side French validation is exercised.
  await form.evaluate((element) => {
    element.setAttribute("novalidate", "");
  });
  await description.fill("Court");
  await form.getByRole("button", { name: "Ouvrir le litige", exact: true }).click();
  await expectPageShell(page);
  await expect(page).toHaveURL(new RegExp(`/commandes/${orderId}/litige(?:[?#]|$)`));
  await expectFrenchValidationError(page);

  await selectFrenchOption(reason, /description|conforme/i);
  const descriptionText = "L'article reçu ne correspond pas à la photo de l'annonce.";
  await description.fill(descriptionText);
  await form.getByRole("button", { name: "Ouvrir le litige", exact: true }).click();

  await expectPageShell(page);
  await expect(page).toHaveURL(/\/litiges\/[^/?#]+(?:[?#]|$)/);
  await expect(page.getByRole("heading", { level: 1, name: "Litige", exact: true })).toBeVisible();
  await expectStatusBadge(page, "Ouvert");
  await expect(page.locator(`a[href="/commandes/${orderId}"]`).first()).toBeVisible();
  await expect(page.getByText(/non conforme|description/i).first()).toBeVisible();
  await expect(page.getByText(descriptionText, { exact: true })).toBeVisible();
  await expect(control(page, "Résoudre le litige")).toHaveCount(0);

  expectNoPageProblems(withoutExpectedHttpProblems(problems, [422]));
});

test("seller and buyer see the dispute without the admin resolution form", async ({ browser }) => {
  const current = project();
  const disputeId = disputeFixtureId("badge-disputed", current);
  const orderId = orderFixtureId("badge-disputed", current);

  const sellerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const sellerPage = await sellerContext.newPage();
  const sellerProblems = watchPage(sellerPage);
  try {
    await login(sellerPage, orderSellerEmail(current), E2E_ORDERS_PASSWORD);
    await sellerPage.goto(`/litiges/${disputeId}`);
    await expectPageShell(sellerPage);
    await expect(
      sellerPage.getByRole("heading", { level: 1, name: "Litige", exact: true }),
    ).toBeVisible();
    await expect(sellerPage.locator(`a[href="/commandes/${orderId}"]`).first()).toBeVisible();
    await expect(sellerPage.getByText(/endommag/i).first()).toBeVisible();
    await expect(sellerPage.getByText(/colis est arrivé endommagé/i).first()).toBeVisible();
    await expectStatusBadge(sellerPage, "Ouvert");
    await expect(sellerPage.getByLabel("Décision", { exact: true })).toHaveCount(0);
    await expect(sellerPage.getByLabel("Note", { exact: true })).toHaveCount(0);
    await expect(control(sellerPage, "Résoudre le litige")).toHaveCount(0);
    expectNoPageProblems(sellerProblems);
  } finally {
    await sellerContext.close();
  }

  const buyerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const buyerPage = await buyerContext.newPage();
  const buyerProblems = watchPage(buyerPage);
  try {
    await loginBuyer(buyerPage);
    await buyerPage.goto(`/litiges/${disputeId}`);
    await expectPageShell(buyerPage);
    await expectStatusBadge(buyerPage, "Ouvert");
    await expect(buyerPage.getByLabel("Décision", { exact: true })).toHaveCount(0);
    await expect(control(buyerPage, "Résoudre le litige")).toHaveCount(0);
    expectNoPageProblems(buyerProblems);
  } finally {
    await buyerContext.close();
  }
});

test("admin resolves an open dispute as refund and the order becomes Remboursée", async ({
  browser,
  page,
}) => {
  const current = project();
  const disputeId = disputeFixtureId("admin-refund", current);
  const orderId = orderFixtureId("admin-refund", current);
  const note = "Article non conforme, remboursement accepté.";
  const problems = watchPage(page);

  await login(page, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD);
  await page.goto(`/litiges/${disputeId}`);
  await expectPageShell(page);
  await expect(page.getByRole("heading", { level: 1, name: "Litige", exact: true })).toBeVisible();
  await expectStatusBadge(page, "Ouvert");
  await expect(page.locator(`a[href="/commandes/${orderId}"]`).first()).toBeVisible();

  const decision = page.getByLabel("Décision", { exact: true });
  await expect(decision).toBeVisible();
  for (const pattern of [/rembours/i, /vers|libér|vendeur/i, /partag/i]) {
    await expect(decision.locator("option").filter({ hasText: pattern })).toHaveCount(1);
  }
  await expect(page.getByLabel("Note", { exact: true })).toBeVisible();
  const form = formWithButton(page, "Résoudre le litige");
  await expectHiddenFormFields(form);

  await selectFrenchOption(decision, /rembours/i);
  await page.getByLabel("Note", { exact: true }).fill(note);
  await form.getByRole("button", { name: "Résoudre le litige", exact: true }).click();

  await expectPageShell(page);
  await expect(page).toHaveURL(new RegExp(`/litiges/${disputeId}(?:[?#]|$)`));
  await expectFlash(page, /résolu|résolution|rembours/i);
  await expectStatusBadge(page, "Remboursé");
  await expect(page.getByText(note, { exact: true })).toBeVisible();
  await expect(control(page, "Résoudre le litige")).toHaveCount(0);
  expectNoPageProblems(problems);

  const buyerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const buyerPage = await buyerContext.newPage();
  const buyerProblems = watchPage(buyerPage);
  try {
    await loginBuyer(buyerPage);
    await buyerPage.goto(`/commandes/${orderId}`);
    await expectPageShell(buyerPage);
    await expectStatusBadge(buyerPage, "Remboursée");
    await expect(control(buyerPage, "Laisser un avis")).toHaveCount(0);
    await expect(control(buyerPage, "Ouvrir un litige")).toHaveCount(0);
    expectNoPageProblems(buyerProblems);
  } finally {
    await buyerContext.close();
  }
});

test("admin resolves an open dispute as release and the order becomes Terminée", async ({
  browser,
  page,
}) => {
  const current = project();
  const disputeId = disputeFixtureId("admin-release", current);
  const orderId = orderFixtureId("admin-release", current);
  const note = "Le vendeur a fourni les preuves de la livraison, versement accepté.";
  const problems = watchPage(page);

  await login(page, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD);
  await page.goto(`/litiges/${disputeId}`);
  await expectPageShell(page);
  await expectStatusBadge(page, "Ouvert");

  const decision = page.getByLabel("Décision", { exact: true });
  await selectFrenchOption(decision, /vers|libér|vendeur/i);
  await page.getByLabel("Note", { exact: true }).fill(note);
  const form = formWithButton(page, "Résoudre le litige");
  await expectHiddenFormFields(form);
  await form.getByRole("button", { name: "Résoudre le litige", exact: true }).click();

  await expectPageShell(page);
  await expect(page).toHaveURL(new RegExp(`/litiges/${disputeId}(?:[?#]|$)`));
  await expectFlash(page, /résolu|résolution|vers|vendeur/i);
  await expectStatusBadge(page, "Versé au vendeur");
  await expect(page.getByText(note, { exact: true })).toBeVisible();
  await expect(control(page, "Résoudre le litige")).toHaveCount(0);
  expectNoPageProblems(problems);

  const buyerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const buyerPage = await buyerContext.newPage();
  const buyerProblems = watchPage(buyerPage);
  try {
    await loginBuyer(buyerPage);
    await buyerPage.goto(`/commandes/${orderId}`);
    await expectPageShell(buyerPage);
    await expectStatusBadge(buyerPage, "Terminée");
  } finally {
    await buyerContext.close();
  }
  expectNoPageProblems(buyerProblems);
});

test("admin resolves an odd total as split and leaves the seller remainder path working", async ({
  browser,
  page,
}) => {
  const current = project();
  const disputeId = disputeFixtureId("admin-split", current);
  const orderId = orderFixtureId("admin-split", current);
  const note = "Partage du séquestre entre les deux parties.";
  const problems = watchPage(page);

  await login(page, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD);
  await page.goto(`/litiges/${disputeId}`);
  await expectPageShell(page);
  await expectStatusBadge(page, "Ouvert");

  const decision = page.getByLabel("Décision", { exact: true });
  await selectFrenchOption(decision, /partag/i);
  await page.getByLabel("Note", { exact: true }).fill(note);
  const form = formWithButton(page, "Résoudre le litige");
  await expectHiddenFormFields(form);
  await form.getByRole("button", { name: "Résoudre le litige", exact: true }).click();

  await expectPageShell(page);
  await expect(page).toHaveURL(new RegExp(`/litiges/${disputeId}(?:[?#]|$)`));
  await expectFlash(page, /résolu|résolution|partag/i);
  await expectStatusBadge(page, "Partagé");
  await expect(page.getByText(note, { exact: true })).toBeVisible();
  await expect(control(page, "Résoudre le litige")).toHaveCount(0);
  expectNoPageProblems(problems);

  const buyerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const buyerPage = await buyerContext.newPage();
  const buyerProblems = watchPage(buyerPage);
  try {
    await loginBuyer(buyerPage);
    await buyerPage.goto(`/commandes/${orderId}`);
    await expectPageShell(buyerPage);
    await expectStatusBadge(buyerPage, "Partagée");
    // 450,01 + 30,00 = 480,01 AM: odd total exercises the split remainder.
    await expectAmount(buyerPage, "480,01");
    const reviewLink = buyerPage.getByRole("link", { name: "Laisser un avis", exact: true });
    await expect(reviewLink).toBeVisible();
    await expect(reviewLink).toHaveAttribute("href", `/commandes/${orderId}/avis`);
    expectNoPageProblems(buyerProblems);
  } finally {
    await buyerContext.close();
  }
});

test("resolved dispute badges and notes are visible to the buyer without a form", async ({
  page,
}) => {
  const current = project();
  const problems = watchPage(page);
  await loginBuyer(page);

  const resolved = [
    { scenario: "badge-refunded", label: "Remboursé" },
    { scenario: "badge-split", label: "Partagé" },
    { scenario: "resolved-release", label: "Versé au vendeur" },
  ] as const;

  for (const { scenario, label } of resolved) {
    await page.goto(`/litiges/${disputeFixtureId(scenario, current)}`);
    await expectPageShell(page);
    await expect(
      page.getByRole("heading", { level: 1, name: "Litige", exact: true }),
    ).toBeVisible();
    await expectStatusBadge(page, label);
    await expect(page.getByText(/résolution|note|décision/i).first()).toBeVisible();
    await expect(control(page, "Résoudre le litige")).toHaveCount(0);
    await expect(page.getByLabel("Décision", { exact: true })).toHaveCount(0);
  }

  await page.goto(`/litiges/${disputeFixtureId("resolved-release", current)}`);
  await expectPageShell(page);
  await expect(page.getByText("Le vendeur a livré conformément.", { exact: true })).toBeVisible();

  expectNoPageProblems(problems);
});

test("buyer submits a review after completion and the link disappears", async ({ page }) => {
  const current = project();
  const orderId = orderFixtureId("review", current);
  const comment = "Article conforme, vendeur très réactif.";
  const problems = watchPage(page);

  await loginBuyer(page);
  await page.goto(`/commandes/${orderId}`);
  await expectPageShell(page);
  const reviewLink = page.getByRole("link", { name: "Laisser un avis", exact: true });
  await expect(reviewLink).toBeVisible();
  await expect(reviewLink).toHaveAttribute("href", `/commandes/${orderId}/avis`);
  await reviewLink.click();

  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { level: 1, name: "Laisser un avis", exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/note actuelle/i).first()).toBeVisible();
  await expect(page.getByText(/4(?:[.,]0)?\s*\/\s*5/).first()).toBeVisible();

  const rating = page.getByLabel("Note", { exact: true });
  await expect(rating).toBeVisible();
  await expect(rating.locator("option")).toHaveCount(5);
  await expect(page.getByLabel("Commentaire (facultatif)", { exact: true })).toBeVisible();
  const form = formWithButton(page, "Publier l'avis");
  await expectHiddenFormFields(form);

  await rating.selectOption("5");
  await page.getByLabel("Commentaire (facultatif)", { exact: true }).fill(comment);
  await form.getByRole("button", { name: "Publier l'avis", exact: true }).click();

  await expectPageShell(page);
  await expect(page).toHaveURL(new RegExp(`/commandes/${orderId}(?:[?#]|$)`));
  await expectFlash(page, /avis|publi|merci/i);
  await expect(page.getByText(comment, { exact: true })).toBeVisible();
  await expect(page.getByText(/5(?:[.,]0)?\s*\/\s*5/).first()).toBeVisible();
  await expect(control(page, "Laisser un avis")).toHaveCount(0);

  expectNoPageProblems(problems);
});

test("non-buyers and ineligible orders get a French refusal instead of the forms", async ({
  browser,
}) => {
  const current = project();

  const sellerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const sellerPage = await sellerContext.newPage();
  const sellerProblems = watchPage(sellerPage);
  try {
    await login(sellerPage, orderSellerEmail(current), E2E_ORDERS_PASSWORD);

    const disputeResponse = await sellerPage.goto(
      `/commandes/${orderFixtureId("badge-delivered", current)}/litige`,
    );
    await expectFrenchRefusal(sellerPage, disputeResponse?.status());
    await expect(sellerPage.getByLabel("Motif", { exact: true })).toHaveCount(0);
    await expect(control(sellerPage, "Ouvrir le litige")).toHaveCount(0);

    const reviewResponse = await sellerPage.goto(
      `/commandes/${orderFixtureId("review-forbidden", current)}/avis`,
    );
    await expectFrenchRefusal(sellerPage, reviewResponse?.status());
    await expect(sellerPage.getByLabel("Note", { exact: true })).toHaveCount(0);
    await expect(control(sellerPage, "Publier l'avis")).toHaveCount(0);

    expectNoPageProblems(withoutExpectedHttpProblems(sellerProblems, [403, 404, 409]));
  } finally {
    await sellerContext.close();
  }

  const buyerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const buyerPage = await buyerContext.newPage();
  const buyerProblems = watchPage(buyerPage);
  try {
    await loginBuyer(buyerPage);

    const shippedReview = await buyerPage.goto(
      `/commandes/${orderFixtureId("badge-shipped", current)}/avis`,
    );
    await expectFrenchRefusal(buyerPage, shippedReview?.status());
    await expect(buyerPage.getByLabel("Commentaire (facultatif)", { exact: true })).toHaveCount(0);

    const reviewed = await buyerPage.goto(
      `/commandes/${orderFixtureId("badge-completed", current)}/avis`,
    );
    await expectFrenchRefusal(buyerPage, reviewed?.status());
    await expect(control(buyerPage, "Publier l'avis")).toHaveCount(0);

    const completedDispute = await buyerPage.goto(
      `/commandes/${orderFixtureId("badge-completed", current)}/litige`,
    );
    await expectFrenchRefusal(buyerPage, completedDispute?.status());
    await expect(buyerPage.getByLabel("Motif", { exact: true })).toHaveCount(0);

    expectNoPageProblems(withoutExpectedHttpProblems(buyerProblems, [403, 404, 409]));
  } finally {
    await buyerContext.close();
  }
});

test("a non-party gets the French 403 page on another user's dispute", async ({ browser }) => {
  const current = project();
  const context = await browser.newContext({ baseURL: E2E_BASE_URL });
  const page = await context.newPage();
  const problems = watchPage(page);
  try {
    await login(page, orderIntruderEmail(current), E2E_ORDERS_PASSWORD);
    const response = await page.goto(`/litiges/${disputeFixtureId("badge-disputed", current)}`);
    expect(response?.status()).toBe(403);
    await expectPageShell(page);
    await expect(page.getByText(/403|accès|autoris|interdit|refus/i).first()).toBeVisible();
    await expect(page.getByText(/colis est arrivé endommagé/i)).toHaveCount(0);
    expectNoPageProblems(withoutExpectedHttpProblems(problems, [403]));
  } finally {
    await context.close();
  }
});

test("buyer opening a dispute works with JavaScript disabled", async ({ browser }) => {
  const current = project();
  const orderId = orderFixtureId("nojs-dispute", current);
  const context = await browser.newContext({
    baseURL: E2E_BASE_URL,
    javaScriptEnabled: false,
  });
  const page = await context.newPage();
  const problems = watchPage(page);
  try {
    await loginBuyer(page);
    await page.goto(`/commandes/${orderId}/litige`);
    await expectPageShell(page);
    await expect(
      page.getByRole("heading", { level: 1, name: "Ouvrir un litige", exact: true }),
    ).toBeVisible();

    await selectFrenchOption(page.getByLabel("Motif", { exact: true }), /endommag/i);
    await page
      .getByLabel("Description", { exact: true })
      .fill("Le colis est arrivé endommagé, malgré un emballage soigné.");
    await page.getByRole("button", { name: "Ouvrir le litige", exact: true }).click();

    await expectPageShell(page);
    await expect(page).toHaveURL(/\/litiges\/[^/?#]+(?:[?#]|$)/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Litige", exact: true }),
    ).toBeVisible();
    await expectStatusBadge(page, "Ouvert");
    expectNoPageProblems(problems);
  } finally {
    await context.close();
  }
});

test("dispute and review pages have no horizontal overflow at 390 px", async ({ page }) => {
  const current = project();
  const problems = watchPage(page);
  await loginBuyer(page);
  await page.setViewportSize({ width: 390, height: 844 });

  const paths = [
    `/commandes/${orderFixtureId("badge-delivered", current)}/litige`,
    `/litiges/${disputeFixtureId("badge-disputed", current)}`,
    `/commandes/${orderFixtureId("review-forbidden", current)}/avis`,
  ];

  for (const path of paths) {
    await page.goto(path);
    await expectPageShell(page);
    await expectNoHorizontalOverflow(page, path);
  }

  await expect(page.getByLabel("Note", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Publier l'avis", exact: true })).toBeVisible();
  expectNoPageProblems(problems);
});

// --- M9-04 audit additions (dispute clauses only; review clauses are M9-05) ---

function detailRow(page: Page, label: string): Locator {
  return page.locator(".price-row").filter({ has: page.getByText(label, { exact: true }) });
}

async function expectExactOptions(
  select: Locator,
  expected: readonly (readonly [string, string])[],
): Promise<void> {
  const options = select.locator("option");
  await expect(options).toHaveCount(expected.length);
  for (const [index, [value, label]] of expected.entries()) {
    await expect(options.nth(index)).toHaveAttribute("value", value);
    await expect(options.nth(index)).toHaveText(label);
  }
}

test("open dispute form pins exact French guidance, reason options and description help", async ({
  page,
}) => {
  const current = project();
  const orderId = orderFixtureId("badge-delivered", current);
  const problems = watchPage(page);
  await loginBuyer(page);
  await page.goto(`/commandes/${orderId}/litige`);
  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { level: 1, name: "Ouvrir un litige", exact: true }),
  ).toBeVisible();
  await expect(page.locator("p.lede")).toHaveText(
    "Après la livraison, vous disposez d'une fenêtre de 7 jours pour signaler un problème. " +
      "Décrivez précisément le motif pour permettre à l'administration de statuer.",
  );
  const orderLink = page.getByRole("link", {
    name: orderListingTitle("badge-delivered", current),
    exact: true,
  });
  await expect(orderLink).toBeVisible();
  await expect(orderLink).toHaveAttribute("href", `/commandes/${orderId}`);

  const reason = page.getByLabel("Motif", { exact: true });
  await expect(reason).toBeVisible();
  expect(await reason.getAttribute("required")).not.toBeNull();
  await expectExactOptions(reason, [
    ["NOT_AS_DESCRIBED", "Non conforme à la description"],
    ["DAMAGED", "Colis endommagé"],
    ["NOT_RECEIVED", "Non reçu"],
    ["OTHER", "Autre"],
  ] as const);

  const description = page.getByLabel("Description", { exact: true });
  await expect(description).toBeVisible();
  expect(await description.getAttribute("minlength")).toBe("10");
  expect(await description.getAttribute("maxlength")).toBe("2000");
  expect(await description.getAttribute("required")).not.toBeNull();
  await expect(page.getByText("10 à 2 000 caractères.", { exact: true })).toBeVisible();

  const form = formWithButton(page, "Ouvrir le litige");
  await expectHiddenFormFields(form);
  await expect(form.getByRole("button", { name: "Ouvrir le litige", exact: true })).toBeVisible();
  expectNoPageProblems(problems);
});

test("open dispute validation rejects missing, blank, short and overlong descriptions and retains values", async ({
  page,
}) => {
  const current = project();
  const orderId = orderFixtureId("badge-delivered", current);
  const problems = watchPage(page);
  await loginBuyer(page);

  const attempts = [
    { reasonValue: "NOT_RECEIVED", reasonLabel: /non reçu/i, description: "" },
    { reasonValue: "DAMAGED", reasonLabel: /endommag/i, description: "   " },
    { reasonValue: "OTHER", reasonLabel: /autre/i, description: "Tropcourt" },
    {
      reasonValue: "NOT_AS_DESCRIBED",
      reasonLabel: /conforme/i,
      description: "x".repeat(2001),
    },
  ] as const;

  for (const attempt of attempts) {
    await page.goto(`/commandes/${orderId}/litige`);
    await expectPageShell(page);
    await expect(
      page.getByRole("heading", { level: 1, name: "Ouvrir un litige", exact: true }),
    ).toBeVisible();
    const form = formWithButton(page, "Ouvrir le litige");
    // Bypass native guards so the server-side French validation is exercised.
    await form.evaluate((element) => {
      element.setAttribute("novalidate", "");
      for (const field of element.querySelectorAll("textarea[maxlength]")) {
        field.removeAttribute("maxlength");
      }
    });
    await selectFrenchOption(page.getByLabel("Motif", { exact: true }), attempt.reasonLabel);
    await page.getByLabel("Description", { exact: true }).fill(attempt.description);
    await form.getByRole("button", { name: "Ouvrir le litige", exact: true }).click();

    await expectPageShell(page);
    await expect(page).toHaveURL(new RegExp(`/commandes/${orderId}/litige(?:[?#]|$)`));
    await expect(page.getByRole("alert").first()).toContainText(
      "La description doit contenir entre 10 et 2 000 caractères.",
    );
    await expect(page.getByLabel("Motif", { exact: true })).toHaveValue(attempt.reasonValue);
    await expect(page.getByLabel("Description", { exact: true })).toHaveValue(attempt.description);
  }

  // No attempt above may have created a dispute: the order stays delivered.
  await page.goto(`/commandes/${orderId}`);
  await expectPageShell(page);
  await expectStatusBadge(page, "Livrée");
  await expect(page.getByRole("link", { name: "Ouvrir un litige", exact: true })).toBeVisible();
  expectNoPageProblems(withoutExpectedHttpProblems(problems, [422]));
});

test("buyer cannot open a dispute on ineligible, expired-window or already-disputed orders", async ({
  page,
}) => {
  const current = project();
  const problems = watchPage(page);
  await loginBuyer(page);

  const scenarios = [
    "badge-funded",
    "badge-shipped",
    "badge-cancelled",
    "window-passed",
    "badge-disputed",
  ] as const;
  for (const scenario of scenarios) {
    const response = await page.goto(`/commandes/${orderFixtureId(scenario, current)}/litige`);
    expect(response?.status(), scenario).toBe(409);
    await expectPageShell(page);
    await expect(
      page.getByRole("heading", { level: 1, name: "Litige impossible", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Cette commande ne peut pas recevoir de litige.", { exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel("Motif", { exact: true })).toHaveCount(0);
    await expect(control(page, "Ouvrir le litige")).toHaveCount(0);
  }
  expectNoPageProblems(withoutExpectedHttpProblems(problems, [409]));
});

test("dispute detail shows the same reason, description, total and opened date to buyer, seller and admin", async ({
  browser,
}) => {
  const current = project();
  const disputeId = disputeFixtureId("badge-disputed", current);
  const orderId = orderFixtureId("badge-disputed", current);
  const title = orderListingTitle("badge-disputed", current);
  const description = "Le colis est arrivé endommagé, l'article est fissuré sur le côté.";

  async function expectOpenDetail(page: Page): Promise<void> {
    await page.goto(`/litiges/${disputeId}`);
    await expectPageShell(page);
    await expect(
      page.getByRole("heading", { level: 1, name: "Litige", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: title, exact: true })).toBeVisible();
    await expectStatusBadge(page, "Ouvert");
    await expectAmount(page, "510,00");
    const orderLink = page.getByRole("link", { name: "Voir la commande", exact: true });
    await expect(orderLink).toBeVisible();
    await expect(orderLink).toHaveAttribute("href", `/commandes/${orderId}`);
    await expect(page.getByText("Colis endommagé", { exact: true })).toBeVisible();
    await expect(page.getByText(description, { exact: true })).toBeVisible();
    await expect(page.getByText("Ouvert le", { exact: true })).toBeVisible();
    await expect(page.locator("section.card").filter({ hasText: "Ouvert le" })).toContainText(
      /\d{4}/,
    );
  }

  const buyerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const buyerPage = await buyerContext.newPage();
  const buyerProblems = watchPage(buyerPage);
  try {
    await loginBuyer(buyerPage);
    await expectOpenDetail(buyerPage);
    expectNoPageProblems(buyerProblems);
  } finally {
    await buyerContext.close();
  }

  const sellerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const sellerPage = await sellerContext.newPage();
  const sellerProblems = watchPage(sellerPage);
  try {
    await login(sellerPage, orderSellerEmail(current), E2E_ORDERS_PASSWORD);
    await expectOpenDetail(sellerPage);
    expectNoPageProblems(sellerProblems);
  } finally {
    await sellerContext.close();
  }

  const adminContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const adminPage = await adminContext.newPage();
  const adminProblems = watchPage(adminPage);
  try {
    await login(adminPage, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD);
    await expectOpenDetail(adminPage);
    const decision = adminPage.getByLabel("Décision", { exact: true });
    await expect(decision).toBeVisible();
    await expectExactOptions(decision, [
      ["remboursement", "Remboursement"],
      ["versement", "Versement au vendeur"],
      ["partage", "Partage"],
    ] as const);
    const note = adminPage.getByLabel("Note", { exact: true });
    await expect(note).toBeVisible();
    expect(await note.getAttribute("minlength")).toBe("1");
    expect(await note.getAttribute("maxlength")).toBe("500");
    expect(await note.getAttribute("required")).not.toBeNull();
    await expect(adminPage.getByText("1 à 500 caractères.", { exact: true })).toBeVisible();
    await expectHiddenFormFields(formWithButton(adminPage, "Résoudre le litige"));
    expectNoPageProblems(adminProblems);
  } finally {
    await adminContext.close();
  }
});

test("resolved dispute detail shows the note and resolved date to buyer, seller and admin without a form", async ({
  browser,
  page,
}) => {
  const current = project();
  const problems = watchPage(page);
  await loginBuyer(page);

  const resolved = [
    {
      scenario: "badge-refunded",
      reason: "Non conforme à la description",
      note: "Article non conforme, remboursement accepté.",
    },
    {
      scenario: "badge-split",
      reason: "Autre",
      note: "Partage du séquestre entre l'acheteur et le vendeur.",
    },
    {
      scenario: "resolved-release",
      reason: "Colis endommagé",
      note: "Le vendeur a livré conformément.",
    },
  ] as const;

  for (const { scenario, reason, note } of resolved) {
    await page.goto(`/litiges/${disputeFixtureId(scenario, current)}`);
    await expectPageShell(page);
    await expect(
      page.getByRole("heading", { level: 1, name: "Litige", exact: true }),
    ).toBeVisible();
    await expect(page.getByText(reason, { exact: true })).toBeVisible();
    await expect(page.getByText("Note de résolution", { exact: true })).toBeVisible();
    await expect(page.getByText(note, { exact: true })).toBeVisible();
    await expect(page.getByText("Résolu le", { exact: true })).toBeVisible();
    await expect(page.locator("section.card").filter({ hasText: "Résolu le" })).toContainText(
      /\d{4}/,
    );
    await expect(page.getByLabel("Décision", { exact: true })).toHaveCount(0);
    await expect(control(page, "Résoudre le litige")).toHaveCount(0);
  }
  expectNoPageProblems(problems);

  const releaseNote = "Le vendeur a livré conformément.";
  const releaseDispute = `/litiges/${disputeFixtureId("resolved-release", current)}`;

  const sellerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const sellerPage = await sellerContext.newPage();
  const sellerProblems = watchPage(sellerPage);
  try {
    await login(sellerPage, orderSellerEmail(current), E2E_ORDERS_PASSWORD);
    await sellerPage.goto(releaseDispute);
    await expectPageShell(sellerPage);
    await expect(sellerPage.getByText(releaseNote, { exact: true })).toBeVisible();
    await expect(sellerPage.getByText("Résolu le", { exact: true })).toBeVisible();
    await expect(sellerPage.getByLabel("Décision", { exact: true })).toHaveCount(0);
    expectNoPageProblems(sellerProblems);
  } finally {
    await sellerContext.close();
  }

  const adminContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const adminPage = await adminContext.newPage();
  const adminProblems = watchPage(adminPage);
  try {
    await login(adminPage, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD);
    await adminPage.goto(releaseDispute);
    await expectPageShell(adminPage);
    await expect(adminPage.getByText(releaseNote, { exact: true })).toBeVisible();
    await expect(adminPage.getByText("Résolu le", { exact: true })).toBeVisible();
    await expect(adminPage.getByLabel("Décision", { exact: true })).toHaveCount(0);
    await expect(control(adminPage, "Résoudre le litige")).toHaveCount(0);
    expectNoPageProblems(adminProblems);
  } finally {
    await adminContext.close();
  }
});

test("order page shows the resolved dispute panel, zero escrow and the resolution timeline", async ({
  browser,
  page,
}) => {
  const current = project();
  const orderId = orderFixtureId("badge-refunded", current);
  const disputeId = disputeFixtureId("badge-refunded", current);
  const note = "Article non conforme, remboursement accepté.";
  const problems = watchPage(page);
  await loginBuyer(page);
  await page.goto(`/commandes/${orderId}`);
  await expectPageShell(page);
  await expectStatusBadge(page, "Remboursée");
  await expect(detailRow(page, "Total")).toContainText(amountPattern("530,00"));
  await expect(detailRow(page, "Séquestre")).toContainText(amountPattern("0,00"));
  await expect(page.getByRole("heading", { level: 2, name: "Litige", exact: true })).toBeVisible();
  await expectStatusBadge(page, "Remboursé");
  await expect(page.getByText("Non conforme à la description", { exact: true })).toBeVisible();
  await expect(
    page.getByText("L'article reçu ne correspond pas du tout à la description de l'annonce.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.getByText("Note de résolution", { exact: true })).toBeVisible();
  await expect(page.getByText(note, { exact: true })).toBeVisible();
  const disputeLink = page.getByRole("link", { name: "Voir le litige", exact: true });
  await expect(disputeLink).toBeVisible();
  await expect(disputeLink).toHaveAttribute("href", `/litiges/${disputeId}`);
  const timeline = page.locator(".order-timeline");
  await expect(timeline.locator("li")).toHaveCount(5);
  await expect(timeline).toContainText("Litige ouvert");
  await expect(timeline).toContainText("Litige résolu");
  expectNoPageProblems(problems);

  const sellerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const sellerPage = await sellerContext.newPage();
  const sellerProblems = watchPage(sellerPage);
  try {
    await login(sellerPage, orderSellerEmail(current), E2E_ORDERS_PASSWORD);
    await sellerPage.goto(`/commandes/${orderId}`);
    await expectPageShell(sellerPage);
    await expect(
      sellerPage.getByRole("heading", { level: 2, name: "Litige", exact: true }),
    ).toBeVisible();
    await expect(sellerPage.getByText(note, { exact: true })).toBeVisible();
    await expect(detailRow(sellerPage, "Séquestre")).toContainText(amountPattern("0,00"));
    expectNoPageProblems(sellerProblems);
  } finally {
    await sellerContext.close();
  }
});

test("open dispute form shows the exact dispute-window deadline date", async ({ page }) => {
  const current = project();
  const orderId = orderFixtureId("badge-delivered", current);
  const problems = watchPage(page);
  await loginBuyer(page);
  await page.goto(`/commandes/${orderId}`);
  await expectPageShell(page);
  await expect(page.getByText("Litige possible jusqu'au", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Ouvrir un litige", exact: true }).click();
  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { level: 1, name: "Ouvrir un litige", exact: true }),
  ).toBeVisible();
  const deadlineCard = page
    .locator("section.card")
    .filter({ hasText: "Litige possible jusqu'au" })
    .first();
  await expect(deadlineCard).toBeVisible();
  await expect(deadlineCard).toContainText(/\d{4}/);
  expectNoPageProblems(problems);
});

test("resolved dispute detail shows who resolved it", async ({ page }) => {
  const current = project();
  const problems = watchPage(page);
  await loginBuyer(page);
  await page.goto(`/litiges/${disputeFixtureId("resolved-release", current)}`);
  await expectPageShell(page);
  await expect(page.getByText(/résolu par/i).first()).toBeVisible();
  await expect(page.getByText(/Admin E2E|admin-e2e@souk\.test/).first()).toBeVisible();
  expectNoPageProblems(problems);
});

test("admin resolution validation rejects empty, blank and overlong notes and retains the decision and note", async ({
  page,
}) => {
  const current = project();
  const disputeId = disputeFixtureId("badge-disputed", current);
  const problems = watchPage(page);
  await login(page, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD);

  const attempts = [
    { decisionPattern: /rembours/i, note: "" },
    { decisionPattern: /vers|libér|vendeur/i, note: "   " },
    { decisionPattern: /partag/i, note: "N".repeat(501) },
  ] as const;

  for (const attempt of attempts) {
    await page.goto(`/litiges/${disputeId}`);
    await expectPageShell(page);
    await expectStatusBadge(page, "Ouvert");
    const form = formWithButton(page, "Résoudre le litige");
    const decision = page.getByLabel("Décision", { exact: true });
    await expect(decision).toBeVisible();
    await selectFrenchOption(decision, attempt.decisionPattern);
    const decisionValue = await decision.inputValue();
    // Bypass native guards so the server-side French validation is exercised.
    await form.evaluate((element) => {
      element.setAttribute("novalidate", "");
      for (const field of element.querySelectorAll("textarea[maxlength]")) {
        field.removeAttribute("maxlength");
      }
    });
    await page.getByLabel("Note", { exact: true }).fill(attempt.note);
    await form.getByRole("button", { name: "Résoudre le litige", exact: true }).click();

    await expectPageShell(page);
    await expect(page).toHaveURL(new RegExp(`/litiges/${disputeId}(?:/resoudre)?(?:[?#]|$)`));
    await expectFrenchValidationError(page);
    await expect(page.getByLabel("Décision", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Décision", { exact: true })).toHaveValue(decisionValue);
    await expect(page.getByLabel("Note", { exact: true })).toHaveValue(attempt.note);
    await expectStatusBadge(page, "Ouvert");
  }
  expectNoPageProblems(withoutExpectedHttpProblems(problems, [422]));
});

test("admin resolution works with JavaScript disabled", async ({ browser }) => {
  const current = project();
  const disputeId = disputeFixtureId("nojs-resolve", current);
  const orderId = orderFixtureId("nojs-resolve", current);
  const note = "Résolution sans JavaScript, remboursement accepté.";
  const context = await browser.newContext({
    baseURL: E2E_BASE_URL,
    javaScriptEnabled: false,
  });
  const page = await context.newPage();
  const problems = watchPage(page);
  try {
    await login(page, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD);
    await page.goto(`/litiges/${disputeId}`);
    await expectPageShell(page);
    await expectStatusBadge(page, "Ouvert");
    await selectFrenchOption(page.getByLabel("Décision", { exact: true }), /rembours/i);
    await page.getByLabel("Note", { exact: true }).fill(note);
    await page.getByRole("button", { name: "Résoudre le litige", exact: true }).click();

    await expectPageShell(page);
    await expect(page).toHaveURL(new RegExp(`/litiges/${disputeId}(?:[?#]|$)`));
    await expectStatusBadge(page, "Remboursé");
    await expect(page.getByText(note, { exact: true })).toBeVisible();
    await expect(control(page, "Résoudre le litige")).toHaveCount(0);

    await page.goto(`/commandes/${orderId}`);
    await expectPageShell(page);
    await expectStatusBadge(page, "Remboursée");
    await expect(detailRow(page, "Séquestre")).toContainText(amountPattern("0,00"));
    expectNoPageProblems(problems);
  } finally {
    await context.close();
  }
});

test("admin dispute page with the resolution form has no horizontal overflow at 390 px", async ({
  page,
}) => {
  const current = project();
  const problems = watchPage(page);
  await login(page, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD);
  await page.setViewportSize({ width: 390, height: 844 });
  const path = `/litiges/${disputeFixtureId("badge-disputed", current)}`;
  await page.goto(path);
  await expectPageShell(page);
  await expect(page.getByLabel("Décision", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Note", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Résoudre le litige", exact: true })).toBeVisible();
  await expectNoHorizontalOverflow(page, path);
  expectNoPageProblems(problems);
});

test("admin cannot open a dispute, and unknown or non-party dispute pages leak nothing", async ({
  browser,
  page,
}) => {
  const current = project();
  const problems = watchPage(page);
  await login(page, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD);
  const adminOpen = await page.goto(
    `/commandes/${orderFixtureId("badge-delivered", current)}/litige`,
  );
  expect(adminOpen?.status()).toBe(403);
  await expectPageShell(page);
  await expect(page.getByText(/seul l'acheteur/i).first()).toBeVisible();
  await expect(page.getByLabel("Motif", { exact: true })).toHaveCount(0);
  expectNoPageProblems(withoutExpectedHttpProblems(problems, [403]));

  const intruderContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const intruderPage = await intruderContext.newPage();
  const intruderProblems = watchPage(intruderPage);
  try {
    await login(intruderPage, orderIntruderEmail(current), E2E_ORDERS_PASSWORD);
    const open = await intruderPage.goto(
      `/commandes/${orderFixtureId("badge-delivered", current)}/litige`,
    );
    expect(open?.status()).toBe(403);
    await expectPageShell(intruderPage);
    await expect(
      intruderPage.getByText(orderListingTitle("badge-delivered", current), { exact: true }),
    ).toHaveCount(0);
    await expect(intruderPage.getByLabel("Motif", { exact: true })).toHaveCount(0);
    expectNoPageProblems(withoutExpectedHttpProblems(intruderProblems, [403]));
  } finally {
    await intruderContext.close();
  }

  const buyerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const buyerPage = await buyerContext.newPage();
  const buyerProblems = watchPage(buyerPage);
  try {
    await loginBuyer(buyerPage);
    const unknownDispute = await buyerPage.goto(`/litiges/e2e-dispute-introuvable-${current}`);
    expect(unknownDispute?.status()).toBe(404);
    await expectPageShell(buyerPage);
    await expect(buyerPage.getByText(/litige introuvable/i).first()).toBeVisible();
    await expect(buyerPage.getByLabel("Décision", { exact: true })).toHaveCount(0);

    const unknownOpen = await buyerPage.goto(`/commandes/e2e-order-introuvable-${current}/litige`);
    expect(unknownOpen?.status()).toBe(404);
    await expectPageShell(buyerPage);
    await expect(buyerPage.getByText(/commande introuvable/i).first()).toBeVisible();
    await expect(buyerPage.getByLabel("Motif", { exact: true })).toHaveCount(0);
    expectNoPageProblems(withoutExpectedHttpProblems(buyerProblems, [404]));
  } finally {
    await buyerContext.close();
  }
});

// --- M9-05 audit additions (review page and seller rating clauses only) ---
// Accessible contract pinned from the current markup: the star rating is a
// native <select> labelled "Note" (required, options 1-5 labelled in
// étoiles), not radio buttons; the comment is an optional textarea capped
// at 500 characters. Native controls keep the form operable by keyboard
// and without JavaScript.

function statCardValue(page: Page, label: string): Locator {
  return page
    .locator(".stat-card")
    .filter({ has: page.getByText(label, { exact: true }) })
    .locator(".stat-value");
}

async function expectSellerStars(page: Page, stars: string): Promise<void> {
  await expect(page.locator(".seller-stars").first()).toHaveText(stars);
}

test("review form pins the star-rating select, optional comment and current seller rating", async ({
  page,
}) => {
  const current = project();
  const orderId = orderFixtureId("review-forbidden", current);
  const problems = watchPage(page);
  await loginBuyer(page);
  await page.goto(`/commandes/${orderId}/avis`);
  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { level: 1, name: "Laisser un avis", exact: true }),
  ).toBeVisible();
  // The shared order seller carries one seeded 4-star review.
  await expect(page.getByText("Note actuelle : 4,0 / 5", { exact: true })).toBeVisible();
  const orderLink = page.getByRole("link", {
    name: orderListingTitle("review-forbidden", current),
    exact: true,
  });
  await expect(orderLink).toBeVisible();
  await expect(orderLink).toHaveAttribute("href", `/commandes/${orderId}`);
  await expect(page.getByText(new RegExp(`Vendeur : ${orderSellerName(current)}`))).toBeVisible();

  const rating = page.getByLabel("Note", { exact: true });
  await expect(rating).toBeVisible();
  expect(await rating.getAttribute("id")).toBe("review-rating");
  expect(await rating.getAttribute("name")).toBe("rating");
  expect(await rating.getAttribute("required")).not.toBeNull();
  await expectExactOptions(rating, [
    ["1", "1 étoile"],
    ["2", "2 étoiles"],
    ["3", "3 étoiles"],
    ["4", "4 étoiles"],
    ["5", "5 étoiles"],
  ] as const);

  const comment = page.getByLabel("Commentaire (facultatif)", { exact: true });
  await expect(comment).toBeVisible();
  expect(await comment.getAttribute("maxlength")).toBe("500");
  expect(await comment.getAttribute("required")).toBeNull();
  await expect(page.getByText("500 caractères maximum.", { exact: true })).toBeVisible();

  const form = formWithButton(page, "Publier l'avis");
  await expectHiddenFormFields(form);
  await expect(form.getByRole("button", { name: "Publier l'avis", exact: true })).toBeVisible();
  expectNoPageProblems(problems);
});

test("review rating is operable by keyboard from focus through the comment field", async ({
  page,
}) => {
  const current = project();
  const orderId = orderFixtureId("review-forbidden", current);
  const problems = watchPage(page);
  await loginBuyer(page);
  await page.goto(`/commandes/${orderId}/avis`);
  await expectPageShell(page);

  const rating = page.getByLabel("Note", { exact: true });
  await rating.focus();
  await expect.poll(() => page.evaluate("document.activeElement?.id")).toBe("review-rating");
  await expect(rating).toHaveValue("1");
  await page.keyboard.press("ArrowDown");
  await expect(rating).toHaveValue("2");
  await page.keyboard.press("ArrowDown");
  await expect(rating).toHaveValue("3");
  await page.keyboard.press("ArrowUp");
  await expect(rating).toHaveValue("2");

  await page.keyboard.press("Tab");
  await expect.poll(() => page.evaluate("document.activeElement?.id")).toBe("review-comment");
  await page.keyboard.type("Commentaire saisi au clavier.");
  await expect(page.getByLabel("Commentaire (facultatif)", { exact: true })).toHaveValue(
    "Commentaire saisi au clavier.",
  );

  await page.keyboard.press("Tab");
  const focusedLabel = await page.evaluate("document.activeElement?.textContent?.trim()");
  expect(focusedLabel).toBe("Publier l'avis");
  expectNoPageProblems(problems);
});

test("review validation rejects tampered ratings and an overlong comment and retains the comment", async ({
  page,
}) => {
  const current = project();
  const orderId = orderFixtureId("review-forbidden", current);
  const problems = watchPage(page);
  await loginBuyer(page);

  const ratingAttempts = [
    { tampered: "0", comment: "Commentaire conservé pour la note zéro." },
    { tampered: "6", comment: "Commentaire conservé pour la note six." },
    { tampered: "2.5", comment: "Commentaire conservé pour la note décimale." },
  ] as const;

  for (const attempt of ratingAttempts) {
    await page.goto(`/commandes/${orderId}/avis`);
    await expectPageShell(page);
    await expect(
      page.getByRole("heading", { level: 1, name: "Laisser un avis", exact: true }),
    ).toBeVisible();
    const form = formWithButton(page, "Publier l'avis");
    // Bypass native guards and tamper the select value so the server-side
    // French validation is exercised through a real browser form submit.
    await form.evaluate((element, tampered) => {
      element.setAttribute("novalidate", "");
      const select = element.querySelector("#review-rating");
      if (select !== null) {
        select.value = tampered;
      }
    }, attempt.tampered);
    await page.getByLabel("Commentaire (facultatif)", { exact: true }).fill(attempt.comment);
    await form.getByRole("button", { name: "Publier l'avis", exact: true }).click();

    await expectPageShell(page);
    await expect(page).toHaveURL(new RegExp(`/commandes/${orderId}/avis(?:[?#]|$)`));
    await expect(page.getByRole("alert").first()).toContainText(
      "La note doit être un nombre entier entre 1 et 5.",
    );
    await expect(page.getByLabel("Commentaire (facultatif)", { exact: true })).toHaveValue(
      attempt.comment,
    );
    await expect(page.getByLabel("Note", { exact: true })).toBeVisible();
  }

  // A missing rating field is rejected the same way.
  await page.goto(`/commandes/${orderId}/avis`);
  await expectPageShell(page);
  const missingForm = formWithButton(page, "Publier l'avis");
  await missingForm.evaluate((element) => {
    element.setAttribute("novalidate", "");
    element.querySelector("#review-rating")?.removeAttribute("name");
  });
  await page
    .getByLabel("Commentaire (facultatif)", { exact: true })
    .fill("Commentaire conservé sans champ de note.");
  await missingForm.getByRole("button", { name: "Publier l'avis", exact: true }).click();
  await expectPageShell(page);
  await expect(page).toHaveURL(new RegExp(`/commandes/${orderId}/avis(?:[?#]|$)`));
  await expect(page.getByRole("alert").first()).toContainText(
    "La note doit être un nombre entier entre 1 et 5.",
  );
  await expect(page.getByLabel("Commentaire (facultatif)", { exact: true })).toHaveValue(
    "Commentaire conservé sans champ de note.",
  );

  // An overlong comment is rejected with the rating retained.
  const overlong = "x".repeat(501);
  await page.goto(`/commandes/${orderId}/avis`);
  await expectPageShell(page);
  const overlongForm = formWithButton(page, "Publier l'avis");
  await overlongForm.evaluate((element) => {
    element.setAttribute("novalidate", "");
    element.querySelector("#review-comment")?.removeAttribute("maxlength");
  });
  await page.getByLabel("Note", { exact: true }).selectOption("5");
  await page.getByLabel("Commentaire (facultatif)", { exact: true }).fill(overlong);
  await overlongForm.getByRole("button", { name: "Publier l'avis", exact: true }).click();
  await expectPageShell(page);
  await expect(page).toHaveURL(new RegExp(`/commandes/${orderId}/avis(?:[?#]|$)`));
  await expect(page.getByRole("alert").first()).toContainText(
    "Le commentaire doit contenir au maximum 500 caractères.",
  );
  await expect(page.getByLabel("Note", { exact: true })).toHaveValue("5");
  await expect(page.getByLabel("Commentaire (facultatif)", { exact: true })).toHaveValue(overlong);

  // No attempt above may have created a review.
  await page.goto(`/commandes/${orderId}`);
  await expectPageShell(page);
  await expect(page.getByRole("link", { name: "Laisser un avis", exact: true })).toBeVisible();
  await expect(
    page.getByRole("heading", { level: 2, name: "Avis de l'acheteur", exact: true }),
  ).toHaveCount(0);
  expectNoPageProblems(withoutExpectedHttpProblems(problems, [422]));
});

test("buyer cannot review funded, shipped, delivered, disputed, refunded or cancelled orders", async ({
  page,
}) => {
  const current = project();
  const problems = watchPage(page);
  await loginBuyer(page);

  const scenarios = [
    "badge-funded",
    "badge-shipped",
    "badge-delivered",
    "badge-disputed",
    "badge-refunded",
    "badge-cancelled",
  ] as const;
  for (const scenario of scenarios) {
    const response = await page.goto(`/commandes/${orderFixtureId(scenario, current)}/avis`);
    expect(response?.status(), scenario).toBe(409);
    await expectPageShell(page);
    await expect(
      page.getByRole("heading", { level: 1, name: "Avis impossible", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Cette commande ne peut pas encore être évaluée.", { exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel("Note", { exact: true })).toHaveCount(0);
    await expect(page.getByLabel("Commentaire (facultatif)", { exact: true })).toHaveCount(0);
    await expect(control(page, "Publier l'avis")).toHaveCount(0);
  }
  expectNoPageProblems(withoutExpectedHttpProblems(problems, [409]));
});

test("only the buyer sees the review form: seller, review seller, admin and intruder are refused without leaks", async ({
  browser,
}) => {
  const current = project();
  const reviewOrder = orderFixtureId("review", current);
  const reviewTitle = orderListingTitle("review", current);

  async function expectBuyerOnlyRefusal(page: Page, email: string, orderId: string): Promise<void> {
    const problems = watchPage(page);
    try {
      await login(page, email, E2E_ORDERS_PASSWORD);
      const response = await page.goto(`/commandes/${orderId}/avis`);
      expect(response?.status()).toBe(403);
      await expectPageShell(page);
      await expect(
        page.getByRole("heading", { level: 1, name: "Accès refusé", exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText("Seul l'acheteur de cette commande peut laisser un avis.", {
          exact: true,
        }),
      ).toBeVisible();
      await expect(page.getByLabel("Note", { exact: true })).toHaveCount(0);
      await expect(page.getByLabel("Commentaire (facultatif)", { exact: true })).toHaveCount(0);
      await expect(control(page, "Publier l'avis")).toHaveCount(0);
      expectNoPageProblems(withoutExpectedHttpProblems(problems, [403]));
    } finally {
      await page.context().close();
    }
  }

  // The order's own seller (shared seller on badge-split, review seller on review).
  const sellerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  await expectBuyerOnlyRefusal(
    await sellerContext.newPage(),
    orderSellerEmail(current),
    orderFixtureId("badge-split", current),
  );
  const reviewSellerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  await expectBuyerOnlyRefusal(
    await reviewSellerContext.newPage(),
    orderReviewSellerEmail(current),
    reviewOrder,
  );
  const adminContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  await expectBuyerOnlyRefusal(await adminContext.newPage(), E2E_ADMIN_EMAIL, reviewOrder);

  const intruderContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const intruderPage = await intruderContext.newPage();
  const intruderProblems = watchPage(intruderPage);
  try {
    await login(intruderPage, orderIntruderEmail(current), E2E_ORDERS_PASSWORD);
    const response = await intruderPage.goto(`/commandes/${reviewOrder}/avis`);
    expect(response?.status()).toBe(403);
    await expectPageShell(intruderPage);
    await expect(
      intruderPage.getByRole("heading", { level: 1, name: "Accès refusé", exact: true }),
    ).toBeVisible();
    await expect(
      intruderPage.getByText("Vous n'avez pas accès à cette commande.", { exact: true }),
    ).toBeVisible();
    await expect(intruderPage.getByText(reviewTitle, { exact: true })).toHaveCount(0);
    await expect(intruderPage.getByLabel("Note", { exact: true })).toHaveCount(0);
    await expect(control(intruderPage, "Publier l'avis")).toHaveCount(0);
    expectNoPageProblems(withoutExpectedHttpProblems(intruderProblems, [403]));
  } finally {
    await intruderContext.close();
  }

  const buyerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const buyerPage = await buyerContext.newPage();
  const buyerProblems = watchPage(buyerPage);
  try {
    await loginBuyer(buyerPage);
    const unknown = await buyerPage.goto(`/commandes/e2e-order-introuvable-${current}/avis`);
    expect(unknown?.status()).toBe(404);
    await expectPageShell(buyerPage);
    await expect(
      buyerPage.getByRole("heading", { level: 1, name: "Commande introuvable", exact: true }),
    ).toBeVisible();
    await expect(
      buyerPage.getByText("Cette commande n'existe pas.", { exact: true }),
    ).toBeVisible();
    await expect(buyerPage.getByLabel("Note", { exact: true })).toHaveCount(0);
    expectNoPageProblems(withoutExpectedHttpProblems(buyerProblems, [404]));
  } finally {
    await buyerContext.close();
  }
});

test("an already-reviewed order refuses a second review and shows the existing review on the order page", async ({
  page,
}) => {
  const current = project();
  const orderId = orderFixtureId("badge-completed", current);
  const problems = watchPage(page);
  await loginBuyer(page);

  const response = await page.goto(`/commandes/${orderId}/avis`);
  expect(response?.status()).toBe(409);
  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { level: 1, name: "Avis déjà publié", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Vous avez déjà laissé un avis pour cette commande.", { exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel("Note", { exact: true })).toHaveCount(0);
  await expect(control(page, "Publier l'avis")).toHaveCount(0);

  await page.goto(`/commandes/${orderId}`);
  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { level: 2, name: "Avis de l'acheteur", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("4,0 / 5", { exact: true }).first()).toBeVisible();
  await expect(
    page.getByText("Très bon échange, article conforme.", { exact: true }),
  ).toBeVisible();
  await expect(control(page, "Laisser un avis")).toHaveCount(0);
  expectNoPageProblems(withoutExpectedHttpProblems(problems, [409]));
});

test("buyer submits a review on a SPLIT order and a second visit is refused", async ({ page }) => {
  const current = project();
  const orderId = orderFixtureId("review-split", current);
  const comment = "Partage accepté, merci <script>alert(1)</script>.";
  const problems = watchPage(page);
  let dialogOpened = false;
  page.on("dialog", async (dialog) => {
    dialogOpened = true;
    await dialog.dismiss();
  });
  await loginBuyer(page);
  await page.goto(`/commandes/${orderId}`);
  await expectPageShell(page);
  await expectStatusBadge(page, "Partagée");
  const reviewLink = page.getByRole("link", { name: "Laisser un avis", exact: true });
  await expect(reviewLink).toBeVisible();
  await expect(reviewLink).toHaveAttribute("href", `/commandes/${orderId}/avis`);
  await reviewLink.click();

  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { level: 1, name: "Laisser un avis", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Note actuelle : aucun avis pour le moment", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(new RegExp(`Vendeur : ${orderReviewSplitSellerName(current)}`)),
  ).toBeVisible();

  await page.getByLabel("Note", { exact: true }).selectOption("2");
  await page.getByLabel("Commentaire (facultatif)", { exact: true }).fill(comment);
  await formWithButton(page, "Publier l'avis")
    .getByRole("button", { name: "Publier l'avis", exact: true })
    .click();

  await expectPageShell(page);
  await expect(page).toHaveURL(new RegExp(`/commandes/${orderId}(?:[?#]|$)`));
  await expect(
    page.getByText("Avis publié. Merci pour votre retour.", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { level: 2, name: "Avis de l'acheteur", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("2,0 / 5", { exact: true }).first()).toBeVisible();
  await expect(page.getByText(comment, { exact: true })).toBeVisible();
  await expect(page.locator(".order-timeline")).toContainText("Avis reçu");
  await expect(control(page, "Laisser un avis")).toHaveCount(0);
  const injectedScripts = (await page.evaluate(
    "Array.from(document.scripts).filter((script) => (script.textContent || '').includes('alert(1)')).length",
  )) as number;
  expect(injectedScripts).toBe(0);
  expect(dialogOpened).toBe(false);

  const again = await page.goto(`/commandes/${orderId}/avis`);
  expect(again?.status()).toBe(409);
  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { level: 1, name: "Avis déjà publié", exact: true }),
  ).toBeVisible();
  await expect(control(page, "Publier l'avis")).toHaveCount(0);
  expectNoPageProblems(withoutExpectedHttpProblems(problems, [409]));
});

test("buyer submits a review with an empty comment and JavaScript disabled", async ({
  browser,
}) => {
  const current = project();
  const orderId = orderFixtureId("review-nojs", current);
  const context = await browser.newContext({
    baseURL: E2E_BASE_URL,
    javaScriptEnabled: false,
  });
  const page = await context.newPage();
  const problems = watchPage(page);
  try {
    await loginBuyer(page);
    await page.goto(`/commandes/${orderId}/avis`);
    await expectPageShell(page);
    await expect(
      page.getByRole("heading", { level: 1, name: "Laisser un avis", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Note actuelle : aucun avis pour le moment", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText(new RegExp(`Vendeur : ${orderReviewNojsSellerName(current)}`)),
    ).toBeVisible();

    await page.getByLabel("Note", { exact: true }).selectOption("3");
    await page.getByLabel("Commentaire (facultatif)", { exact: true }).fill("");
    await page.getByRole("button", { name: "Publier l'avis", exact: true }).click();

    await expectPageShell(page);
    await expect(page).toHaveURL(new RegExp(`/commandes/${orderId}(?:[?#]|$)`));
    await expect(
      page.getByText("Avis publié. Merci pour votre retour.", { exact: true }),
    ).toBeVisible();
    const panel = page.locator("section.card").filter({
      has: page.getByRole("heading", { level: 2, name: "Avis de l'acheteur", exact: true }),
    });
    await expect(panel).toBeVisible();
    await expect(panel.getByText("3,0 / 5", { exact: true })).toBeVisible();
    // An empty comment stores null, so the panel shows rating and date only.
    await expect(panel.locator("p")).toHaveCount(2);
    await expect(page.locator(".order-timeline")).toContainText("Avis reçu");
    await expect(control(page, "Laisser un avis")).toHaveCount(0);
    expectNoPageProblems(problems);
  } finally {
    await context.close();
  }
});

test("seller rating updates on the listing and the seller profile after a review is submitted", async ({
  page,
}) => {
  const current = project();
  const seedListingId = orderListingId("review-display-seed", current);
  const displayOrderId = orderFixtureId("review-display", current);
  const displayListingId = orderListingId("review-display", current);
  const comment = "Second achat chez ce vendeur, service impeccable.";
  const problems = watchPage(page);
  await loginBuyer(page);

  // Before: the seeded 4-star review drives listing and profile displays.
  await page.goto(`/annonces/${seedListingId}`);
  await expectPageShell(page);
  await expect(page.getByText(orderReviewDisplaySellerName(current)).first()).toBeVisible();
  await expect(page.locator(".seller-rating").first()).toHaveText("4,0 / 5 — 1 avis");
  await expectSellerStars(page, "★★★★☆");
  await page.getByRole("link", { name: "Voir le profil du vendeur" }).click();
  await expect(page).toHaveURL(/\/vendeurs\//);
  await expectPageShell(page);
  await expect(page.locator(".seller-rating").first()).toHaveText("4,0 / 5 — 1 avis");
  await expectSellerStars(page, "★★★★☆");
  await expect(statCardValue(page, "Annonces actives")).toHaveText("0");
  await expect(statCardValue(page, "Articles vendus")).toHaveText("2");
  await expect(statCardValue(page, "Avis")).toHaveText("1");

  // Submit a 5-star review; the average becomes 4.5 over two reviews.
  await page.goto(`/commandes/${displayOrderId}/avis`);
  await expectPageShell(page);
  await expect(page.getByText("Note actuelle : 4,0 / 5", { exact: true })).toBeVisible();
  await page.getByLabel("Note", { exact: true }).selectOption("5");
  await page.getByLabel("Commentaire (facultatif)", { exact: true }).fill(comment);
  await formWithButton(page, "Publier l'avis")
    .getByRole("button", { name: "Publier l'avis", exact: true })
    .click();
  await expectPageShell(page);
  await expect(page).toHaveURL(new RegExp(`/commandes/${displayOrderId}(?:[?#]|$)`));
  await expect(page.getByText(comment, { exact: true })).toBeVisible();

  // After: listing detail and seller profile show the updated average,
  // count and decorative stars (4.5 rounds to five filled stars).
  await page.goto(`/annonces/${displayListingId}`);
  await expectPageShell(page);
  await expect(page.locator(".seller-rating").first()).toHaveText("4,5 / 5 — 2 avis");
  await expectSellerStars(page, "★★★★★");
  await page.getByRole("link", { name: "Voir le profil du vendeur" }).click();
  await expect(page).toHaveURL(/\/vendeurs\//);
  await expectPageShell(page);
  await expect(
    page.getByRole("heading", {
      level: 1,
      name: orderReviewDisplaySellerName(current),
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.locator(".seller-rating").first()).toHaveText("4,5 / 5 — 2 avis");
  await expectSellerStars(page, "★★★★★");
  await expect(statCardValue(page, "Annonces actives")).toHaveText("0");
  await expect(statCardValue(page, "Articles vendus")).toHaveText("2");
  await expect(statCardValue(page, "Avis")).toHaveText("2");
  expectNoPageProblems(problems);
});
