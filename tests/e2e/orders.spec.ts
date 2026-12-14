import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  E2E_BASE_URL,
  E2E_ORDERS_PASSWORD,
  orderBuyerEmail,
  orderBuyerName,
  orderEmptyBuyerEmail,
  orderEmptySellerEmail,
  orderFixtureId,
  orderIntruderEmail,
  orderListingTitle,
  orderReviewSellerEmail,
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

// M6-07 order pages contract (PLAN.md §5.5, §11; docs/API.md §8):
// - Buyer list `/commandes` (H1 "Mes commandes") and seller list
//   `/vendre/commandes` (H1 "Commandes reçues") link every row to the detail,
//   show the French status badges, and have French empty states.
// - Detail `/commandes/:id` is visible to the buyer or seller only, otherwise a
//   French 403; anonymous visitors are redirected to login with `next`.
// - Detail shows price, shipping, total, fee, escrow "Séquestre", both contact
//   e-mails, an "Historique" timeline, and action forms with a hidden CSRF token
//   and a UUID idempotency key.
// - Seller ships a FUNDED order, buyer confirms a SHIPPED order, and buyer
//   cancels a FUNDED order through the `/annuler` confirmation page. Every POST
//   works without JavaScript.
// - All pages keep the shared shell, have one H1, no console/network failures,
//   and no horizontal overflow at 390 px.
// - M9-03 pins the remaining orders acceptance: every status row on both
//   lists (counterparty + total), the escrow amount per status and the
//   free-shipping wording, the French timeline labels per status, the
//   lifecycle date/carrier rows, a wrong-party action matrix for both
//   parties (including the review entry: buyer-only, COMPLETED/SPLIT with
//   no review yet), the cancel confirmation page's non-cancelable and
//   seller refusals, ship-form server validation (empty/blank/overlong
//   carrier and tracking), anonymous/non-party/unknown-order refusals
//   without leaks, the carrier/tracking presentation after shipping, the
//   no-JS confirm and cancel chains, and 390 px overflow on the seller
//   ship form and the panel-heavy terminal details. Mutating M9-03 flows
//   use dedicated per-project seeded orders (env.ts/server.ts).

const STATUS_LABELS = {
  "badge-funded": "Séquestre",
  "badge-shipped": "Expédiée",
  "badge-delivered": "Livrée",
  "badge-disputed": "Litige",
  "badge-refunded": "Remboursée",
  "badge-completed": "Terminée",
  "badge-split": "Partagée",
  "badge-cancelled": "Annulée",
} as const;

type StatusScenario = keyof typeof STATUS_LABELS;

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

async function expectTimeline(page: Page, labels: string[]): Promise<void> {
  const timeline = page.locator(".order-timeline");
  await expect(timeline).toBeVisible();
  await expect(timeline.locator("li")).toHaveCount(labels.length);
  await expect(timeline.locator("time")).toHaveCount(labels.length);
  for (const label of labels) {
    await expect(timeline).toContainText(label);
  }
}

const ORDER_ACTION_NAMES = [
  "Expédier",
  "Confirmer la réception",
  "Annuler la commande",
  "Ouvrir un litige",
  "Laisser un avis",
] as const;

async function expectOnlyOrderActions(page: Page, visible: readonly string[]): Promise<void> {
  for (const name of ORDER_ACTION_NAMES) {
    if (visible.includes(name)) {
      await expect(control(page, name)).toBeVisible();
    } else {
      await expect(control(page, name)).toHaveCount(0);
    }
  }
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

function orderEntry(page: Page, title: string): Locator {
  return page
    .locator('tr, [role="row"], [role="listitem"], article, li')
    .filter({ hasText: title })
    .first();
}

async function loginBuyer(page: Page): Promise<void> {
  await login(page, orderBuyerEmail(project()), E2E_ORDERS_PASSWORD);
}

async function loginSeller(page: Page): Promise<void> {
  await login(page, orderSellerEmail(project()), E2E_ORDERS_PASSWORD);
}

test("anonymous visitors are redirected to login with a next target from order pages", async ({
  page,
}) => {
  const current = project();
  const problems = watchPage(page);
  const targets = [
    "/commandes",
    "/vendre/commandes",
    `/commandes/${orderFixtureId("badge-funded", current)}`,
  ];

  for (const target of targets) {
    await page.goto(target);
    await expectLoginRedirect(page, target);
    await expectPageShell(page);
  }

  expectNoPageProblems(problems);
});

test("buyer list shows the French heading, order rows, links and empty state", async ({
  browser,
  page,
}) => {
  const current = project();
  const problems = watchPage(page);
  await loginBuyer(page);
  await page.goto("/commandes");
  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { level: 1, name: "Mes commandes", exact: true }),
  ).toBeVisible();

  for (const scenario of ["badge-funded", "badge-shipped"] as const) {
    const id = orderFixtureId(scenario, current);
    const title = orderListingTitle(scenario, current);
    const row = orderEntry(page, title);
    await expect(row).toBeVisible();
    await expect(row).toContainText(STATUS_LABELS[scenario]);
    await expect(page.locator(`a[href="/commandes/${id}"]`).first()).toBeVisible();
  }

  expectNoPageProblems(problems);

  const emptyContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const emptyPage = await emptyContext.newPage();
  const emptyProblems = watchPage(emptyPage);
  try {
    await login(emptyPage, orderEmptyBuyerEmail(current), E2E_ORDERS_PASSWORD);
    await emptyPage.goto("/commandes");
    await expectPageShell(emptyPage);
    await expect(
      emptyPage.getByRole("heading", { level: 1, name: "Mes commandes", exact: true }),
    ).toBeVisible();
    await expect(emptyPage.getByText(/aucune commande/i).first()).toBeVisible();
    expectNoPageProblems(emptyProblems);
  } finally {
    await emptyContext.close();
  }
});

