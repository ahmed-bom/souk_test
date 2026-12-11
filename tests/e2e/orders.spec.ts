import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  E2E_BASE_URL,
  E2E_ORDERS_PASSWORD,
  orderBuyerEmail,
  orderEmptyBuyerEmail,
  orderEmptySellerEmail,
  orderFixtureId,
  orderIntruderEmail,
  orderListingTitle,
  orderSellerEmail,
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