test("seller list shows the French heading, order rows, links and empty state", async ({
  browser,
  page,
}) => {
  const current = project();
  const problems = watchPage(page);
  await loginSeller(page);
  await page.goto("/vendre/commandes");
  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { level: 1, name: "Commandes reçues", exact: true }),
  ).toBeVisible();

  for (const scenario of ["badge-funded", "badge-shipped"] as const) {
    const id = orderFixtureId(scenario, current);
    const title = orderListingTitle(scenario, current);
    const row = orderEntry(page, title);
    await expect(row).toBeVisible();
    await expect(row).toContainText(STATUS_LABELS[scenario]);
    await expect(page.locator(`a[href="/commandes/${id}"]`).first()).toBeVisible();
  }

  expectNoPageProblems(problems);

  const emptyContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const emptyPage = await emptyContext.newPage();
  const emptyProblems = watchPage(emptyPage);
  try {
    await login(emptyPage, orderEmptySellerEmail(current), E2E_ORDERS_PASSWORD);
    await emptyPage.goto("/vendre/commandes");
    await expectPageShell(emptyPage);
    await expect(
      emptyPage.getByRole("heading", { level: 1, name: "Commandes reçues", exact: true }),
    ).toBeVisible();
    await expect(emptyPage.getByText(/aucune commande/i).first()).toBeVisible();
    expectNoPageProblems(emptyProblems);
  } finally {
    await emptyContext.close();
  }
});

test("detail shows amounts, escrow, contacts and timeline, and only the seller gets the ship form", async ({
  browser,
  page,
}) => {
  const current = project();
  const fundedId = orderFixtureId("badge-funded", current);
  const shippedId = orderFixtureId("badge-shipped", current);
  const problems = watchPage(page);

  await loginBuyer(page);
  await page.goto(`/commandes/${fundedId}`);
  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { level: 1, name: "Commande", exact: true }),
  ).toBeVisible();
  await expectStatusBadge(page, "Séquestre");
  for (const amount of ["450,00", "30,00", "480,00", "1,00"]) {
    await expectAmount(page, amount);
  }
  await expect(page.getByText("Séquestre", { exact: true }).first()).toBeVisible();
  await expect(page.getByText(orderBuyerEmail(current), { exact: true }).first()).toBeVisible();
  await expect(page.getByText(orderSellerEmail(current), { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/Historique/i).first()).toBeVisible();

  await expect(control(page, "Expédier")).toHaveCount(0);
  await expect(page.getByLabel("Transporteur", { exact: true })).toHaveCount(0);
  await expect(control(page, "Annuler la commande")).toBeVisible();
  await expect(control(page, "Confirmer la réception")).toHaveCount(0);
  expectNoPageProblems(problems);

  const sellerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const sellerPage = await sellerContext.newPage();
  const sellerProblems = watchPage(sellerPage);
  try {
    await loginSeller(sellerPage);
    await sellerPage.goto(`/commandes/${fundedId}`);
    await expectPageShell(sellerPage);
    await expect(sellerPage.getByLabel("Transporteur", { exact: true })).toBeVisible();
    await expect(sellerPage.getByLabel("Numéro de suivi", { exact: true })).toBeVisible();
    const shipForm = formWithButton(sellerPage, "Expédier");
    await expectHiddenFormFields(shipForm);
    await expect(control(sellerPage, "Annuler la commande")).toHaveCount(0);

    await sellerPage.goto(`/commandes/${shippedId}`);
    await expectPageShell(sellerPage);
    await expectStatusBadge(sellerPage, "Expédiée");
    await expect(control(sellerPage, "Expédier")).toHaveCount(0);
    await expect(sellerPage.getByLabel("Transporteur", { exact: true })).toHaveCount(0);
    expectNoPageProblems(sellerProblems);
  } finally {
    await sellerContext.close();
  }
});

test("detail renders every French order status badge", async ({ page }) => {
  const current = project();
  const problems = watchPage(page);
  await loginBuyer(page);

  for (const [scenario, label] of Object.entries(STATUS_LABELS) as [StatusScenario, string][]) {
    await page.goto(`/commandes/${orderFixtureId(scenario, current)}`);
    await expectPageShell(page);
    await expect(
      page.getByRole("heading", { level: 1, name: "Commande", exact: true }),
    ).toBeVisible();
    await expectStatusBadge(page, label);
  }

  expectNoPageProblems(problems);
});

test("seller ships a funded order and the badge becomes Expédiée", async ({ page }) => {
  const current = project();
  const orderId = orderFixtureId("ship", current);
  const problems = watchPage(page);

  await loginSeller(page);
  await page.goto(`/commandes/${orderId}`);
  await expectPageShell(page);
  await expectStatusBadge(page, "Séquestre");

  const form = formWithButton(page, "Expédier");
  await expectHiddenFormFields(form);
  await page.getByLabel("Transporteur", { exact: true }).fill("Amana");
  await page.getByLabel("Numéro de suivi", { exact: true }).fill("SUIVI-123456");
  await form.getByRole("button", { name: "Expédier", exact: true }).click();

  await expectPageShell(page);
  await expect(page).toHaveURL(new RegExp(`/commandes/${orderId}(?:[?#]|$)`));
  await expectFlash(page, /expédi/i);
  await expectStatusBadge(page, "Expédiée");
  await expect(control(page, "Expédier")).toHaveCount(0);
  await expect(page.getByLabel("Transporteur", { exact: true })).toHaveCount(0);

  expectNoPageProblems(problems);
});

test("buyer confirms reception and the badge becomes Livrée with a dispute link", async ({
  page,
}) => {
  const current = project();
  const orderId = orderFixtureId("confirm", current);
  const problems = watchPage(page);

  await loginBuyer(page);
  await page.goto(`/commandes/${orderId}`);
  await expectPageShell(page);
  await expectStatusBadge(page, "Expédiée");

  const form = formWithButton(page, "Confirmer la réception");
  await expectHiddenFormFields(form);
  await form.getByRole("button", { name: "Confirmer la réception", exact: true }).click();

  await expectPageShell(page);
  await expect(page).toHaveURL(new RegExp(`/commandes/${orderId}(?:[?#]|$)`));
  await expectFlash(page, /réception|livr|confirm/i);
  await expectStatusBadge(page, "Livrée");
  await expect(control(page, "Confirmer la réception")).toHaveCount(0);

  const disputeLink = page.getByRole("link", { name: "Ouvrir un litige", exact: true });
  await expect(disputeLink).toBeVisible();
  await expect(disputeLink).toHaveAttribute("href", `/commandes/${orderId}/litige`);

  expectNoPageProblems(problems);
});

test("buyer cancels a funded order through the confirmation page", async ({ page }) => {
  const current = project();
  const orderId = orderFixtureId("cancel", current);
  const problems = watchPage(page);

  await loginBuyer(page);
  await page.goto(`/commandes/${orderId}`);
  await expectPageShell(page);
  await expectStatusBadge(page, "Séquestre");
  await page.getByRole("link", { name: "Annuler la commande", exact: true }).click();
  await expectPageShell(page);
  await expect(page).toHaveURL(new RegExp(`/commandes/${orderId}/annuler(?:[?#]|$)`));

  const form = formWithButton(page, "Confirmer l'annulation");
  await expectHiddenFormFields(form);
  await form.getByRole("button", { name: "Confirmer l'annulation", exact: true }).click();

  await expectPageShell(page);
  await expect(page).toHaveURL(new RegExp(`/commandes/${orderId}(?:[?#]|$)`));
  await expectFlash(page, /annul/i);
  await expectStatusBadge(page, "Annulée");
  await expect(control(page, "Annuler la commande")).toHaveCount(0);
  await expect(control(page, "Laisser un avis")).toHaveCount(0);

  await page.goto(`/commandes/${orderFixtureId("badge-shipped", current)}`);
  await expectPageShell(page);
  await expectStatusBadge(page, "Expédiée");
  await expect(control(page, "Annuler la commande")).toHaveCount(0);

  expectNoPageProblems(problems);
});

test("seller shipping works with JavaScript disabled", async ({ browser }) => {
  const current = project();
  const orderId = orderFixtureId("nojs-ship", current);
  const context = await browser.newContext({
    baseURL: E2E_BASE_URL,
    javaScriptEnabled: false,
  });
  const page = await context.newPage();
  const problems = watchPage(page);
  try {
    await loginSeller(page);
    await page.goto(`/commandes/${orderId}`);
    await expectPageShell(page);
    await page.getByLabel("Transporteur", { exact: true }).fill("Amana");
    await page.getByLabel("Numéro de suivi", { exact: true }).fill("SANS-JS-777");
    await page.getByRole("button", { name: "Expédier", exact: true }).click();

    await expectPageShell(page);
    await expectFlash(page, /expédi/i);
    await expectStatusBadge(page, "Expédiée");
    expectNoPageProblems(problems);
  } finally {
    await context.close();
  }
});

test("order lists and detail have no horizontal overflow at 390 px", async ({ browser, page }) => {
  const current = project();
  const problems = watchPage(page);
  await loginBuyer(page);
  await page.setViewportSize({ width: 390, height: 844 });

  for (const path of ["/commandes", `/commandes/${orderFixtureId("badge-funded", current)}`]) {
    await page.goto(path);
    await expectPageShell(page);
    await expectNoHorizontalOverflow(page, path);
  }

  await page.goto(`/commandes/${orderFixtureId("cancel", current)}/annuler`);
  await expectPageShell(page);
  await expectNoHorizontalOverflow(page, `/commandes/${orderFixtureId("cancel", current)}/annuler`);
  await expect(control(page, "Confirmer l'annulation")).toBeVisible();

  const sellerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const sellerPage = await sellerContext.newPage();
  const sellerProblems = watchPage(sellerPage);
  try {
    await loginSeller(sellerPage);
    await sellerPage.setViewportSize({ width: 390, height: 844 });
    await sellerPage.goto("/vendre/commandes");
    await expectPageShell(sellerPage);
    await expectNoHorizontalOverflow(sellerPage, "/vendre/commandes");
    expectNoPageProblems(sellerProblems);
  } finally {
    await sellerContext.close();
  }

  expectNoPageProblems(problems);
});

test("a non-party gets the French 403 page on another user's order", async ({ browser }) => {
  const current = project();
  const context = await browser.newContext({ baseURL: E2E_BASE_URL });
  const page = await context.newPage();
  const problems = watchPage(page);
  try {
    await login(page, orderIntruderEmail(current), E2E_ORDERS_PASSWORD);
    const response = await page.goto(`/commandes/${orderFixtureId("badge-funded", current)}`);
    expect(response?.status()).toBe(403);
    await expectPageShell(page);
    await expect(page.getByText(/403|accès|autoris|interdit|refus/i).first()).toBeVisible();
    await expect(page.getByText("Historique", { exact: true })).toHaveCount(0);
    expectNoPageProblems(withoutExpectedHttpProblems(problems, [403]));
  } finally {
    await context.close();
  }
});

// --- M9-03 audit additions (read-only unless a dedicated fixture says so) ---

// Badge fixtures: ask + 30,00 AM shipping, so totals run 480,00 → 550,00 AM.
const BADGE_SCENARIOS = [
  { scenario: "badge-funded", total: "480,00", escrowHeld: true },
  { scenario: "badge-shipped", total: "490,00", escrowHeld: true },
  { scenario: "badge-delivered", total: "500,00", escrowHeld: true },
  { scenario: "badge-disputed", total: "510,00", escrowHeld: true },
  { scenario: "badge-completed", total: "520,00", escrowHeld: false },
  { scenario: "badge-refunded", total: "530,00", escrowHeld: false },
  { scenario: "badge-split", total: "540,00", escrowHeld: false },
  { scenario: "badge-cancelled", total: "550,00", escrowHeld: false },
] as const;

test("buyer and seller lists show every status row with counterparty, total and link", async ({
  browser,
  page,
}) => {
  const current = project();
  const problems = watchPage(page);
  await loginBuyer(page);
  await page.goto("/commandes");
  await expectPageShell(page);

  for (const { scenario, total } of BADGE_SCENARIOS) {
    const id = orderFixtureId(scenario, current);
    const row = orderEntry(page, orderListingTitle(scenario, current));
    await expect(row).toBeVisible();
    await expect(row).toContainText(STATUS_LABELS[scenario]);
    await expect(row).toContainText(`Vendeur : ${orderSellerName(current)}`);
    await expect(row).toContainText(amountPattern(total));
    await expect(row).toContainText(/\d{4}/);
    await expect(page.locator(`a[href="/commandes/${id}"]`).first()).toBeVisible();
  }
  expectNoPageProblems(problems);

  const sellerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const sellerPage = await sellerContext.newPage();
  const sellerProblems = watchPage(sellerPage);
  try {
    await loginSeller(sellerPage);
    await sellerPage.goto("/vendre/commandes");
    await expectPageShell(sellerPage);

    for (const { scenario, total } of BADGE_SCENARIOS) {
      const id = orderFixtureId(scenario, current);
      const row = orderEntry(sellerPage, orderListingTitle(scenario, current));
      await expect(row).toBeVisible();
      await expect(row).toContainText(STATUS_LABELS[scenario]);
      await expect(row).toContainText(`Acheteur : ${orderBuyerName(current)}`);
      await expect(row).toContainText(amountPattern(total));
      await expect(sellerPage.locator(`a[href="/commandes/${id}"]`).first()).toBeVisible();
    }
    expectNoPageProblems(sellerProblems);
  } finally {
    await sellerContext.close();
  }
});

test("detail shows the escrow amount per status and the free-shipping wording", async ({
  page,
}) => {
  const current = project();
  const problems = watchPage(page);
  await loginBuyer(page);

  for (const { scenario, total, escrowHeld } of BADGE_SCENARIOS) {
    await page.goto(`/commandes/${orderFixtureId(scenario, current)}`);
    await expectPageShell(page);
    await expect(priceRow(page, "Total")).toContainText(amountPattern(total));
    await expect(priceRow(page, "Séquestre")).toContainText(
      amountPattern(escrowHeld ? total : "0,00"),
    );
    await expect(priceRow(page, "Frais de service")).toContainText(amountPattern("1,00"));
  }

  await page.goto(`/commandes/${orderFixtureId("free-shipping", current)}`);
  await expectPageShell(page);
  await expectStatusBadge(page, "Séquestre");
  await expect(priceRow(page, "Prix de l'article")).toContainText(amountPattern("670,00"));
  await expect(priceRow(page, "Frais de livraison")).toContainText("Gratuite");
  await expect(priceRow(page, "Total")).toContainText(amountPattern("670,00"));
  await expect(priceRow(page, "Séquestre")).toContainText(amountPattern("670,00"));

  expectNoPageProblems(problems);
});

test("timeline shows the French event labels for every order status", async ({ page }) => {
  const current = project();
  const problems = watchPage(page);
  await loginBuyer(page);

  const placed = "Commande placée sous séquestre";
  const shipped = "Commande expédiée";
  const delivered = "Réception confirmée";
  const disputed = "Litige ouvert";
  const resolved = "Litige résolu";

  const expectations: [StatusScenario, string[]][] = [
    ["badge-funded", [placed]],
    ["badge-shipped", [placed, shipped]],
    ["badge-delivered", [placed, shipped, delivered]],
    ["badge-disputed", [placed, shipped, delivered, disputed]],
    ["badge-completed", [placed, shipped, delivered, "Séquestre versé au vendeur", "Avis reçu"]],
    ["badge-refunded", [placed, shipped, delivered, disputed, resolved]],
    ["badge-split", [placed, shipped, delivered, disputed, resolved]],
    ["badge-cancelled", [placed, "Commande annulée"]],
  ];

  for (const [scenario, labels] of expectations) {
    await page.goto(`/commandes/${orderFixtureId(scenario, current)}`);
    await expectPageShell(page);
    await expectTimeline(page, labels);
  }

  // Terminal timelines must not claim later lifecycle events.
  await page.goto(`/commandes/${orderFixtureId("badge-cancelled", current)}`);
  await expectPageShell(page);
  await expect(page.locator(".order-timeline")).not.toContainText(shipped);
  await expect(page.locator(".order-timeline")).not.toContainText("Avis reçu");

  await page.goto(`/commandes/${orderFixtureId("badge-refunded", current)}`);
  await expectPageShell(page);
  await expect(page.locator(".order-timeline")).not.toContainText("Séquestre versé au vendeur");
  await expect(page.locator(".order-timeline")).not.toContainText("Avis reçu");

  expectNoPageProblems(problems);
});

test("detail lifecycle rows follow the order status", async ({ page }) => {
  const current = project();
  const problems = watchPage(page);
  await loginBuyer(page);

  await page.goto(`/commandes/${orderFixtureId("badge-funded", current)}`);
  await expectPageShell(page);
  for (const label of ["Transporteur", "Numéro de suivi", "Expédiée le", "Livrée le"]) {
    await expect(page.getByText(label, { exact: true })).toHaveCount(0);
  }
  await expect(page.getByText("Annulée le", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Terminée le", { exact: true })).toHaveCount(0);

  // Seeded shipped orders carry no carrier/tracking yet, only the ship date.
  await page.goto(`/commandes/${orderFixtureId("badge-shipped", current)}`);
  await expectPageShell(page);
  await expect(priceRow(page, "Expédiée le")).toBeVisible();
  await expect(page.getByText("Transporteur", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Numéro de suivi", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Livrée le", { exact: true })).toHaveCount(0);

  await page.goto(`/commandes/${orderFixtureId("badge-delivered", current)}`);
  await expectPageShell(page);
  await expect(priceRow(page, "Expédiée le")).toBeVisible();
  await expect(priceRow(page, "Livrée le")).toBeVisible();
  await expect(priceRow(page, "Litige possible jusqu'au")).toBeVisible();
  await expect(page.getByText("Terminée le", { exact: true })).toHaveCount(0);

  await page.goto(`/commandes/${orderFixtureId("badge-completed", current)}`);
  await expectPageShell(page);
  await expect(priceRow(page, "Terminée le")).toBeVisible();
  await expect(priceRow(page, "Annulée le")).toHaveCount(0);

  await page.goto(`/commandes/${orderFixtureId("badge-cancelled", current)}`);
  await expectPageShell(page);
  await expect(priceRow(page, "Annulée le")).toBeVisible();
  await expect(page.getByText("Terminée le", { exact: true })).toHaveCount(0);

  expectNoPageProblems(problems);
});

test("wrong-party actions are hidden for every status, and the review entry follows eligibility", async ({
  browser,
  page,
}) => {
  const current = project();
  const problems = watchPage(page);
  await loginBuyer(page);

  const buyerActions: [StatusScenario, string[]][] = [
    ["badge-funded", ["Annuler la commande"]],
    ["badge-shipped", ["Confirmer la réception"]],
    ["badge-delivered", ["Ouvrir un litige"]],
    ["badge-disputed", []],
    ["badge-completed", []],
    ["badge-refunded", []],
    ["badge-split", ["Laisser un avis"]],
    ["badge-cancelled", []],
  ];

  for (const [scenario, visible] of buyerActions) {
    await page.goto(`/commandes/${orderFixtureId(scenario, current)}`);
    await expectPageShell(page);
    await expectOnlyOrderActions(page, visible);
  }

  // The eligible review entry links to the review page.
  await page.goto(`/commandes/${orderFixtureId("badge-split", current)}`);
  await expect(page.getByRole("link", { name: "Laisser un avis", exact: true })).toHaveAttribute(
    "href",
    `/commandes/${orderFixtureId("badge-split", current)}/avis`,
  );

  // A completed order that already carries the buyer's review shows the
  // review panel instead of a second entry.
  await page.goto(`/commandes/${orderFixtureId("badge-completed", current)}`);
  await expectPageShell(page);
  await expect(control(page, "Laisser un avis")).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Avis de l'acheteur", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("4,0 / 5", { exact: true }).first()).toBeVisible();
  await expect(
    page.getByText("Très bon échange, article conforme.", { exact: true }),
  ).toBeVisible();

  expectNoPageProblems(problems);

  const sellerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const sellerPage = await sellerContext.newPage();
  const sellerProblems = watchPage(sellerPage);
  try {
    await loginSeller(sellerPage);

    const sellerActions: [StatusScenario, string[]][] = [
      ["badge-funded", ["Expédier"]],
      ["badge-shipped", []],
      ["badge-delivered", []],
      ["badge-disputed", []],
      ["badge-completed", []],
      ["badge-refunded", []],
      ["badge-split", []],
      ["badge-cancelled", []],
    ];

    for (const [scenario, visible] of sellerActions) {
      await sellerPage.goto(`/commandes/${orderFixtureId(scenario, current)}`);
      await expectPageShell(sellerPage);
      await expectOnlyOrderActions(sellerPage, visible);
    }

    // The seller of a completed order sees the buyer's review panel, never
    // a review entry of their own.
    await sellerPage.goto(`/commandes/${orderFixtureId("badge-completed", current)}`);
    await expect(
      sellerPage.getByRole("heading", { name: "Avis de l'acheteur", exact: true }),
    ).toBeVisible();
    await expect(sellerPage.getByText("4,0 / 5", { exact: true }).first()).toBeVisible();
    expectNoPageProblems(sellerProblems);
  } finally {
    await sellerContext.close();
  }

  // The review fixture's buyer is the shared buyer; its seller is the
  // dedicated review seller, who must not see the entry either.
  const reviewContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const reviewPage = await reviewContext.newPage();
  const reviewProblems = watchPage(reviewPage);
  try {
    await login(reviewPage, orderReviewSellerEmail(current), E2E_ORDERS_PASSWORD);
    await reviewPage.goto(`/commandes/${orderFixtureId("review", current)}`);
    await expectPageShell(reviewPage);
    await expectOnlyOrderActions(reviewPage, []);
    expectNoPageProblems(reviewProblems);
  } finally {
    await reviewContext.close();
  }
});

test("cancel confirmation page explains the refund and refuses non-cancelable and seller views", async ({
  browser,
  page,
}) => {
  const current = project();
  const fundedId = orderFixtureId("badge-funded", current);
  const shippedId = orderFixtureId("badge-shipped", current);
  const problems = watchPage(page);
  await loginBuyer(page);

  await page.goto(`/commandes/${fundedId}/annuler`);
  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { level: 1, name: "Annuler la commande", exact: true }),
  ).toBeVisible();
  await expect(priceRow(page, "Total")).toContainText(amountPattern("480,00"));
  await expect(priceRow(page, "Séquestre")).toContainText(amountPattern("480,00"));
  await expect(page.getByText(/rembourse le montant sous séquestre/i).first()).toBeVisible();
  await expect(page.getByText(/frais de service restent acquis/i).first()).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Retour à la commande", exact: true }),
  ).toHaveAttribute("href", `/commandes/${fundedId}`);
  const confirmButton = page.getByRole("button", {
    name: "Confirmer l'annulation",
    exact: true,
  });
  await expect(confirmButton).toBeVisible();
  await expect(confirmButton).toBeEnabled();

  await page.goto(`/commandes/${shippedId}/annuler`);
  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { level: 1, name: "Annuler la commande", exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/ne peut plus être annulée/i).first()).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Confirmer l'annulation", exact: true }),
  ).toBeDisabled();
  expectNoPageProblems(problems);

  const sellerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const sellerPage = await sellerContext.newPage();
  const sellerProblems = watchPage(sellerPage);
  try {
    await loginSeller(sellerPage);
    const response = await sellerPage.goto(`/commandes/${fundedId}/annuler`);
    expect(response?.status()).toBe(403);
    await expectPageShell(sellerPage);
    await expect(sellerPage.getByText(/seul l'acheteur peut annuler/i).first()).toBeVisible();
    await expect(
      sellerPage.getByRole("button", { name: "Confirmer l'annulation", exact: true }),
    ).toHaveCount(0);
    expectNoPageProblems(withoutExpectedHttpProblems(sellerProblems, [403]));
  } finally {
    await sellerContext.close();
  }
});

test("seller ship form validation rejects empty, blank and overlong carrier and tracking", async ({
  page,
}) => {
  const current = project();
  const orderId = orderFixtureId("ship-validation", current);
  const problems = watchPage(page);
  await loginSeller(page);

  const attempts = [
    { carrier: "", tracking: "SUIVI-1", error: /transporteur/i },
    { carrier: "Amana", tracking: "", error: /numéro de suivi/i },
    { carrier: "   ", tracking: "SUIVI-1", error: /transporteur/i },
    { carrier: "A".repeat(81), tracking: "SUIVI-1", error: /transporteur/i },
    { carrier: "Amana", tracking: "T".repeat(121), error: /numéro de suivi/i },
  ] as const;

  for (const attempt of attempts) {
    await page.goto(`/commandes/${orderId}`);
    await expectPageShell(page);
    await expectStatusBadge(page, "Séquestre");

    const form = formWithButton(page, "Expédier");
    await expectHiddenFormFields(form);
    // Bypass the native required/maxlength guards so the server-side
    // French validation is the behaviour under test (disputes precedent).
    await form.evaluate((element) => {
      element.setAttribute("novalidate", "");
      for (const input of element.querySelectorAll("input[maxlength]")) {
        input.removeAttribute("maxlength");
      }
    });
    await page.getByLabel("Transporteur", { exact: true }).fill(attempt.carrier);
    await page.getByLabel("Numéro de suivi", { exact: true }).fill(attempt.tracking);
    await form.getByRole("button", { name: "Expédier", exact: true }).click();

    await expectPageShell(page);
    await expect(page.getByRole("alert").filter({ hasText: attempt.error }).first()).toBeVisible();
    await expectStatusBadge(page, "Séquestre");
    await expect(page.getByLabel("Transporteur", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Numéro de suivi", { exact: true })).toBeVisible();
  }

  expectNoPageProblems(withoutExpectedHttpProblems(problems, [422]));
});

test("anonymous cancel page redirects, unknown orders 404 and non-parties leak nothing", async ({
  browser,
  page,
}) => {
  const current = project();
  const fundedId = orderFixtureId("badge-funded", current);
  const shippedId = orderFixtureId("badge-shipped", current);
  const problems = watchPage(page);

  await page.goto(`/commandes/${fundedId}/annuler`);
  await expectLoginRedirect(page, `/commandes/${fundedId}/annuler`);
  await expectPageShell(page);

  await loginBuyer(page);
  const notFound = await page.goto(`/commandes/e2e-order-introuvable-${current}`);
  expect(notFound?.status()).toBe(404);
  await expectPageShell(page);
  await expect(page.getByText(/commande introuvable/i).first()).toBeVisible();
  await expect(page.getByText(/commande n'existe pas/i).first()).toBeVisible();
  await expect(page.getByText("Historique", { exact: true })).toHaveCount(0);
  expectNoPageProblems(withoutExpectedHttpProblems(problems, [404]));

  const intruderContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const intruderPage = await intruderContext.newPage();
  const intruderProblems = watchPage(intruderPage);
  try {
    await login(intruderPage, orderIntruderEmail(current), E2E_ORDERS_PASSWORD);

    const detail = await intruderPage.goto(`/commandes/${shippedId}`);
    expect(detail?.status()).toBe(403);
    await expectPageShell(intruderPage);
    await expect(
      intruderPage.getByText(orderListingTitle("badge-shipped", current), { exact: true }),
    ).toHaveCount(0);
    await expect(intruderPage.getByText(orderBuyerEmail(current), { exact: true })).toHaveCount(0);
    await expect(intruderPage.getByText(orderSellerEmail(current), { exact: true })).toHaveCount(0);

    const cancel = await intruderPage.goto(`/commandes/${fundedId}/annuler`);
    expect(cancel?.status()).toBe(403);
    await expectPageShell(intruderPage);
    await expect(
      intruderPage.getByRole("button", { name: "Confirmer l'annulation", exact: true }),
    ).toHaveCount(0);
    expectNoPageProblems(withoutExpectedHttpProblems(intruderProblems, [403]));
  } finally {
    await intruderContext.close();
  }
});

test("seller shipping presents carrier, tracking and timeline on both parties' details", async ({
  browser,
  page,
}) => {
  const current = project();
  const orderId = orderFixtureId("ship-details", current);
  const problems = watchPage(page);
  await loginSeller(page);
  await page.goto(`/commandes/${orderId}`);
  await expectPageShell(page);
  await expectStatusBadge(page, "Séquestre");

  const form = formWithButton(page, "Expédier");
  await page.getByLabel("Transporteur", { exact: true }).fill("Amana");
  await page.getByLabel("Numéro de suivi", { exact: true }).fill("SUIVI-DETAIL-68");
  await form.getByRole("button", { name: "Expédier", exact: true }).click();

  await expectPageShell(page);
  await expectFlash(page, /expédi/i);
  await expectStatusBadge(page, "Expédiée");
  await expect(priceRow(page, "Transporteur")).toContainText("Amana");
  await expect(priceRow(page, "Numéro de suivi")).toContainText("SUIVI-DETAIL-68");
  await expect(priceRow(page, "Expédiée le")).toBeVisible();
  await expect(priceRow(page, "Séquestre")).toContainText(amountPattern("710,00"));
  await expectTimeline(page, ["Commande placée sous séquestre", "Commande expédiée"]);
  expectNoPageProblems(problems);

  const buyerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const buyerPage = await buyerContext.newPage();
  const buyerProblems = watchPage(buyerPage);
  try {
    await loginBuyer(buyerPage);
    await buyerPage.goto(`/commandes/${orderId}`);
    await expectPageShell(buyerPage);
    await expectStatusBadge(buyerPage, "Expédiée");
    await expect(priceRow(buyerPage, "Transporteur")).toContainText("Amana");
    await expect(priceRow(buyerPage, "Numéro de suivi")).toContainText("SUIVI-DETAIL-68");
    await expectTimeline(buyerPage, ["Commande placée sous séquestre", "Commande expédiée"]);
    await expect(control(buyerPage, "Expédier")).toHaveCount(0);
    expectNoPageProblems(buyerProblems);
  } finally {
    await buyerContext.close();
  }
});

test("buyer confirms delivery with JavaScript disabled", async ({ browser }) => {
  const current = project();
  const orderId = orderFixtureId("nojs-confirm", current);
  const context = await browser.newContext({
    baseURL: E2E_BASE_URL,
    javaScriptEnabled: false,
  });
  const page = await context.newPage();
  const problems = watchPage(page);
  try {
    await loginBuyer(page);
    await page.goto(`/commandes/${orderId}`);
    await expectPageShell(page);
    await expectStatusBadge(page, "Expédiée");

    const form = formWithButton(page, "Confirmer la réception");
    await expectHiddenFormFields(form);
    await form.getByRole("button", { name: "Confirmer la réception", exact: true }).click();

    await expectPageShell(page);
    await expect(page).toHaveURL(new RegExp(`/commandes/${orderId}(?:[?#]|$)`));
    await expectFlash(page, /réception|confirm/i);
    await expectStatusBadge(page, "Livrée");
    await expectOnlyOrderActions(page, ["Ouvrir un litige"]);
    await expect(page.getByRole("link", { name: "Ouvrir un litige", exact: true })).toHaveAttribute(
      "href",
      `/commandes/${orderId}/litige`,
    );
    await expect(priceRow(page, "Livrée le")).toBeVisible();
    await expect(priceRow(page, "Litige possible jusqu'au")).toBeVisible();
    await expect(priceRow(page, "Séquestre")).toContainText(amountPattern("720,00"));
    await expectTimeline(page, [
      "Commande placée sous séquestre",
      "Commande expédiée",
      "Réception confirmée",
    ]);
    expectNoPageProblems(problems);
  } finally {
    await context.close();
  }
});

test("buyer cancels a funded order with JavaScript disabled through the confirmation page", async ({
  browser,
}) => {
  const current = project();
  const orderId = orderFixtureId("nojs-cancel", current);
  const context = await browser.newContext({
    baseURL: E2E_BASE_URL,
    javaScriptEnabled: false,
  });
  const page = await context.newPage();
  const problems = watchPage(page);
  try {
    await loginBuyer(page);
    await page.goto(`/commandes/${orderId}`);
    await expectPageShell(page);
    await expectStatusBadge(page, "Séquestre");

    await page.getByRole("link", { name: "Annuler la commande", exact: true }).click();
    await expectPageShell(page);
    await expect(page).toHaveURL(new RegExp(`/commandes/${orderId}/annuler(?:[?#]|$)`));
    await expect(
      page.getByRole("heading", { level: 1, name: "Annuler la commande", exact: true }),
    ).toBeVisible();

    const form = formWithButton(page, "Confirmer l'annulation");
    await expectHiddenFormFields(form);
    await form.getByRole("button", { name: "Confirmer l'annulation", exact: true }).click();

    await expectPageShell(page);
    await expect(page).toHaveURL(new RegExp(`/commandes/${orderId}(?:[?#]|$)`));
    await expectFlash(page, /annul/i);
    await expectStatusBadge(page, "Annulée");
    await expectOnlyOrderActions(page, []);
    await expect(priceRow(page, "Annulée le")).toBeVisible();
    await expect(priceRow(page, "Séquestre")).toContainText(amountPattern("0,00"));
    await expectTimeline(page, ["Commande placée sous séquestre", "Commande annulée"]);
    expectNoPageProblems(problems);
  } finally {
    await context.close();
  }
});

test("seller ship form and panel-heavy terminal details have no horizontal overflow at 390 px", async ({
  browser,
  page,
}) => {
  const current = project();
  const problems = watchPage(page);
  await loginBuyer(page);
  await page.setViewportSize({ width: 390, height: 844 });

  for (const scenario of ["badge-split", "badge-disputed", "badge-completed"] as const) {
    const path = `/commandes/${orderFixtureId(scenario, current)}`;
    await page.goto(path);
    await expectPageShell(page);
    await expectNoHorizontalOverflow(page, path);
  }
  expectNoPageProblems(problems);

  const sellerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const sellerPage = await sellerContext.newPage();
  const sellerProblems = watchPage(sellerPage);
  try {
    await loginSeller(sellerPage);
    await sellerPage.setViewportSize({ width: 390, height: 844 });
    const path = `/commandes/${orderFixtureId("badge-funded", current)}`;
    await sellerPage.goto(path);
    await expectPageShell(sellerPage);
    await expect(sellerPage.getByLabel("Transporteur", { exact: true })).toBeVisible();
    await expectNoHorizontalOverflow(sellerPage, path);
    expectNoPageProblems(sellerProblems);
  } finally {
    await sellerContext.close();
  }
});
