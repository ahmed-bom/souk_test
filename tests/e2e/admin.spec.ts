import { randomUUID } from "node:crypto";
import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  disputeFixtureId,
  E2E_ADMIN_EMAIL,
  E2E_ADMIN_PASSWORD,
  E2E_BASE_URL,
  E2E_LISTING_HOME_TITLE,
  E2E_LISTING_PASSWORD,
  E2E_PUBLIC_SELLER_EMAIL,
  E2E_WALLET_EMPTY_EMAIL,
  E2E_WALLET_PASSWORD,
  LISTING_IMAGE_PATH,
  listingFixtureTitle,
  listingSellerEmail,
  listingSellerName,
  orderFixtureId,
  orderListingTitle,
} from "./env.js";
import {
  escapeRegExp,
  expectNoPageProblems,
  expectPageShell,
  login,
  type PageProblems,
  type Registration,
  register,
  registerAndVerify,
  submitKyc,
  uniqueEmail,
  watchPage,
} from "./support.js";

// M7-08 admin pages contract (manager-pinned; PLAN.md §11.3 page map;
// docs/API.md §11 service DTOs):
// - Every admin route: anon -> /connexion, authenticated non-admin -> 403
//   French error page, admin -> 200.
// - /admin dashboard: the nine French stat labels with numeric values and
//   quick links to every admin section.
// - /admin/utilisateurs (+ /:id): q/statut/kyc GET filters, table, pagination,
//   French empty state; detail sections (identity, wallet, KYC history,
//   annonces, offres, commandes, audit récent); suspend (Motif requis, field
//   name "reason", button "Suspendre") revokes the target session and writes
//   an audit entry with the reason; réactiver (button "Réactiver") restores.
// - /admin/categories: seeded eight; create ("Créer la catégorie") / rename
//   ("Renommer") / delete ("Supprimer") on a throwaway category only.
// - /admin/annonces: Titre/Vendeur/Prix/Statut over all statuses; remove
//   (Motif + "Retirer", field "reason") on a throwaway ACTIVE listing; the row
//   then shows "Retirée".
// - /admin/commandes (+ /:id): seeded orders; cancel (Motif + "Annuler") on a
//   FUNDED throwaway order created in-spec -> "Annulée"; detail renders total,
//   status, and timeline.
// - /admin/litiges: rows link to the existing /litiges/:id admin pages.
// - /admin/registre: Propriétaire/Type/Devise/Solde accounts incl. the platform
//   revenue row; transaction type filter (option values are ledger types);
//   detail shows entries and "Transaction équilibrée".
// - /admin/emails: Destinataire/Sujet/Date/Lien; a registration token row links
//   "Ouvrir le lien" to the token URL; pagination controls.
// - /admin/audit: Acteur/Action/entité GET filters; a USER_SUSPENDED row shows
//   the suspension reason after an in-spec suspension.
// Shared-server safety: mutations target only entities created in-spec with
// unique titles/e-mails; never seeded rows other specs depend on, and the demo
// reset is never called from Playwright.

const ADMIN_ROUTES = [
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
] as const;

const DASHBOARD_LABELS = [
  "Utilisateurs",
  "Vendeurs",
  "Annonces actives",
  "Offres",
  "Commandes",
  "Volume des ventes (GMV)",
  "Frais perçus",
  "Litiges ouverts",
  "KYC en attente",
] as const;

const SEEDED_CATEGORY_NAMES = [
  "Électronique",
  "Mode",
  "Maison",
  "Sport",
  "Beauté",
  "Collection",
  "Auto",
  "Autres",
] as const;

function project(): string {
  return test.info().project.name;
}

function formWithButton(root: Page | Locator, buttonName: string | RegExp): Locator {
  const button =
    typeof buttonName === "string"
      ? root.getByRole("button", { name: buttonName, exact: true })
      : root.getByRole("button", { name: buttonName });
  // Do NOT use root.locator("form").filter({ has: button }): a `has:` locator
  // built from a row-scoped chain is re-resolved inside each candidate form,
  // so it only matches when the form itself contains a row element (the
  // nested-table hack this replaces). The ancestor formulation is
  // markup-shape-agnostic: it works for a plain form-in-cell and for a form
  // wrapping a nested table alike (verified on synthetic DOMs of both shapes).
  return button.locator("xpath=ancestor::form[1]");
}

async function expectHiddenFormFields(
  form: Locator,
  options: { idempotency: boolean },
): Promise<void> {
  const csrf = form.locator('input[type="hidden"][name="csrf_token"]');
  await expect(csrf).toHaveCount(1);
  await expect(csrf).toHaveValue(/.+/);

  if (options.idempotency) {
    const idempotency = form.locator('input[type="hidden"][name="idempotency_key"]');
    await expect(idempotency).toHaveCount(1);
    await expect(idempotency).toHaveValue(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  }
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

async function expectFrenchFormError(page: Page): Promise<void> {
  const pattern = /motif|raison|requis|invalide|erreur/i;
  const alert = page.getByRole("alert").filter({ hasText: pattern }).first();
  if ((await alert.count()) > 0) {
    await expect(alert).toBeVisible();
    return;
  }
  await expect(page.locator("main").getByText(pattern).first()).toBeVisible();
}

async function loginAdmin(page: Page): Promise<void> {
  await login(page, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD);
}

async function gotoAdmin(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await expectPageShell(page);
}

async function expectNoHorizontalOverflow(page: Page, path: string): Promise<void> {
  const overflow = (await page.evaluate(
    "document.documentElement.scrollWidth - document.documentElement.clientWidth",
  )) as number;
  expect(overflow, `horizontal overflow on ${path}`).toBeLessThanOrEqual(1);
}

/** Navigate list pages until a row containing `text` is visible; stay on that page. */
async function gotoRowAcrossPages(
  page: Page,
  basePath: string,
  text: string,
  maxPages = 8,
): Promise<Locator> {
  const separator = basePath.includes("?") ? "&" : "?";
  for (let pageNumber = 1; pageNumber <= maxPages; pageNumber += 1) {
    await page.goto(`${basePath}${separator}page=${pageNumber}`);
    await expectPageShell(page);
    const row = page.getByRole("row").filter({ hasText: text }).first();
    if ((await row.count()) > 0 && (await row.isVisible().catch(() => false))) {
      return row;
    }
    const next = page.getByRole("link", { name: /suivant/i }).first();
    if ((await next.count()) === 0) {
      break;
    }
  }
  throw new Error(
    `No row containing ${JSON.stringify(text)} on ${basePath} within ${maxPages} pages`,
  );
}

async function approveKyc(
  adminPage: Page,
  registration: Registration,
  idNumber: string,
): Promise<void> {
  await adminPage.goto("/admin/kyc?statut=pending");
  await expectPageShell(adminPage);
  const row = adminPage
    .getByRole("row", {
      name: new RegExp(`${escapeRegExp(registration.email)}|${escapeRegExp(idNumber)}`),
    })
    .first();
  await expect(row).toBeVisible();
  await row.getByRole("link").first().click();
  await expect(adminPage).toHaveURL(/\/admin\/kyc\/[^/]+(?:[?#]|$)/);
  await expectPageShell(adminPage);
  await adminPage.getByRole("button", { name: "Approuver", exact: true }).click();
  await expect(adminPage).toHaveURL(/\/admin\/kyc(?:[?#]|$)/);
}

async function fillCreateListingForm(page: Page, title: string): Promise<void> {
  await page.getByLabel("Titre", { exact: true }).fill(title);
  await page
    .getByLabel("Description", { exact: true })
    .fill("Description de test avec assez de caractères pour être valide.");
  await page.getByLabel("Catégorie", { exact: true }).selectOption({ label: "Maison" });
  await page.getByLabel("État", { exact: true }).selectOption({ label: "Bon état" });
  await page.getByLabel("Ville", { exact: true }).selectOption({ label: "Rabat" });
  await page.getByLabel("Prix demandé (AM)", { exact: true }).fill("400");
  await page.getByLabel("Offre minimum (AM)", { exact: true }).fill("200");
  await page.getByLabel("Frais de livraison (AM)", { exact: true }).fill("25");
  await page.getByLabel("Durée", { exact: true }).selectOption({ label: "14 jours" });
  await page.getByLabel("Activer la baisse de prix automatique", { exact: true }).check();
  await page.getByLabel("Images", { exact: true }).setInputFiles(LISTING_IMAGE_PATH);
}

/**
 * Publish a throwaway ACTIVE listing as the seeded per-project seller (funded,
 * KYC-approved) so admin mutations never touch listings other specs assert on.
 * Returns the public listing id extracted from the seller table.
 */
async function createThrowawayListing(
  browser: import("@playwright/test").Browser,
  title: string,
): Promise<string> {
  const sellerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const sellerPage = await sellerContext.newPage();
  const sellerProblems = watchPage(sellerPage);
  try {
    await login(sellerPage, listingSellerEmail(project()), E2E_LISTING_PASSWORD);
    await sellerPage.goto("/vendre/annonces/nouvelle");
    await expectPageShell(sellerPage);
    await fillCreateListingForm(sellerPage, title);
    await sellerPage.getByRole("button", { name: "Publier l'annonce", exact: true }).click();
    await expectPageShell(sellerPage);

    await sellerPage.goto("/vendre/annonces");
    await expectPageShell(sellerPage);
    const row = sellerPage.getByRole("row").filter({ hasText: title }).first();
    await expect(row).toBeVisible();
    const href = await row.locator('a[href^="/annonces/"]').first().getAttribute("href");
    expect(href).toMatch(/^\/annonces\/[^/]+$/);
    expectNoPageProblems(sellerProblems);
    return (href ?? "").replace("/annonces/", "");
  } finally {
    await sellerContext.close();
  }
}

/**
 * Create a fresh FUNDED throwaway order titled `title`: publishes a listing
 * as the seeded per-project seller, registers and KYC-approves a buyer,
 * funds the buyer with 500 MAD -> AM, then Buy Nows the listing through the
 * real UI. Returns the listing and order ids. The admin page (already the
 * test's `page`) is used for the KYC approval, mirroring the :611 flow.
 */
async function createFundedThrowawayOrderForAdmin(
  browser: import("@playwright/test").Browser,
  adminPage: Page,
  title: string,
): Promise<{ listingId: string; orderId: string }> {
  const listingId = await createThrowawayListing(browser, title);

  const buyerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const buyerPage = await buyerContext.newPage();
  const buyerProblems = watchPage(buyerPage);
  const registration: Registration = {
    name: "Acheteur Administration Confirmation",
    email: uniqueEmail("admin-confirmation"),
  };
  const idNumber = `CIN-${randomUUID()}`;

  try {
    await registerAndVerify(buyerPage, registration);
    await submitKyc(buyerPage, { fullName: registration.name, idNumber });

    await loginAdmin(adminPage);
    await approveKyc(adminPage, registration, idNumber);

    await buyerPage.goto("/portefeuille");
    await expectPageShell(buyerPage);
    const buyForm = formWithButton(buyerPage, "Acheter des AM");
    await buyForm.getByLabel("Montant (MAD)").fill("500");
    await buyForm.getByRole("button", { name: "Acheter des AM", exact: true }).click();
    await expect(buyerPage.getByText(/499,00\s*AM/i).first()).toBeVisible();

    await buyerPage.goto(`/annonces/${listingId}`);
    await expectPageShell(buyerPage);
    await buyerPage.getByRole("link", { name: "Acheter maintenant", exact: true }).click();
    await expect(buyerPage).toHaveURL(new RegExp(`/annonces/${listingId}/acheter(?:[?#]|$)`));
    await expectPageShell(buyerPage);
    const confirmForm = formWithButton(buyerPage, "Confirmer l'achat");
    await confirmForm.getByRole("button", { name: "Confirmer l'achat", exact: true }).click();
    await expectPageShell(buyerPage);
    await expect(buyerPage.getByText(/achat immédiat confirmé/i).first()).toBeVisible();

    await buyerPage.goto("/commandes");
    await expectPageShell(buyerPage);
    const buyerOrderLink = buyerPage
      .locator("main")
      .getByRole("link", { name: title, exact: true })
      .first();
    await expect(buyerOrderLink).toBeVisible();
    const orderHref = await buyerOrderLink.getAttribute("href");
    expect(orderHref).toMatch(/^\/commandes\/[^/]+$/);
    expectNoPageProblems(buyerProblems);
    return { listingId, orderId: (orderHref ?? "").replace("/commandes/", "") };
  } finally {
    await buyerContext.close();
  }
}

test("anonymous visitors are redirected to login from every admin route", async ({ page }) => {
  const problems = watchPage(page);

  for (const route of ADMIN_ROUTES) {
    await page.goto(route);
    await expect(page).toHaveURL(/\/connexion(?:[?#]|$)/);
    await expectPageShell(page);
  }

  expectNoPageProblems(problems);
});

test("authenticated non-admins get the French 403 page on every admin route", async ({ page }) => {
  const problems = watchPage(page);
  await login(page, E2E_WALLET_EMPTY_EMAIL, E2E_WALLET_PASSWORD);

  for (const route of ADMIN_ROUTES) {
    const response = await page.goto(route);
    expect(response?.status(), route).toBe(403);
    await expectPageShell(page);
    await expect(
      page
        .locator("main")
        .getByText(/403|accès refusé|droits nécessaires/i)
        .first(),
    ).toBeVisible();
  }

  expectNoPageProblems(withoutExpectedHttpProblems(problems, [403]));
});

test("admin dashboard shows the nine French stats with values and quick links", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await gotoAdmin(page, "/admin");

  const main = page.locator("main");
  for (const label of DASHBOARD_LABELS) {
    await expect(main.getByText(label, { exact: true }).first()).toBeVisible();
  }

  // Statuses are computed over the shared seed, so exact counts would race
  // parallel specs; each label must still sit next to its numeric value.
  const mainText = (await main.textContent()) ?? "";
  for (const label of DASHBOARD_LABELS) {
    const index = mainText.indexOf(label);
    expect(index, label).toBeGreaterThanOrEqual(0);
    const window = mainText.slice(Math.max(0, index - 40), index + label.length + 40);
    expect(window, `${label} value window: ${JSON.stringify(window)}`).toMatch(/\d/);
  }

  for (const section of [
    "/admin/utilisateurs",
    "/admin/categories",
    "/admin/annonces",
    "/admin/commandes",
    "/admin/litiges",
    "/admin/registre",
    "/admin/emails",
    "/admin/audit",
    "/admin/demo",
    "/admin/kyc",
  ]) {
    await expect(main.locator(`a[href="${section}"]`).first()).toBeVisible();
  }

  expectNoPageProblems(problems);
});

test("users list filters by search, paginates, and shows the French empty state", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await gotoAdmin(page, "/admin/utilisateurs");

  for (const header of [/^nom$/i, /^e-mail$/i, /^rôle$/i, /^statut$/i, /^kyc$/i, /^inscrit le$/i]) {
    await expect(page.getByRole("columnheader", { name: header }).first()).toBeVisible();
  }

  const search = page.getByLabel("Rechercher", { exact: true });
  await expect(search).toBeVisible();
  const statusSelect = page.getByLabel("Statut", { exact: true });
  await expect(statusSelect.locator("option").filter({ hasText: /^tous$/i })).toHaveCount(1);
  await expect(statusSelect.locator("option").filter({ hasText: /^actif$/i })).toHaveCount(1);
  await expect(statusSelect.locator("option").filter({ hasText: /^suspendu$/i })).toHaveCount(1);
  const kycSelect = page.getByLabel("KYC", { exact: true });
  await expect(kycSelect.locator("option").filter({ hasText: /^tous$/i })).toHaveCount(1);

  await search.fill(E2E_ADMIN_EMAIL);
  const searchButton = page
    .locator("form")
    .filter({ has: search })
    .getByRole("button", { name: /rechercher/i })
    .first();
  if ((await searchButton.count()) > 0) {
    await searchButton.click();
  } else {
    await search.press("Enter");
  }
  await expect(page).toHaveURL(/q=admin-e2e/);
  await expectPageShell(page);
  const adminRow = page.getByRole("row").filter({ hasText: E2E_ADMIN_EMAIL }).first();
  await expect(adminRow).toBeVisible();
  await expect(adminRow).toContainText("Admin E2E");
  await expect(adminRow.locator('a[href^="/admin/utilisateurs/"]')).toHaveCount(1);
  await expect(page.locator("main").getByText(listingSellerEmail(project()))).toHaveCount(0);

  await gotoAdmin(page, "/admin/utilisateurs");
  const next = page.getByRole("link", { name: /suivant/i }).first();
  await expect(next).toBeVisible();
  await next.click();
  await expect(page).toHaveURL(/page=2(?:[?#]|$)|[?&]page=2(?:[?#]|$)/);
  await expectPageShell(page);

  await gotoAdmin(page, "/admin/utilisateurs?q=zzz-no-match");
  await expect(
    page
      .locator("main")
      .getByText(/aucun.*utilisateur|utilisateur.*trouv/i)
      .first(),
  ).toBeVisible();

  expectNoPageProblems(problems);
});

test("admin suspends and reactivates a fresh user; suspension revokes the session", async ({
  browser,
  page,
}) => {
  const userContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const userPage = await userContext.newPage();
  const userProblems = watchPage(userPage);
  const adminProblems = watchPage(page);

  const registration: Registration = {
    name: "Utilisateur Suspendu",
    email: uniqueEmail("suspendu"),
  };
  const reason = `Suspension de test ${randomUUID().slice(0, 8)}`;

  try {
    await registerAndVerify(userPage, registration);

    await loginAdmin(page);
    await gotoAdmin(page, `/admin/utilisateurs?q=${encodeURIComponent(registration.email)}`);
    const row = page.getByRole("row").filter({ hasText: registration.email }).first();
    await expect(row).toBeVisible();
    await row.locator('a[href^="/admin/utilisateurs/"]').first().click();
    await expect(page).toHaveURL(/\/admin\/utilisateurs\/[^/]+(?:[?#]|$)/);
    await expectPageShell(page);

    const main = page.locator("main");
    await expect(main.getByText(registration.name).first()).toBeVisible();
    await expect(main.getByText(registration.email).first()).toBeVisible();
    await expect(main.getByText("Actif", { exact: true }).first()).toBeVisible();
    await expect(main.getByText(/non soumise/i).first()).toBeVisible();
    for (const label of ["MAD disponible", "AM disponible", "AM retenu", "AM en séquestre"]) {
      await expect(main.getByText(new RegExp(label, "i")).first()).toBeVisible();
    }
    await expect(main.getByText(/1[.\s\u00a0\u202f]?000,00\s*MAD/i).first()).toBeVisible();
    await expect(page.getByRole("heading", { name: /portefeuille/i }).first()).toBeVisible();
    await expect(
      page.getByRole("heading", { name: /historique|vérifications/i }).first(),
    ).toBeVisible();
    await expect(page.getByRole("heading", { name: /annonces/i }).first()).toBeVisible();
    await expect(page.getByRole("heading", { name: /offres/i }).first()).toBeVisible();
    await expect(page.getByRole("heading", { name: /commandes/i }).first()).toBeVisible();
    await expect(page.getByRole("heading", { name: /audit/i }).first()).toBeVisible();

    const suspendForm = formWithButton(page, "Suspendre");
    await expect(suspendForm.locator('input[name="reason"]')).toHaveCount(1);
    await expect(suspendForm.getByLabel(/motif/i)).toBeVisible();
    await expectHiddenFormFields(suspendForm, { idempotency: true });

    // Blank motif: bypass native validation so the server-side French error is exercised.
    await suspendForm.evaluate((element) => {
      element.setAttribute("novalidate", "");
    });
    await suspendForm.getByRole("button", { name: "Suspendre", exact: true }).click();
    await expectPageShell(page);
    await expect(page).toHaveURL(/\/admin\/utilisateurs\/[^/]+(?:[?#]|$)/);
    await expectFrenchFormError(page);
    await expect(main.getByText("Actif", { exact: true }).first()).toBeVisible();
    await expect(main.getByText("Suspendu", { exact: true })).toHaveCount(0);

    await suspendForm.getByLabel(/motif/i).fill(reason);
    await suspendForm.getByRole("button", { name: "Suspendre", exact: true }).click();
    await expectPageShell(page);
    await expect(page).toHaveURL(/\/admin\/utilisateurs\/[^/]+(?:[?#]|$)/);
    await expect(main.getByText("Suspendu", { exact: true }).first()).toBeVisible();
    await expect(main.getByText(reason).first()).toBeVisible();

    await userPage.goto("/kyc");
    await expect(userPage).toHaveURL(/\/connexion(?:[?#]|$)/);
    await expectPageShell(userPage);

    const reactivateForm = formWithButton(page, "Réactiver");
    await expectHiddenFormFields(reactivateForm, { idempotency: true });
    await reactivateForm.getByRole("button", { name: "Réactiver", exact: true }).click();
    await expectPageShell(page);
    await expect(page).toHaveURL(/\/admin\/utilisateurs\/[^/]+(?:[?#]|$)/);
    await expect(main.getByText("Actif", { exact: true }).first()).toBeVisible();
    await expect(formWithButton(page, "Suspendre")).toBeVisible();

    expectNoPageProblems(withoutExpectedHttpProblems(adminProblems, [422]));
    expectNoPageProblems(userProblems);
  } finally {
    await userContext.close();
  }
});

test("admin creates, renames, and deletes a throwaway category", async ({ page }) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await gotoAdmin(page, "/admin/categories");

  const main = page.locator("main");
  for (const name of SEEDED_CATEGORY_NAMES) {
    await expect(main.getByText(name, { exact: true }).first()).toBeVisible();
  }

  const suffix = randomUUID().slice(0, 8);
  const createdName = `Categorie temporaire ${suffix}`;
  const renamedName = `Categorie renommee ${suffix}`;

  const createForm = formWithButton(page, "Créer la catégorie");
  await createForm.getByLabel("Nom", { exact: true }).fill(createdName);
  await expectHiddenFormFields(createForm, { idempotency: false });
  await createForm.getByRole("button", { name: "Créer la catégorie", exact: true }).click();
  await expectPageShell(page);
  await expect(page).toHaveURL(/\/admin\/categories(?:[?#]|$)/);
  await expect(main.getByText(createdName, { exact: true })).toBeVisible();

  const createdRow = page.locator("tr, li").filter({ hasText: createdName }).first();
  await createdRow.locator('input[name="name"]').fill(renamedName);
  await createdRow.getByRole("button", { name: "Renommer", exact: true }).click();
  await expectPageShell(page);
  await expect(main.getByText(renamedName, { exact: true })).toBeVisible();
  await expect(main.getByText(createdName, { exact: true })).toHaveCount(0);

  const renamedRow = page.locator("tr, li").filter({ hasText: renamedName }).first();
  await renamedRow.getByRole("button", { name: "Supprimer", exact: true }).click();
  await expectPageShell(page);
  await expect(main.getByText(renamedName, { exact: true })).toHaveCount(0);

  expectNoPageProblems(problems);
});

test("admin annonces lists seeded listings of every status across pages", async ({ page }) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await gotoAdmin(page, "/admin/annonces");

  for (const header of [/^titre$/i, /^vendeur$/i, /^prix$/i, /^statut$/i]) {
    await expect(page.getByRole("columnheader", { name: header }).first()).toBeVisible();
  }

  const expectedTitles = [
    E2E_LISTING_HOME_TITLE,
    listingFixtureTitle("Fauteuil en rotin", project()),
    listingFixtureTitle("Vélo de ville", project()),
    listingFixtureTitle("Livre ancien", project()),
  ];
  for (const title of expectedTitles) {
    const found = await findTextAcrossPages(page, "/admin/annonces", title);
    expect(found, `seeded listing ${JSON.stringify(title)}`).toBe(true);
  }

  expectNoPageProblems(problems);
});

async function findTextAcrossPages(page: Page, basePath: string, text: string): Promise<boolean> {
  const separator = basePath.includes("?") ? "&" : "?";
  for (let pageNumber = 1; pageNumber <= 12; pageNumber += 1) {
    await page.goto(`${basePath}${separator}page=${pageNumber}`);
    await expectPageShell(page);
    const mainText = (await page.locator("main").textContent()) ?? "";
    if (mainText.includes(text)) {
      return true;
    }
    const next = page.getByRole("link", { name: /suivant/i }).first();
    if ((await next.count()) === 0) {
      return false;
    }
  }
  return false;
}

test("admin removes a throwaway ACTIVE listing and the row shows Retirée", async ({
  browser,
  page,
}) => {
  const problems = watchPage(page);
  const title = `Annonce administration ${randomUUID().slice(0, 8)}`;
  await createThrowawayListing(browser, title);

  await loginAdmin(page);
  await gotoAdmin(page, "/admin/annonces");
  for (const header of [/^titre$/i, /^vendeur$/i, /^prix$/i, /^statut$/i]) {
    await expect(page.getByRole("columnheader", { name: header }).first()).toBeVisible();
  }

  const row = await gotoRowAcrossPages(page, "/admin/annonces", title, 3);
  await expect(row).toContainText(listingSellerName(project()));
  await expect(row).toContainText(/400,00\s*AM/);
  await expect(row).toContainText(/active/i);

  const removeForm = formWithButton(row, "Retirer");
  await expect(removeForm.locator('input[name="reason"]')).toHaveCount(1);
  await expect(removeForm.getByLabel(/motif/i)).toBeVisible();
  await expectHiddenFormFields(removeForm, { idempotency: true });
  await removeForm.getByLabel(/motif/i).fill(`Retrait administration ${randomUUID().slice(0, 8)}`);
  await removeForm.getByRole("button", { name: "Retirer", exact: true }).click();
  await expectPageShell(page);
  await expect(page).toHaveURL(/\/admin\/annonces(?:[?#]|$)/);

  const removedRow = await gotoRowAcrossPages(page, "/admin/annonces", title, 3);
  await expect(removedRow).toContainText(/retirée/i);

  expectNoPageProblems(problems);
});

test("admin commandes lists seeded orders with buyer, seller, total, and status", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await gotoAdmin(page, "/admin/commandes");

  for (const header of [/référence|réf/i, /^acheteur$/i, /^vendeur$/i, /^total$/i, /^statut$/i]) {
    await expect(page.getByRole("columnheader", { name: header }).first()).toBeVisible();
  }

  const found = await findTextAcrossPages(
    page,
    "/admin/commandes",
    orderListingTitle("badge-funded", project()),
  );
  expect(found, "seeded funded order").toBe(true);

  expectNoPageProblems(problems);
});

test("admin order detail renders and admin cancels a FUNDED throwaway order", async ({
  browser,
  page,
}) => {
  test.setTimeout(180_000);
  const adminProblems = watchPage(page);
  const title = `Commande administration ${randomUUID().slice(0, 8)}`;
  const listingId = await createThrowawayListing(browser, title);

  const buyerContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const buyerPage = await buyerContext.newPage();
  const buyerProblems = watchPage(buyerPage);
  const registration: Registration = {
    name: "Acheteur Administration",
    email: uniqueEmail("admin-achat"),
  };
  const idNumber = `CIN-${randomUUID()}`;

  try {
    await registerAndVerify(buyerPage, registration);
    await submitKyc(buyerPage, { fullName: registration.name, idNumber });

    await loginAdmin(page);
    await approveKyc(page, registration, idNumber);

    await buyerPage.goto("/portefeuille");
    await expectPageShell(buyerPage);
    const buyForm = formWithButton(buyerPage, "Acheter des AM");
    await buyForm.getByLabel("Montant (MAD)").fill("500");
    await buyForm.getByRole("button", { name: "Acheter des AM", exact: true }).click();
    await expect(buyerPage.getByText(/499,00\s*AM/i).first()).toBeVisible();

    await buyerPage.goto(`/annonces/${listingId}`);
    await expectPageShell(buyerPage);
    await buyerPage.getByRole("link", { name: "Acheter maintenant", exact: true }).click();
    await expect(buyerPage).toHaveURL(new RegExp(`/annonces/${listingId}/acheter(?:[?#]|$)`));
    await expectPageShell(buyerPage);
    const confirmForm = formWithButton(buyerPage, "Confirmer l'achat");
    await confirmForm.getByRole("button", { name: "Confirmer l'achat", exact: true }).click();
    await expectPageShell(buyerPage);
    await expect(buyerPage.getByText(/achat immédiat confirmé/i).first()).toBeVisible();

    await buyerPage.goto("/commandes");
    await expectPageShell(buyerPage);
    const buyerOrderLink = buyerPage
      .locator("main")
      .getByRole("link", { name: title, exact: true })
      .first();
    await expect(buyerOrderLink).toBeVisible();
    const orderHref = await buyerOrderLink.getAttribute("href");
    expect(orderHref).toMatch(/^\/commandes\/[^/]+$/);
    const orderId = (orderHref ?? "").replace("/commandes/", "");

    await gotoAdmin(page, `/admin/commandes/${orderId}`);
    const detailMain = page.locator("main");
    await expect(detailMain.getByText(title).first()).toBeVisible();
    await expect(detailMain.getByText(/425,00\s*AM/).first()).toBeVisible();
    await expect(detailMain.getByText("Séquestre", { exact: true }).first()).toBeVisible();
    await expect(detailMain.getByText(/séquestre|placée/i).first()).toBeVisible();

    await gotoAdmin(page, "/admin/commandes");
    const row = await gotoRowAcrossPages(page, "/admin/commandes", title, 3);
    const cancelForm = formWithButton(row, "Annuler");
    await expect(cancelForm.locator('input[name="reason"]')).toHaveCount(1);
    await expect(cancelForm.getByLabel(/motif/i)).toBeVisible();
    await expectHiddenFormFields(cancelForm, { idempotency: true });
    await cancelForm
      .getByLabel(/motif/i)
      .fill(`Annulation administration ${randomUUID().slice(0, 8)}`);
    // M10-05 (manager-authorized adaptation of this click step only): the
    // cancel submit carries the pinned data-confirm and the JS dialog must
    // be confirmed before the form posts. Final assertions below unchanged.
    const cancelButton = cancelForm.getByRole("button", { name: "Annuler", exact: true });
    await expect(cancelButton).toHaveAttribute(
      "data-confirm",
      "Annuler cette commande ? Le montant séquestré sera remboursé à l'acheteur.",
    );
    await cancelButton.click();
    const confirmDialog = page.locator("dialog.confirm-dialog");
    await expect(confirmDialog).toBeVisible();
    await expect(confirmDialog).toContainText(
      "Annuler cette commande ? Le montant séquestré sera remboursé à l'acheteur.",
    );
    await confirmDialog.getByRole("button", { name: "Confirmer", exact: true }).click();
    await expectPageShell(page);
    await expect(page).toHaveURL(/\/admin\/commandes(?:[?#]|$)/);

    const cancelledRow = await gotoRowAcrossPages(page, "/admin/commandes", title, 3);
    await expect(cancelledRow).toContainText(/annulée/i);

    await gotoAdmin(page, `/admin/commandes/${orderId}`);
    const cancelledMain = page.locator("main");
    await expect(cancelledMain.getByText("Annulée", { exact: true }).first()).toBeVisible();
    await expect(cancelledMain.getByText(/425,00\s*AM/).first()).toBeVisible();

    expectNoPageProblems(adminProblems);
    expectNoPageProblems(buyerProblems);
  } finally {
    await buyerContext.close();
  }
});

test("admin litiges lists the seeded open dispute and links to its page", async ({ page }) => {
  const problems = watchPage(page);
  const disputeId = disputeFixtureId("badge-disputed", project());
  await loginAdmin(page);
  await gotoAdmin(page, "/admin/litiges");

  const main = page.locator("main");
  await expect(main.getByText(/litiges/i).first()).toBeVisible();
  const link = main.locator(`a[href="/litiges/${disputeId}"]`).first();
  await expect(link).toBeVisible();
  await expect(
    page
      .locator("tr, li")
      .filter({ hasText: orderListingTitle("badge-disputed", project()) })
      .first(),
  ).toBeVisible();

  await link.click();
  await expect(page).toHaveURL(new RegExp(`/litiges/${escapeRegExp(disputeId)}(?:[?#]|$)`));
  await expectPageShell(page);
  await expect(page.getByRole("heading", { level: 1, name: "Litige", exact: true })).toBeVisible();
  await expect(page.locator("main").getByText("Ouvert", { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/colis est arrivé endommagé/i).first()).toBeVisible();

  expectNoPageProblems(problems);
});

test("admin registre shows accounts, filters transactions, and details a balanced transaction", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await gotoAdmin(page, "/admin/registre");

  const main = page.locator("main");
  for (const header of [/^propriétaire$/i, /^type$/i, /^devise$/i, /^solde$/i]) {
    await expect(page.getByRole("columnheader", { name: header }).first()).toBeVisible();
  }
  await expect(
    main.getByText(/PLATFORM_AM_REVENUE|revenu de la plateforme/i).first(),
  ).toBeVisible();

  const typeFilter = page.getByLabel(/type/i).first();
  await expect(typeFilter).toBeVisible();
  await expect(typeFilter.locator('option[value="WELCOME_BONUS_MAD"]')).toHaveCount(1);
  await typeFilter.selectOption("WELCOME_BONUS_MAD");
  const filterForm = typeFilter.locator("xpath=ancestor::form[1]");
  await filterForm.locator('button[type="submit"]').first().click();
  await expect(page).toHaveURL(/type=WELCOME_BONUS_MAD/);
  await expectPageShell(page);
  await expect(main.getByText(/WELCOME_BONUS_MAD/).first()).toBeVisible();

  const transactionLink = main.locator('a[href^="/admin/registre/"]').first();
  await expect(transactionLink).toBeVisible();
  await transactionLink.click();
  await expect(page).toHaveURL(/\/admin\/registre\/[^/]+(?:[?#]|$)/);
  await expectPageShell(page);
  await expect(main.getByText(/Transaction équilibrée/i).first()).toBeVisible();
  await expect(main.getByText(/1[.\s\u00a0\u202f]?000,00\s*MAD/i).first()).toBeVisible();
  const entryRows = page.getByRole("row").filter({ hasText: /MAD|AM/ });
  expect(await entryRows.count()).toBeGreaterThanOrEqual(2);

  expectNoPageProblems(problems);
});

test("admin emails shows the registration token link and pagination", async ({ browser, page }) => {
  test.setTimeout(180_000);
  const userContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const userPage = await userContext.newPage();
  const userProblems = watchPage(userPage);
  const adminProblems = watchPage(page);

  try {
    const registration: Registration = {
      name: "Utilisateur E-mails",
      email: uniqueEmail("emails-admin"),
    };
    const verificationHref = await register(userPage, registration);
    const token = new URL(verificationHref, E2E_BASE_URL).searchParams.get("token");
    expect(token).toBeTruthy();

    await loginAdmin(page);
    await gotoAdmin(page, "/admin/emails");
    for (const header of [/^destinataire$/i, /^sujet$/i, /^date$/i, /lien/i]) {
      await expect(page.getByRole("columnheader", { name: header }).first()).toBeVisible();
    }

    const row = page.getByRole("row").filter({ hasText: registration.email }).first();
    await expect(row).toBeVisible();
    const tokenLink = row.getByRole("link", { name: /ouvrir le lien/i }).first();
    await expect(tokenLink).toBeVisible();
    expect(await tokenLink.getAttribute("href")).toContain(token ?? "");

    // The outbox grows with every parallel spec, so a fixed filler count can
    // race a still-thin shared outbox: subset runs start from an almost empty
    // one and the previous cap of 10 fillers could never overflow the first
    // page there (M10-06 residual, fixed in M10-08). The emails page shows 20
    // rows per page, so "Suivant" appears only once the total exceeds those
    // 20. Read the current total from the admin outbox API (this page is
    // already signed in as admin) and register exactly enough fresh
    // accounts — each registration adds exactly one verification outbox
    // row — bounded by the page size. Rows added concurrently by other
    // specs only increase the total, so the count can overshoot but never
    // undershoot. The original visibility assertion below is unchanged.
    const EMAILS_PAGE_SIZE = 20;
    const outboxResponse = await page.request.get(`${E2E_BASE_URL}/api/v1/admin/outbox?limit=1`);
    expect(outboxResponse.status(), "admin outbox API status").toBe(200);
    const outboxTotal = ((await outboxResponse.json()) as { total?: unknown }).total;
    expect(outboxTotal, "admin outbox API total").toEqual(expect.any(Number));
    const fillerCount = Math.max(0, EMAILS_PAGE_SIZE + 1 - Number(outboxTotal));
    expect(fillerCount, "bounded filler registrations").toBeLessThanOrEqual(EMAILS_PAGE_SIZE);
    for (let index = 0; index < fillerCount; index += 1) {
      await register(userPage, {
        name: "Utilisateur Remplissage",
        email: uniqueEmail("emails-remplissage"),
      });
    }
    await gotoAdmin(page, "/admin/emails");
    await expect(page.getByRole("link", { name: /suivant/i }).first()).toBeVisible();

    expectNoPageProblems(adminProblems);
    expectNoPageProblems(userProblems);
  } finally {
    await userContext.close();
  }
});

test("admin audit filters by action and shows the suspension reason", async ({ browser, page }) => {
  const userContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const userPage = await userContext.newPage();
  const userProblems = watchPage(userPage);
  const adminProblems = watchPage(page);

  const registration: Registration = {
    name: "Utilisateur Audit",
    email: uniqueEmail("audit-suspendu"),
  };
  const reason = `Suspension audit ${randomUUID().slice(0, 8)}`;

  try {
    await registerAndVerify(userPage, registration);
    await loginAdmin(page);
    await gotoAdmin(page, `/admin/utilisateurs?q=${encodeURIComponent(registration.email)}`);
    const row = page.getByRole("row").filter({ hasText: registration.email }).first();
    await expect(row).toBeVisible();
    await row.locator('a[href^="/admin/utilisateurs/"]').first().click();
    await expect(page).toHaveURL(/\/admin\/utilisateurs\/[^/]+(?:[?#]|$)/);
    await expectPageShell(page);
    const suspendForm = formWithButton(page, "Suspendre");
    await suspendForm.getByLabel(/motif/i).fill(reason);
    await suspendForm.getByRole("button", { name: "Suspendre", exact: true }).click();
    await expectPageShell(page);
    await expect(page.locator("main").getByText("Suspendu", { exact: true }).first()).toBeVisible();

    await gotoAdmin(page, "/admin/audit");
    await expect(page.getByLabel(/acteur/i).first()).toBeVisible();
    await expect(page.getByLabel(/action/i).first()).toBeVisible();
    await expect(page.getByLabel(/type d['’]entité|entité.*type/i).first()).toBeVisible();
    await expect(
      page.getByLabel(/identifiant.*entité|entité.*id|id.*entité/i).first(),
    ).toBeVisible();
    for (const header of [/^date$/i, /^acteur$/i, /^action$/i, /^entité$/i, /^détail$/i]) {
      await expect(page.getByRole("columnheader", { name: header }).first()).toBeVisible();
    }

    const actionInput = page.locator('input[name="action"]').first();
    await expect(actionInput).toHaveCount(1);
    await actionInput.fill("USER_SUSPENDED");
    const filterForm = actionInput.locator("xpath=ancestor::form[1]");
    await filterForm.locator('button[type="submit"]').first().click();
    await expect(page).toHaveURL(/action=USER_SUSPENDED/);
    await expectPageShell(page);

    const auditRows = page.locator("tbody tr");
    await expect(auditRows.first()).toBeVisible();
    const rowCount = await auditRows.count();
    expect(rowCount).toBeGreaterThanOrEqual(1);
    for (let index = 0; index < rowCount; index += 1) {
      await expect(auditRows.nth(index)).toContainText("USER_SUSPENDED");
    }
    await expect(page.locator("main").getByText(reason).first()).toBeVisible();

    await gotoAdmin(page, "/admin/audit?action=ZZZ_AUCUNE_ACTION");
    await expect(page.locator("tbody tr").filter({ hasText: "USER_SUSPENDED" })).toHaveCount(0);
    const anyRows = await page.locator("tbody tr").count();
    if (anyRows > 0) {
      await expect(
        page
          .locator("main")
          .getByText(/aucun|aucune/i)
          .first(),
      ).toBeVisible();
    }

    expectNoPageProblems(adminProblems);
    expectNoPageProblems(userProblems);
  } finally {
    await userContext.close();
  }
});

test("admin dashboard and users pages have no horizontal overflow at 390 px", async ({ page }) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await page.setViewportSize({ width: 390, height: 844 });

  await gotoAdmin(page, "/admin");
  await expectNoHorizontalOverflow(page, "/admin");

  await gotoAdmin(page, "/admin/utilisateurs");
  await expectNoHorizontalOverflow(page, "/admin/utilisateurs");

  expectNoPageProblems(problems);
});

// M10-01 admin dashboard preview contract (manager-pinned French copy):
// - Four preview sections on /admin, each headed exactly: "Commandes
//   récentes", "KYC en attente", "Litiges ouverts", "Horloge de
//   démonstration". (The pre-existing stat-card labels "KYC en attente" /
//   "Litiges ouverts" are spans, not headings, so heading-role assertions
//   discriminate the new sections.)
// - Each list preview is capped at 5 rows. Footer links, exact labels:
//   "Toutes les commandes" -> /admin/commandes, "Voir la file KYC" ->
//   /admin/kyc, "Tous les litiges" -> /admin/litiges, "Contrôles de
//   démonstration" -> /admin/demo.
// - E2E harness facts (tests/e2e/server.ts, NOT src/db/demo-seed.ts, which
//   the harness deliberately never seeds): dozens of seeded orders across
//   both projects, several seeded OPEN disputes (badge-disputed and the
//   admin-* / nojs-resolve fixtures, read-only or resolved by other specs),
//   and NO seeded pending KYC submission row (the harness KYC-gate user has
//   no submission). Row identities are therefore never pinned to a specific
//   seeded order/dispute title here; instead the tests create their own
//   pending KYC in-spec and, for orders/disputes, follow the first preview
//   link and assert the destination content generically. Empty states for
//   all three lists are pinned separately in
//   tests/integration/admin-dashboard-page.test.ts (temp DB, factory admin),
//   because the shared seeded harness can never be empty.

const DASHBOARD_PREVIEW_HEADINGS = [
  "Commandes récentes",
  "KYC en attente",
  "Litiges ouverts",
  "Horloge de démonstration",
] as const;

const ORDER_STATUS_TEXT = /Séquestre|Expédiée|Livrée|Litige|Remboursée|Terminée|Partagée|Annulée/;

async function dashboardSection(page: Page, headingName: string): Promise<Locator> {
  const heading = page
    .locator("main")
    .getByRole("heading", { name: headingName, exact: true })
    .first();
  await expect(heading).toBeVisible();
  const section = heading.locator("xpath=ancestor::section[1]");
  if ((await section.count()) > 0) {
    return section;
  }
  return page.locator("main");
}

async function expectDashboardFooterLink(
  page: Page,
  scope: Locator,
  label: string,
  href: string,
): Promise<Locator> {
  let link = scope.getByRole("link", { name: label, exact: true }).first();
  if ((await link.count()) === 0) {
    link = page.locator("main").getByRole("link", { name: label, exact: true }).first();
  }
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute("href", href);
  return link;
}

async function clickDashboardLinkExpectOk(page: Page, link: Locator): Promise<void> {
  const href = await link.getAttribute("href");
  if (href === null || href === "") {
    throw new Error("dashboard preview link has no href");
  }
  const pathname = new URL(href, E2E_BASE_URL).pathname;
  const responsePromise = page.waitForResponse((response) => {
    try {
      return new URL(response.url()).pathname === pathname;
    } catch {
      return false;
    }
  });
  await link.click();
  const response = await responsePromise;
  expect(response.status()).toBe(200);
}

test("admin dashboard shows the four preview section headings", async ({ page }) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await gotoAdmin(page, "/admin");

  for (const headingName of DASHBOARD_PREVIEW_HEADINGS) {
    const heading = page
      .locator("main")
      .getByRole("heading", { name: headingName, exact: true })
      .first();
    await expect(heading).toBeVisible();
  }

  expectNoPageProblems(problems);
});

test("admin dashboard recent orders preview links to an order detail, capped at five", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await gotoAdmin(page, "/admin");

  const section = await dashboardSection(page, "Commandes récentes");
  const orderLinks = section.locator('a[href^="/admin/commandes/"]');
  const count = await orderLinks.count();
  expect(count, "recent orders preview rows").toBeGreaterThanOrEqual(1);
  expect(count, "recent orders preview rows").toBeLessThanOrEqual(5);

  const sectionText = (await section.textContent()) ?? "";
  expect(sectionText).toMatch(/,\d{2}\s*AM/);
  expect(sectionText).toMatch(ORDER_STATUS_TEXT);

  await expectDashboardFooterLink(page, section, "Toutes les commandes", "/admin/commandes");

  const firstLink = orderLinks.first();
  await expect(firstLink).toBeVisible();
  expect(await firstLink.getAttribute("href")).toMatch(/^\/admin\/commandes\/[^/]+$/);
  await clickDashboardLinkExpectOk(page, firstLink);
  await expect(page).toHaveURL(/\/admin\/commandes\/[^/]+(?:[?#]|$)/);
  await expectPageShell(page);

  const detailMain = page.locator("main");
  await expect(
    detailMain.getByRole("heading", { name: "Détails de la commande", exact: true }).first(),
  ).toBeVisible();
  const detailText = (await detailMain.textContent()) ?? "";
  expect(detailText).toMatch(ORDER_STATUS_TEXT);
  expect(detailText).toMatch(/,\d{2}\s*AM/);

  expectNoPageProblems(problems);
});

test("admin dashboard pending KYC preview shows the in-spec submitter and links to KYC", async ({
  browser,
  page,
}) => {
  test.setTimeout(120_000);
  const userContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const userPage = await userContext.newPage();
  const userProblems = watchPage(userPage);
  const adminProblems = watchPage(page);

  const registration: Registration = {
    name: `Candidat Tableau ${randomUUID().slice(0, 8)}`,
    email: uniqueEmail("dashboard-kyc"),
  };

  try {
    await registerAndVerify(userPage, registration);
    await submitKyc(userPage, { fullName: registration.name, idNumber: `CIN-${randomUUID()}` });

    await loginAdmin(page);
    await gotoAdmin(page, "/admin");

    const section = await dashboardSection(page, "KYC en attente");
    const identity = new RegExp(
      `${escapeRegExp(registration.email)}|${escapeRegExp(registration.name)}`,
    );
    await expect(section.getByText(identity).first()).toBeVisible();

    const kycLinks = section.locator('a[href^="/admin/kyc/"]');
    const count = await kycLinks.count();
    expect(count, "pending KYC preview rows").toBeGreaterThanOrEqual(1);
    expect(count, "pending KYC preview rows").toBeLessThanOrEqual(5);

    await expectDashboardFooterLink(page, section, "Voir la file KYC", "/admin/kyc");

    const row = section.locator("tr, li").filter({ hasText: registration.email }).first();
    let link = row.locator('a[href^="/admin/kyc/"]').first();
    if ((await link.count()) === 0) {
      link = section.locator('a[href^="/admin/kyc/"]').first();
    }
    await expect(link).toBeVisible();
    expect(await link.getAttribute("href")).toMatch(/^\/admin\/kyc\/[^/]+$/);
    await clickDashboardLinkExpectOk(page, link);
    await expect(page).toHaveURL(/\/admin\/kyc(?:\/[^/]+)?(?:[?#]|$)/);
    await expectPageShell(page);
    await expect(page.locator("main").getByText(identity).first()).toBeVisible();

    expectNoPageProblems(adminProblems);
    expectNoPageProblems(userProblems);
  } finally {
    await userContext.close();
  }
});

test("admin dashboard open disputes preview links to a dispute, capped at five", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await gotoAdmin(page, "/admin");

  const section = await dashboardSection(page, "Litiges ouverts");
  const disputeLinks = section.locator('a[href^="/litiges/"]');
  const count = await disputeLinks.count();
  expect(count, "open disputes preview rows").toBeGreaterThanOrEqual(1);
  expect(count, "open disputes preview rows").toBeLessThanOrEqual(5);

  const sectionText = (await section.textContent()) ?? "";
  expect(sectionText).toMatch(/Ouvert/);

  await expectDashboardFooterLink(page, section, "Tous les litiges", "/admin/litiges");

  const firstLink = disputeLinks.first();
  await expect(firstLink).toBeVisible();
  expect(await firstLink.getAttribute("href")).toMatch(/^\/litiges\/[^/]+$/);
  await clickDashboardLinkExpectOk(page, firstLink);
  await expect(page).toHaveURL(/\/litiges\/[^/]+(?:[?#]|$)/);
  await expectPageShell(page);
  await expect(page.getByRole("heading", { level: 1, name: "Litige", exact: true })).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Motif et description", exact: true }).first(),
  ).toBeVisible();

  expectNoPageProblems(problems);
});

test("admin dashboard demo clock shows a simulated date-time and links to demo controls", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await gotoAdmin(page, "/admin");

  const section = await dashboardSection(page, "Horloge de démonstration");
  const sectionText = (await section.textContent()) ?? "";
  expect(sectionText).toMatch(/\d{4}/);
  expect(sectionText).toMatch(/\d{1,2}:\d{2}/);

  const demoLink = await expectDashboardFooterLink(
    page,
    section,
    "Contrôles de démonstration",
    "/admin/demo",
  );
  await clickDashboardLinkExpectOk(page, demoLink);
  await expect(page).toHaveURL(/\/admin\/demo(?:[?#]|$)/);
  await expectPageShell(page);

  expectNoPageProblems(problems);
});

test("admin dashboard preview sections fit 390 px without horizontal overflow", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoAdmin(page, "/admin");

  for (const headingName of DASHBOARD_PREVIEW_HEADINGS) {
    const heading = page
      .locator("main")
      .getByRole("heading", { name: headingName, exact: true })
      .first();
    await expect(heading).toBeVisible();
  }
  await expectNoHorizontalOverflow(page, "/admin");

  expectNoPageProblems(problems);
});

// M10-03 admin users pages contract (manager-pinned gaps; TASKS.md M10-03,
// src/views/admin.tsx AdminUsersPage/AdminUserDetailPage,
// src/http/pages/admin.pages.tsx utilisateurs handlers + renderUserDetail):
// - List: the `.table-wrap` is keyboard-focusable (tabindex="0"
//   unconditionally, populated and empty — the M9-06/M10-02 precedent). The
//   empty state IS reachable in E2E via ?q=zzz-no-match on the shared DB
//   (unlike the M10-02 KYC queue), so both states are pinned here and no
//   integration page test is needed.
// - Filters actually filter (the pre-existing list test pins only <option>
//   existence): ?status=suspended shows an in-spec suspended user and
//   ?status=active excludes them (also driven once through the select UI);
//   ?kyc_status=not_submitted contains a fresh user and ?kyc_status=pending
//   excludes them. The harness admin (E2E_ADMIN_EMAIL, seeded APPROVED in
//   tests/e2e/server.ts seedAdmin and never mutated by any spec — approved
//   users cannot resubmit) pins approved-includes/pending-excludes read-only
//   and deterministically on the shared DB.
// - Detail contents beyond headings: the "Historique des vérifications"
//   section shows the submitted fullName + the French pending label
//   ("En attente"); after a suspension the "Audit récent" section shows the
//   USER_SUSPENDED action (the metadata reason is already pinned above and
//   in the /admin/audit test); the "Annonces" section of the seeded public
//   seller (E2E_PUBLIC_SELLER_EMAIL, read-only in every spec) shows the
//   seeded home listing title. Offers/orders content is deliberately not
//   pinned: no seeded user with a deterministic offer/order row is read-only
//   across both projects — reported, not forced.
// - Self-suspension (manager decision): the logged-in admin's OWN detail
//   page renders NO "Suspendre" form (the service already rejects
//   self-suspension with a flash; the form must simply not be offered).
// - Unknown id: renderUserDetail maps the service NOT_FOUND to the French
//   404 error page ("Utilisateur introuvable" / "Cet utilisateur n'existe
//   pas.") — pinned at HTTP 404 with the page shell, no stack leak.
// - Detail at 390px: a populated detail (fresh user with wallet stats) has
//   no horizontal overflow. An overlong (201-char) suspend reason bypasses
//   maxlength via evaluate (mirroring the blank-motif pattern above) and
//   renders the French "Le motif est invalide." flash, user still active.
// Every scenario registers its own throwaway user; shared seeded users are
// visited read-only and never suspended.

async function gotoUserDetailByEmail(page: Page, email: string): Promise<void> {
  await gotoAdmin(page, `/admin/utilisateurs?q=${encodeURIComponent(email)}`);
  const row = page.getByRole("row").filter({ hasText: email }).first();
  await expect(row).toBeVisible();
  await row.locator('a[href^="/admin/utilisateurs/"]').first().click();
  await expect(page).toHaveURL(/\/admin\/utilisateurs\/[^/]+(?:[?#]|$)/);
  await expectPageShell(page);
}

async function userDetailSection(page: Page, headingName: string): Promise<Locator> {
  const heading = page
    .locator("main")
    .getByRole("heading", { name: headingName, exact: true })
    .first();
  await expect(heading).toBeVisible();
  const section = heading.locator("xpath=ancestor::section[1]");
  if ((await section.count()) > 0) {
    return section;
  }
  return page.locator("main");
}

test("admin users table-wrap is keyboard-focusable when populated and when empty", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);

  await gotoAdmin(page, "/admin/utilisateurs");
  const wrap = page.locator(".table-wrap").first();
  await expect(wrap).toBeVisible();
  await expect(wrap).toHaveAttribute("tabindex", "0");
  await wrap.focus();
  await expect(wrap).toBeFocused();

  await gotoAdmin(page, "/admin/utilisateurs?q=zzz-no-match");
  await expect(
    page
      .locator("main")
      .getByText(/aucun.*utilisateur|utilisateur.*trouv/i)
      .first(),
  ).toBeVisible();
  const emptyWrap = page.locator(".table-wrap").first();
  await expect(emptyWrap).toBeVisible();
  await expect(emptyWrap).toHaveAttribute("tabindex", "0");
  await emptyWrap.focus();
  await expect(emptyWrap).toBeFocused();

  expectNoPageProblems(problems);
});

test("admin users status filter actually filters by suspended and active", async ({
  browser,
  page,
}) => {
  const userContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const userPage = await userContext.newPage();
  const userProblems = watchPage(userPage);
  const adminProblems = watchPage(page);

  const registration: Registration = {
    name: "Utilisateur Filtre Statut",
    email: uniqueEmail("filtre-statut"),
  };
  const reason = `Suspension filtre ${randomUUID().slice(0, 8)}`;

  try {
    await registerAndVerify(userPage, registration);

    await loginAdmin(page);
    await gotoUserDetailByEmail(page, registration.email);
    const suspendForm = formWithButton(page, "Suspendre");
    await suspendForm.getByLabel(/motif/i).fill(reason);
    await suspendForm.getByRole("button", { name: "Suspendre", exact: true }).click();
    await expectPageShell(page);
    await expect(page.locator("main").getByText("Suspendu", { exact: true }).first()).toBeVisible();

    const q = encodeURIComponent(registration.email);

    await gotoAdmin(page, `/admin/utilisateurs?q=${q}&status=suspended`);
    const suspendedRow = page.getByRole("row").filter({ hasText: registration.email }).first();
    await expect(suspendedRow).toBeVisible();
    await expect(suspendedRow).toContainText(/suspendu/i);

    await gotoAdmin(page, `/admin/utilisateurs?q=${q}&status=active`);
    await expect(page.getByRole("row").filter({ hasText: registration.email })).toHaveCount(0);
    await expect(
      page
        .locator("main")
        .getByText(/aucun.*utilisateur|utilisateur.*trouv/i)
        .first(),
    ).toBeVisible();

    // Drive the select UI once: choosing "Suspendu" and submitting the GET
    // form must land on the suspended-filtered list with the row back.
    const statusSelect = page.getByLabel("Statut", { exact: true });
    await statusSelect.selectOption("suspended");
    const filterForm = statusSelect.locator("xpath=ancestor::form[1]");
    await filterForm.getByRole("button", { name: "Rechercher", exact: true }).click();
    await expect(page).toHaveURL(/status=suspended/);
    await expectPageShell(page);
    await expect(
      page.getByRole("row").filter({ hasText: registration.email }).first(),
    ).toBeVisible();

    expectNoPageProblems(adminProblems);
    expectNoPageProblems(userProblems);
  } finally {
    await userContext.close();
  }
});

test("admin users KYC filter actually filters by not_submitted, pending, and approved", async ({
  browser,
  page,
}) => {
  const userContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const userPage = await userContext.newPage();
  const userProblems = watchPage(userPage);
  const adminProblems = watchPage(page);

  const registration: Registration = {
    name: "Utilisateur Filtre KYC",
    email: uniqueEmail("filtre-kyc"),
  };

  try {
    await registerAndVerify(userPage, registration);

    await loginAdmin(page);
    const q = encodeURIComponent(registration.email);

    await gotoAdmin(page, `/admin/utilisateurs?q=${q}&kyc_status=not_submitted`);
    await expect(
      page.getByRole("row").filter({ hasText: registration.email }).first(),
    ).toBeVisible();

    await gotoAdmin(page, `/admin/utilisateurs?q=${q}&kyc_status=pending`);
    await expect(page.getByRole("row").filter({ hasText: registration.email })).toHaveCount(0);
    await expect(
      page
        .locator("main")
        .getByText(/aucun.*utilisateur|utilisateur.*trouv/i)
        .first(),
    ).toBeVisible();

    // Seeded harness admin: APPROVED (seedAdmin in tests/e2e/server.ts),
    // read-only here. Scoped by q so parallel specs cannot affect the row.
    await gotoAdmin(
      page,
      `/admin/utilisateurs?q=${encodeURIComponent(E2E_ADMIN_EMAIL)}&kyc_status=approved`,
    );
    await expect(page.getByRole("row").filter({ hasText: E2E_ADMIN_EMAIL }).first()).toBeVisible();

    await gotoAdmin(
      page,
      `/admin/utilisateurs?q=${encodeURIComponent(E2E_ADMIN_EMAIL)}&kyc_status=pending`,
    );
    await expect(page.getByRole("row").filter({ hasText: E2E_ADMIN_EMAIL })).toHaveCount(0);

    expectNoPageProblems(adminProblems);
    expectNoPageProblems(userProblems);
  } finally {
    await userContext.close();
  }
});

test("admin user detail KYC history shows the submitted name and the French pending label", async ({
  browser,
  page,
}) => {
  const userContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const userPage = await userContext.newPage();
  const userProblems = watchPage(userPage);
  const adminProblems = watchPage(page);

  const registration: Registration = {
    name: "Candidat Historique",
    email: uniqueEmail("historique-kyc"),
  };
  const kycFullName = `Candidat Historique ${randomUUID().slice(0, 8)}`;

  try {
    await registerAndVerify(userPage, registration);
    await submitKyc(userPage, { fullName: kycFullName, idNumber: `CIN-${randomUUID()}` });

    await loginAdmin(page);
    await gotoUserDetailByEmail(page, registration.email);

    const section = await userDetailSection(page, "Historique des vérifications");
    await expect(section.getByText(kycFullName).first()).toBeVisible();
    await expect(section.getByText(/en attente/i).first()).toBeVisible();
    await expect(section.getByText(/aucune vérification/i)).toHaveCount(0);

    expectNoPageProblems(adminProblems);
    expectNoPageProblems(userProblems);
  } finally {
    await userContext.close();
  }
});

test("admin user detail recent audit shows the USER_SUSPENDED action after suspension", async ({
  browser,
  page,
}) => {
  const userContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const userPage = await userContext.newPage();
  const userProblems = watchPage(userPage);
  const adminProblems = watchPage(page);

  const registration: Registration = {
    name: "Utilisateur Audit Detail",
    email: uniqueEmail("audit-detail"),
  };
  const reason = `Suspension audit detail ${randomUUID().slice(0, 8)}`;

  try {
    await registerAndVerify(userPage, registration);

    await loginAdmin(page);
    await gotoUserDetailByEmail(page, registration.email);
    const suspendForm = formWithButton(page, "Suspendre");
    await suspendForm.getByLabel(/motif/i).fill(reason);
    await suspendForm.getByRole("button", { name: "Suspendre", exact: true }).click();
    await expectPageShell(page);
    await expect(page.locator("main").getByText("Suspendu", { exact: true }).first()).toBeVisible();

    const section = await userDetailSection(page, "Audit récent");
    await expect(section.getByText("USER_SUSPENDED").first()).toBeVisible();
    await expect(section.getByText(reason).first()).toBeVisible();

    expectNoPageProblems(adminProblems);
    expectNoPageProblems(userProblems);
  } finally {
    await userContext.close();
  }
});

test("admin user detail annonces section shows a seeded listing of the public seller", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await gotoUserDetailByEmail(page, E2E_PUBLIC_SELLER_EMAIL);

  const section = await userDetailSection(page, "Annonces");
  await expect(section.getByText(E2E_LISTING_HOME_TITLE).first()).toBeVisible();
  expect(await section.locator("li").count()).toBeGreaterThanOrEqual(1);
  await expect(section.getByText(/aucune annonce/i)).toHaveCount(0);

  expectNoPageProblems(problems);
});

test("admin user detail renders no suspend form on the logged-in admin's own page", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await gotoUserDetailByEmail(page, E2E_ADMIN_EMAIL);

  await expect(page.locator("main").getByText(E2E_ADMIN_EMAIL).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Suspendre", exact: true })).toHaveCount(0);
  await expect(page.locator('input[name="reason"]')).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Réactiver", exact: true })).toHaveCount(0);

  expectNoPageProblems(problems);
});

test("admin user detail for an unknown id renders the French 404 error page", async ({ page }) => {
  const problems = watchPage(page);
  await loginAdmin(page);

  const response = await page.goto(`/admin/utilisateurs/${randomUUID()}`);
  expect(response?.status()).toBe(404);
  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { level: 1, name: "Utilisateur introuvable" }),
  ).toBeVisible();
  await expect(page.locator("main").getByText("Cet utilisateur n'existe pas.")).toBeVisible();
  await expect(page.locator("main").getByText(/INTERNAL_ERROR|stack/i)).toHaveCount(0);

  expectNoPageProblems(withoutExpectedHttpProblems(problems, [404]));
});

test("admin user detail fits 390 px without horizontal overflow", async ({ browser, page }) => {
  const userContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const userPage = await userContext.newPage();
  const userProblems = watchPage(userPage);
  const adminProblems = watchPage(page);

  const registration: Registration = {
    name: "Utilisateur Mobile Detail",
    email: uniqueEmail("mobile-detail"),
  };

  try {
    await registerAndVerify(userPage, registration);

    await loginAdmin(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await gotoUserDetailByEmail(page, registration.email);

    await expect(
      page
        .locator("main")
        .getByText(/MAD disponible/i)
        .first(),
    ).toBeVisible();
    await expect(
      page
        .locator("main")
        .getByText(/1[.\s\u00a0\u202f]?000,00\s*MAD/i)
        .first(),
    ).toBeVisible();
    await expectNoHorizontalOverflow(page, "/admin/utilisateurs/:id (detail)");

    expectNoPageProblems(adminProblems);
    expectNoPageProblems(userProblems);
  } finally {
    await userContext.close();
  }
});

test("admin user detail overlong suspend reason renders the French invalid-motif error and stays active", async ({
  browser,
  page,
}) => {
  const userContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const userPage = await userContext.newPage();
  const userProblems = watchPage(userPage);
  const adminProblems = watchPage(page);

  const registration: Registration = {
    name: "Utilisateur Motif Long",
    email: uniqueEmail("motif-long"),
  };

  try {
    await registerAndVerify(userPage, registration);

    await loginAdmin(page);
    await gotoUserDetailByEmail(page, registration.email);

    const suspendForm = formWithButton(page, "Suspendre");
    const reasonInput = suspendForm.locator('input[name="reason"]');
    await expect(reasonInput).toHaveCount(1);
    // Bypass maxlength + native validation so the server-side French error
    // is exercised (mirrors the blank-motif pattern above).
    await reasonInput.evaluate((element) => {
      element.removeAttribute("maxlength");
      element.value = "x".repeat(201);
    });
    await suspendForm.evaluate((element) => {
      element.setAttribute("novalidate", "");
    });
    await suspendForm.getByRole("button", { name: "Suspendre", exact: true }).click();
    await expectPageShell(page);
    await expect(page).toHaveURL(/\/admin\/utilisateurs\/[^/]+(?:[?#]|$)/);

    const main = page.locator("main");
    await expect(main.getByText("Le motif est invalide.", { exact: true })).toBeVisible();
    await expect(main.getByText("Actif", { exact: true }).first()).toBeVisible();
    await expect(main.getByText("Suspendu", { exact: true })).toHaveCount(0);

    expectNoPageProblems(withoutExpectedHttpProblems(adminProblems, [422]));
    expectNoPageProblems(userProblems);
  } finally {
    await userContext.close();
  }
});

// M10-04 admin listings & categories contract (manager-pinned gaps;
// TASKS.md M10-04: listing list/filter/remove, category CRUD, validation;
// src/views/admin.tsx AdminCategoriesPage/AdminListingsPage;
// src/http/pages/admin.pages.tsx categories + annonces handlers;
// src/domain/listing.ts canAdminRemove = ACTIVE/PAUSED/EXPIRED && no funded
// order):
// - Already covered above and NOT re-pinned here: category happy-path CRUD
//   on a throwaway (:480), seeded listing titles of every status across
//   pages (:517 — titles only, no filter/status-cell/action-cell proof),
//   and admin remove of a throwaway ACTIVE listing -> "Retirée" (:557).
// - Both `.table-wrap`s must be keyboard-focusable (unconditional
//   tabindex="0", the M9-06/M10-02/M10-03 precedent). Currently neither
//   wrap carries tabindex, so the populated pins are RED. The annonces
//   empty state IS reachable in E2E out-of-range (?page=999 ->
//   "Aucune annonce trouvée.") even though no status filter is genuinely
//   empty in the harness (every status has seeded rows), so the empty
//   annonces wrap is pinned here instead of an integration test. The
//   categories empty state is unreachable on the shared seeded DB (eight
//   seeded categories, in-use ones undeletable), so categories is pinned
//   populated only; the fix must place tabindex on the wrap itself
//   (outside any row conditional) so empty renders inherit it.
// - The Statut filter form was previously unpinned entirely (no select
//   drive, no row-status proof). Seeded EXPIRED/SOLD/REMOVED rows come
//   from tests/e2e/server.ts seedListingFixtures dashboard-* listings,
//   read-only here: EXPIRED = listingFixtureTitle("Machine à café"),
//   SOLD = listingFixtureTitle("Vélo de ville"), REMOVED =
//   listingFixtureTitle("Livre ancien") — the same titles the :517 test
//   already pins. EXPIRED must show the Retirer form per canAdminRemove
//   (currently the view renders "—" for EXPIRED -> RED); SOLD/REMOVED
//   must keep showing "—" with no Retirer form (regression pin).
// - Remove validation bounds: the annonces retirer handler calls
//   requireReason(reason, 3, 500) (admin.pages.tsx), so a 2-char reason
//   renders the French "Le motif est requis (3 caractères minimum)."
//   alert at HTTP 422 and mutates nothing; the category handlers map
//   CONFLICT to HTTP 409 (not 200) with their pinned French alerts.
// - Category duplicate create uses the first seeded name
//   (SEEDED_CATEGORY_NAMES[0] = "Électronique", slug "electronique") and
//   asserts the seeded slug row is still listed exactly once. Delete
//   in-use targets "Maison" (slug "maison": the seeded home listing
//   E2E_LISTING_HOME_TITLE and the dashboard-* fixtures all use it); the
//   blocked delete asserts a no-op, so no seeded row is mutated.
// - Rename-to-duplicate is deliberately NOT pinned here (manager:
//   skip-with-report if it complicates the flow). The binding contract
//   is duplicate-SLUG uniqueness (schema + docs/API.md §5, pinned in
//   tests/integration/categories.test.ts), and the page rename handler
//   sends only name_fr, so renaming a throwaway to a seeded display name
//   currently succeeds and would duplicate a name on the shared DB,
//   racing the duplicate-create count above. Whether display names must
//   be unique (and whether a rename may re-derive the slug) is a manager
//   decision, reported with this audit — not guessed in a test.
// - Mutations target throwaways only (createThrowawayListing); seeded
//   annonces/categories are read-only except the blocked delete-in-use.

test("admin annonces and categories table-wraps are keyboard-focusable when populated and when annonces is empty", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);

  await gotoAdmin(page, "/admin/annonces");
  const annoncesWrap = page.locator(".table-wrap").first();
  await expect(annoncesWrap).toBeVisible();
  await expect(annoncesWrap).toHaveAttribute("tabindex", "0");
  await annoncesWrap.focus();
  await expect(annoncesWrap).toBeFocused();

  await gotoAdmin(page, "/admin/annonces?page=999");
  await expect(page.locator("main").getByText("Aucune annonce trouvée.").first()).toBeVisible();
  const emptyAnnoncesWrap = page.locator(".table-wrap").first();
  await expect(emptyAnnoncesWrap).toBeVisible();
  await expect(emptyAnnoncesWrap).toHaveAttribute("tabindex", "0");
  await emptyAnnoncesWrap.focus();
  await expect(emptyAnnoncesWrap).toBeFocused();

  await gotoAdmin(page, "/admin/categories");
  const categoriesWrap = page.locator(".table-wrap").first();
  await expect(categoriesWrap).toBeVisible();
  await expect(categoriesWrap).toHaveAttribute("tabindex", "0");
  await categoriesWrap.focus();
  await expect(categoriesWrap).toBeFocused();

  expectNoPageProblems(problems);
});

test("admin annonces Statut filter actually filters to Vendue via the select UI and to Retirée via status query", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await gotoAdmin(page, "/admin/annonces");

  const statusSelect = page.getByLabel("Statut", { exact: true });
  await expect(statusSelect).toBeVisible();
  await statusSelect.selectOption({ label: "Vendue" });
  const filterForm = statusSelect.locator("xpath=ancestor::form[1]");
  await filterForm.getByRole("button", { name: "Filtrer", exact: true }).click();
  await expect(page).toHaveURL(/status=sold/);
  await expectPageShell(page);

  // Statut is the fourth column (Titre/Vendeur/Prix/Statut/Action).
  const soldRows = page.locator("tbody tr");
  const soldCount = await soldRows.count();
  expect(soldCount, "sold-filtered rows").toBeGreaterThanOrEqual(1);
  for (let index = 0; index < soldCount; index += 1) {
    await expect(soldRows.nth(index).locator("td").nth(3)).toHaveText("Vendue");
  }

  await gotoAdmin(page, "/admin/annonces?status=removed");
  const removedRows = page.locator("tbody tr");
  const removedCount = await removedRows.count();
  expect(removedCount, "removed-filtered rows").toBeGreaterThanOrEqual(1);
  for (let index = 0; index < removedCount; index += 1) {
    await expect(removedRows.nth(index).locator("td").nth(3)).toHaveText("Retirée");
  }

  expectNoPageProblems(problems);
});

test("admin annonces EXPIRED seeded listing shows the Retirer form", async ({ page }) => {
  const problems = watchPage(page);
  await loginAdmin(page);

  const expiredTitle = listingFixtureTitle("Machine à café", project());
  const row = await gotoRowAcrossPages(page, "/admin/annonces?status=expired", expiredTitle);
  await expect(row).toContainText(listingSellerName(project()));
  await expect(row.locator("td").nth(3)).toHaveText("Expirée");

  // Read-only presence pin: the seeded EXPIRED row is never submitted.
  const removeForm = formWithButton(row, "Retirer");
  await expect(removeForm).toBeVisible();
  await expect(removeForm.locator('input[name="reason"]')).toHaveCount(1);
  await expect(removeForm.getByLabel(/motif/i)).toBeVisible();
  await expectHiddenFormFields(removeForm, { idempotency: true });

  expectNoPageProblems(problems);
});

test("admin annonces SOLD and REMOVED seeded listings show no Retirer form", async ({ page }) => {
  const problems = watchPage(page);
  await loginAdmin(page);

  const soldTitle = listingFixtureTitle("Vélo de ville", project());
  const soldRow = await gotoRowAcrossPages(page, "/admin/annonces?status=sold", soldTitle);
  await expect(soldRow.locator("td").nth(3)).toHaveText("Vendue");
  await expect(soldRow.locator("td").nth(4)).toHaveText("—");
  await expect(soldRow.getByRole("button", { name: "Retirer", exact: true })).toHaveCount(0);
  await expect(soldRow.locator('input[name="reason"]')).toHaveCount(0);

  const removedTitle = listingFixtureTitle("Livre ancien", project());
  const removedRow = await gotoRowAcrossPages(page, "/admin/annonces?status=removed", removedTitle);
  await expect(removedRow.locator("td").nth(3)).toHaveText("Retirée");
  await expect(removedRow.locator("td").nth(4)).toHaveText("—");
  await expect(removedRow.getByRole("button", { name: "Retirer", exact: true })).toHaveCount(0);
  await expect(removedRow.locator('input[name="reason"]')).toHaveCount(0);

  expectNoPageProblems(problems);
});

test("admin annonces remove with a two-character reason shows the French motif error and keeps the listing Active", async ({
  browser,
  page,
}) => {
  const problems = watchPage(page);
  const title = `Annonce motif court ${randomUUID().slice(0, 8)}`;
  await createThrowawayListing(browser, title);

  await loginAdmin(page);
  const row = await gotoRowAcrossPages(page, "/admin/annonces", title, 3);
  await expect(row.locator("td").nth(3)).toHaveText("Active");

  const removeForm = formWithButton(row, "Retirer");
  await expect(removeForm.locator('input[name="reason"]')).toHaveCount(1);
  await removeForm.getByLabel(/motif/i).fill("ab");
  await removeForm.getByRole("button", { name: "Retirer", exact: true }).click();
  await expectPageShell(page);

  await expect(
    page.getByRole("alert").filter({ hasText: "Le motif est requis" }).first(),
  ).toBeVisible();
  await expect(
    page.locator("main").getByText("Le motif est requis (3 caractères minimum)."),
  ).toBeVisible();

  // The rejected submit re-renders page 1 only; re-find the throwaway by
  // navigation so the still-Active proof cannot race pagination.
  const stillActiveRow = await gotoRowAcrossPages(page, "/admin/annonces", title, 3);
  await expect(stillActiveRow.locator("td").nth(3)).toHaveText("Active");
  const retryForm = formWithButton(stillActiveRow, "Retirer");
  await expect(retryForm).toBeVisible();
  await expect(retryForm.locator('input[name="reason"]')).toHaveCount(1);

  // Cleanup: remove the throwaway properly with a valid reason.
  await retryForm.getByLabel(/motif/i).fill(`Retrait administration ${randomUUID().slice(0, 8)}`);
  await retryForm.getByRole("button", { name: "Retirer", exact: true }).click();
  await expectPageShell(page);
  await expect(page).toHaveURL(/\/admin\/annonces(?:[?#]|$)/);

  const removedRow = await gotoRowAcrossPages(page, "/admin/annonces", title, 3);
  await expect(removedRow).toContainText(/retirée/i);

  expectNoPageProblems(withoutExpectedHttpProblems(problems, [422]));
});

test("admin categories duplicate create with a seeded name shows the conflict alert and lists the seeded category once", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await gotoAdmin(page, "/admin/categories");

  const seededName = SEEDED_CATEGORY_NAMES[0];
  const createForm = formWithButton(page, "Créer la catégorie");
  await createForm.getByLabel("Nom", { exact: true }).fill(seededName);
  await createForm.getByRole("button", { name: "Créer la catégorie", exact: true }).click();
  await expectPageShell(page);
  await expect(page).toHaveURL(/\/admin\/categories(?:[?#]|$)/);

  await expect(
    page.getByRole("alert").filter({ hasText: "Une catégorie avec ce nom existe déjà." }).first(),
  ).toBeVisible();

  // Slug-scoped count: "electronique" is SEEDED_CATEGORY_NAMES[0]'s slug.
  const seededRows = page.locator("tbody tr").filter({ hasText: "electronique" });
  await expect(seededRows).toHaveCount(1);
  await expect(seededRows.first()).toContainText(seededName);

  expectNoPageProblems(withoutExpectedHttpProblems(problems, [409]));
});

test("admin categories delete of an in-use seeded category is blocked with the French alert and stays listed", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await gotoAdmin(page, "/admin/categories");

  // "Maison" (slug "maison") is the seeded home listing's category and is
  // referenced by many seeded listings, so the delete must be a no-op.
  const maisonRow = page.locator("tbody tr").filter({ hasText: "maison" }).first();
  await expect(maisonRow).toBeVisible();
  await expect(maisonRow).toContainText("Maison");
  await maisonRow.getByRole("button", { name: "Supprimer", exact: true }).click();
  await expectPageShell(page);
  // The blocked delete re-renders in place at the POST URL (no redirect).
  await expect(page).toHaveURL(/\/admin\/categories(?:\/[^/]+\/supprimer)?(?:[?#]|$)/);

  await expect(
    page
      .getByRole("alert")
      .filter({
        hasText: "Cette catégorie est utilisée par des annonces et ne peut pas être supprimée.",
      })
      .first(),
  ).toBeVisible();

  const stillListed = page.locator("tbody tr").filter({ hasText: "maison" });
  await expect(stillListed).toHaveCount(1);
  await expect(stillListed.first()).toContainText("Maison");

  expectNoPageProblems(withoutExpectedHttpProblems(problems, [409]));
});

test("admin annonces and categories fit 390 px without horizontal overflow", async ({ page }) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await page.setViewportSize({ width: 390, height: 844 });

  await gotoAdmin(page, "/admin/annonces");
  await expectNoHorizontalOverflow(page, "/admin/annonces");

  await gotoAdmin(page, "/admin/categories");
  await expectNoHorizontalOverflow(page, "/admin/categories");

  expectNoPageProblems(problems);
});

// M10-05 admin orders & disputes contract (manager-pinned gaps; TASKS.md
// M10-05: order list/filter/detail/cancel, dispute list/detail/resolve,
// confirmation dialogs; src/views/admin.tsx AdminOrdersPage /
// AdminOrderDetailPage / AdminDisputesPage; src/http/pages/admin.pages.tsx
// renderOrders + commandes/litiges handlers; src/services/order.service.ts
// listAdmin/AdminOrderListQuery):
// - Already covered above and NOT re-pinned here: seeded orders list with
//   buyer/seller/total/status (:590), admin detail + cancel of a FUNDED
//   throwaway -> "Annulée" (:611, click step adapted below for the dialog),
//   seeded litiges list linking to /litiges/:id (:699), and every
//   refund/release/split resolve flow in disputes-reviews.spec.ts (manager:
//   dialogs scope to order cancel ONLY; resolve stays instant by design).
// - Service q semantics (order.service.ts listAdmin): q is a case-insensitive
//   LIKE substring over order id, listing title, and buyer/seller name or
//   e-mail. The filter pins therefore search by a seeded listing title.
//   Status values are the lowercase OrderStatusLabel codes; badge labels are
//   ORDER_STATUS_LABELS in src/views/orders.tsx (funded "Séquestre", shipped
//   "Expédiée", delivered "Livrée", disputed "Litige", refunded "Remboursée",
//   completed "Terminée", split "Partagée", cancelled "Annulée").
// - The orders filter form is currently ABSENT (renderOrders passes no
//   q/status and AdminOrdersPage renders no form), so the form, q-drive,
//   status-drive and q-pagination-preserve pins below are RED. Pagination
//   preserve is pinned through q only: on the fresh seeded harness
//   q="Commande" matches 64 orders (> PAGE_SIZE 20, API probe total 64),
//   while no single status exceeds 20 seeded rows (funded 16, refunded 2;
//   completed 16 by the server.ts scenario count), so a status-filtered
//   second page is not deterministically reachable and is not pinned.
// - Both `.table-wrap`s (commandes, litiges) currently lack tabindex, so the
//   populated pins are RED. The commandes empty state IS reachable via
//   ?page=999 ("Aucune commande trouvée.") and is pinned; the litiges empty
//   state is NOT reachable (handler fixes page=1/limit=20 over 16 seeded
//   disputes — API probe GET /api/v1/disputes total 16), so litiges is
//   pinned populated only and the fix must be unconditional on the wrap.
// - Disputes pagination is deliberately NOT pinned: the fresh-seed total is
//   16 (<= 20; 8 dispute-bearing scenarios per project in server.ts), so
//   /admin/litiges page 2 is unreachable deterministically. Disputes created
//   dynamically by other specs during a full-suite run could pass 20
//   transiently, but never deterministically before this list is read.
// - Cancel dialog (manager-pinned text): the cancel submit button carries
//   data-confirm="Annuler cette commande ? Le montant séquestré sera
//   remboursé à l'acheteur."; confirm-dialog.js intercepts the submit,
//   shows dialog.confirm-dialog with that text, and its "Confirmer" posts
//   while its "Annuler" posts nothing. The :611 cancel test above is the
//   manager-authorized adaptation: only its click step now asserts the
//   attribute, opens the dialog, and clicks "Confirmer"; every final
//   assertion there keeps its previous strength.
// - Cancel validation: the annuler handler calls requireReason(reason, 1,
//   200), so an empty Motif (native required bypassed via novalidate,
//   existing pattern) renders the French "Le motif est requis." alert at
//   HTTP 422 and mutates nothing. Once data-confirm lands, the intercepted
//   empty submit must be confirmed in the dialog to reach that server error.

test("admin commandes and litiges table-wraps are keyboard-focusable when populated and when commandes is empty", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);

  await gotoAdmin(page, "/admin/commandes");
  const ordersWrap = page.locator(".table-wrap").first();
  await expect(ordersWrap).toBeVisible();
  await expect(ordersWrap).toHaveAttribute("tabindex", "0");
  await ordersWrap.focus();
  await expect(ordersWrap).toBeFocused();

  await gotoAdmin(page, "/admin/commandes?page=999");
  await expect(page.locator("main").getByText("Aucune commande trouvée.").first()).toBeVisible();
  const emptyOrdersWrap = page.locator(".table-wrap").first();
  await expect(emptyOrdersWrap).toBeVisible();
  await expect(emptyOrdersWrap).toHaveAttribute("tabindex", "0");
  await emptyOrdersWrap.focus();
  await expect(emptyOrdersWrap).toBeFocused();

  await gotoAdmin(page, "/admin/litiges");
  await expect(page.locator("tbody tr").first()).toBeVisible();
  const disputesWrap = page.locator(".table-wrap").first();
  await expect(disputesWrap).toBeVisible();
  await expect(disputesWrap).toHaveAttribute("tabindex", "0");
  await disputesWrap.focus();
  await expect(disputesWrap).toBeFocused();

  expectNoPageProblems(problems);
});

test("admin commandes renders the Rechercher and Statut filter form with Tous plus the eight French status labels", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await gotoAdmin(page, "/admin/commandes");

  const search = page.getByLabel("Rechercher", { exact: true });
  await expect(search).toBeVisible();
  await expect(search).toHaveAttribute("name", "q");
  const filterForm = search.locator("xpath=ancestor::form[1]");
  await expect(filterForm).toHaveAttribute("method", "get");
  await expect(filterForm).toHaveAttribute("action", "/admin/commandes");
  await expect(filterForm.locator('button[type="submit"]')).toBeVisible();

  const statusSelect = page.getByLabel("Statut", { exact: true });
  await expect(statusSelect).toBeVisible();
  await expect(statusSelect).toHaveAttribute("name", "status");
  const optionTexts = (await statusSelect.locator("option").allTextContents()).map((text) =>
    text.trim(),
  );
  expect(optionTexts).toHaveLength(9);
  expect(optionTexts).toEqual(
    expect.arrayContaining([
      "Tous",
      "Séquestre",
      "Expédiée",
      "Livrée",
      "Litige",
      "Remboursée",
      "Terminée",
      "Partagée",
      "Annulée",
    ]),
  );
  const optionValues = await statusSelect.evaluate((element) =>
    [...element.options].map((option) => option.value),
  );
  expect(new Set(optionValues)).toEqual(
    new Set([
      "",
      "funded",
      "shipped",
      "delivered",
      "disputed",
      "refunded",
      "completed",
      "split",
      "cancelled",
    ]),
  );

  expectNoPageProblems(problems);
});

test("admin commandes q search via the filter form shows the matching seeded order and excludes another seeded title", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await gotoAdmin(page, "/admin/commandes");

  const fundedTitle = orderListingTitle("badge-funded", project());
  const shippedTitle = orderListingTitle("badge-shipped", project());

  const search = page.getByLabel("Rechercher", { exact: true });
  await expect(search).toBeVisible();
  await search.fill(fundedTitle);
  const filterForm = search.locator("xpath=ancestor::form[1]");
  await filterForm.locator('button[type="submit"]').first().click();
  await expectPageShell(page);
  expect(new URL(page.url()).searchParams.get("q")).toBe(fundedTitle);
  // The rendered form reflects the applied search term.
  await expect(page.getByLabel("Rechercher", { exact: true })).toHaveValue(fundedTitle);

  const rows = page.locator("tbody tr");
  const rowCount = await rows.count();
  expect(rowCount, "q-filtered rows").toBeGreaterThanOrEqual(1);
  await expect(rows.filter({ hasText: fundedTitle }).first()).toBeVisible();
  await expect(rows.filter({ hasText: shippedTitle })).toHaveCount(0);

  expectNoPageProblems(problems);
});

test("admin commandes Statut filter Remboursée via the select and via status=refunded shows only Remboursée rows", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await gotoAdmin(page, "/admin/commandes");

  const statusSelect = page.getByLabel("Statut", { exact: true });
  await expect(statusSelect).toBeVisible();
  await statusSelect.selectOption({ label: "Remboursée" });
  const filterForm = statusSelect.locator("xpath=ancestor::form[1]");
  await filterForm.locator('button[type="submit"]').first().click();
  await expectPageShell(page);
  expect(new URL(page.url()).searchParams.get("status")).toBe("refunded");
  await expect(page.getByLabel("Statut", { exact: true })).toHaveValue("refunded");

  // Statut is the sixth column (Référence/Titre/Acheteur/Vendeur/Total/Statut/Action).
  const assertOnlyRefunded = async () => {
    const rows = page.locator("tbody tr");
    const rowCount = await rows.count();
    expect(rowCount, "refunded-filtered rows").toBeGreaterThanOrEqual(1);
    for (let index = 0; index < rowCount; index += 1) {
      await expect(rows.nth(index).locator("td").nth(5)).toHaveText("Remboursée");
    }
  };
  await assertOnlyRefunded();

  await gotoAdmin(page, "/admin/commandes?status=refunded");
  await expect(page.getByLabel("Statut", { exact: true })).toHaveValue("refunded");
  await assertOnlyRefunded();

  expectNoPageProblems(problems);
});

test("admin commandes pagination links preserve the q filter across pages", async ({ page }) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  // q matches the listing title: every seeded order title starts with
  // "Commande", so this filtered result exceeds PAGE_SIZE=20 deterministically.
  await gotoAdmin(page, "/admin/commandes?q=Commande");
  await expect(page.getByLabel("Rechercher", { exact: true })).toHaveValue("Commande");

  const pageOneRows = page.locator("tbody tr");
  await expect(pageOneRows).toHaveCount(20);
  const rowIdentity = async (row: Locator): Promise<string> =>
    `${(await row.locator("td").nth(0).textContent()) ?? ""}|${(await row.locator("td").nth(1).textContent()) ?? ""}`;
  const pageOneRefs: string[] = [];
  for (let index = 0; index < 20; index += 1) {
    pageOneRefs.push(await rowIdentity(pageOneRows.nth(index)));
  }

  const next = page.getByRole("link", { name: /suivant/i }).first();
  await expect(next).toBeVisible();
  const nextHref = await next.getAttribute("href");
  expect(nextHref).toContain("q=Commande");
  expect(new URL(nextHref ?? "", E2E_BASE_URL).searchParams.get("page")).toBe("2");

  await next.click();
  await expectPageShell(page);
  expect(new URL(page.url()).searchParams.get("q")).toBe("Commande");
  expect(new URL(page.url()).searchParams.get("page")).toBe("2");

  const pageTwoRows = page.locator("tbody tr");
  const pageTwoCount = await pageTwoRows.count();
  expect(pageTwoCount, "page 2 rows").toBeGreaterThanOrEqual(1);
  const pageTwoRefs: string[] = [];
  for (let index = 0; index < pageTwoCount; index += 1) {
    pageTwoRefs.push(await rowIdentity(pageTwoRows.nth(index)));
  }
  expect(pageTwoRefs.filter((ref) => pageOneRefs.includes(ref))).toEqual([]);

  const previous = page.getByRole("link", { name: /précédent/i }).first();
  await expect(previous).toBeVisible();
  expect(await previous.getAttribute("href")).toContain("q=Commande");

  expectNoPageProblems(problems);
});

test("admin commandes cancel dialog dismiss keeps a fresh FUNDED throwaway order funded", async ({
  browser,
  page,
}) => {
  test.setTimeout(180_000);
  const problems = watchPage(page);
  const title = `Commande administration confirmation refusée ${randomUUID().slice(0, 8)}`;
  await createFundedThrowawayOrderForAdmin(browser, page, title);

  await gotoAdmin(page, "/admin/commandes");
  const row = await gotoRowAcrossPages(page, "/admin/commandes", title, 3);
  await expect(row.locator("td").nth(5)).toHaveText("Séquestre");

  const cancelForm = formWithButton(row, "Annuler");
  const cancelButton = cancelForm.getByRole("button", { name: "Annuler", exact: true });
  await expect(cancelButton).toHaveAttribute(
    "data-confirm",
    "Annuler cette commande ? Le montant séquestré sera remboursé à l'acheteur.",
  );
  await cancelForm.getByLabel(/motif/i).fill(`Annulation refusée ${randomUUID().slice(0, 8)}`);
  await cancelButton.click();

  const dialog = page.locator("dialog.confirm-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(
    "Annuler cette commande ? Le montant séquestré sera remboursé à l'acheteur.",
  );
  await dialog.getByRole("button", { name: "Annuler", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/\/admin\/commandes(?:[?#]|$)/);
  await expectPageShell(page);

  const stillFundedRow = await gotoRowAcrossPages(page, "/admin/commandes", title, 3);
  await expect(stillFundedRow.locator("td").nth(5)).toHaveText("Séquestre");
  await expect(formWithButton(stillFundedRow, "Annuler")).toBeVisible();

  expectNoPageProblems(problems);
});

test("admin commandes cancel with an empty Motif shows the French motif alert and keeps the order funded", async ({
  browser,
  page,
}) => {
  test.setTimeout(180_000);
  const problems = watchPage(page);
  const title = `Commande administration motif vide ${randomUUID().slice(0, 8)}`;
  await createFundedThrowawayOrderForAdmin(browser, page, title);

  await gotoAdmin(page, "/admin/commandes");
  const row = await gotoRowAcrossPages(page, "/admin/commandes", title, 3);
  await expect(row.locator("td").nth(5)).toHaveText("Séquestre");

  const cancelForm = formWithButton(row, "Annuler");
  // Bypass native required so the server-side French error is exercised.
  await cancelForm.evaluate((element) => {
    element.setAttribute("novalidate", "");
  });
  await cancelForm.getByRole("button", { name: "Annuler", exact: true }).click();

  // With data-confirm the empty submit is intercepted first; confirming in
  // the dialog is what reaches the handler's requireReason(1, 200) error.
  const dialog = page.locator("dialog.confirm-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(
    "Annuler cette commande ? Le montant séquestré sera remboursé à l'acheteur.",
  );
  await dialog.getByRole("button", { name: "Confirmer", exact: true }).click();

  await expectPageShell(page);
  await expect(
    page.getByRole("alert").filter({ hasText: "Le motif est requis." }).first(),
  ).toBeVisible();
  await expect(
    page.locator("main").getByText("Le motif est requis.", { exact: true }),
  ).toBeVisible();

  const stillFundedRow = await gotoRowAcrossPages(page, "/admin/commandes", title, 3);
  await expect(stillFundedRow.locator("td").nth(5)).toHaveText("Séquestre");
  await expect(formWithButton(stillFundedRow, "Annuler")).toBeVisible();

  expectNoPageProblems(withoutExpectedHttpProblems(problems, [422]));
});

test("admin commandes, order detail, and litiges fit 390 px without horizontal overflow", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await page.setViewportSize({ width: 390, height: 844 });

  await gotoAdmin(page, "/admin/commandes");
  await expectNoHorizontalOverflow(page, "/admin/commandes");

  const detailPath = `/admin/commandes/${orderFixtureId("badge-funded", project())}`;
  await gotoAdmin(page, detailPath);
  await expect(page.locator("main").getByText("Séquestre", { exact: true }).first()).toBeVisible();
  await expectNoHorizontalOverflow(page, detailPath);

  await gotoAdmin(page, "/admin/litiges");
  await expectNoHorizontalOverflow(page, "/admin/litiges");

  expectNoPageProblems(problems);
});

// M10-06 admin ledger, audit & outbox contract (manager-pinned gaps; TASKS.md
// M10-06; src/views/admin.tsx AdminLedgerPage/AdminLedgerDetailPage/
// AdminEmailsPage/AdminAuditPage; src/http/pages/admin.pages.tsx
// registre/emails/audit handlers; admin-ledger.service.ts /
// admin-logs.service.ts filter semantics):
// - Already covered above, NOT re-pinned: the balanced-transaction alert
//   ("Transaction équilibrée" + 1 000,00 MAD + entry rows in "admin registre
//   shows accounts, filters transactions, and details a balanced
//   transaction"), the emails token-link + Suivant pagination, the audit
//   action filter loop (every row USER_SUSPENDED + suspension reason), and
//   the anon/non-admin matrix on every admin route.
// - All five `.table-wrap`s (registre accounts, registre transactions,
//   ledger-detail entries, emails, audit) currently LACK tabindex, so the
//   populated pins below are RED. Empty-state wraps are pinned where
//   reachable: transactions via ?page=999, emails via ?page=999, audit via
//   ?action=zzz-no-match. The accounts empty state ("Aucun compte.") is
//   unreachable on the shared DB (handler serves page 1 over 136 seeded
//   accounts — API probe GET /api/v1/admin/ledger/accounts total 136), so
//   accounts is pinned populated only; the fix must be unconditional on
//   each wrap so empty renders inherit it.
// - Accounts pagination is the genuine functional gap: the registre
//   handler hardcodes listAccounts({page: 1}) and renders no accounts nav.
//   Manager-pinned behavior: the accounts section paginates independently
//   via its own query param while transactions keep ?page= and ?type=, and
//   each pagination's links preserve the other params. Tester-chosen param
//   name: `accounts_page` (buildHref hardcodes "page", so the frontend must
//   generalize it; the name is pinned here for frontend/tester agreement).
//   Fresh-seed total 136 (> PAGE_SIZE 20, only grows during a run) makes
//   page 2 deterministically reachable; row identity excludes the balance
//   cell so concurrent postings cannot flake the disjointness proof.
// - The Type filter pin extends the earlier one (which asserted only that
//   WELCOME_BONUS_MAD appears somewhere): the select is driven by its French
//   label, every transaction row must show that type, and the select must
//   reflect the applied value. Fresh-seed per-type totals (API probe,
//   ?type=...&limit=1): WELCOME_BONUS_MAD 52, BUY_AM 52, OFFER_HOLD 32,
//   ESCROW_RELEASE 2, and zero for the other 13 types. Every zero type is
//   produced by an existing spec flow (wallet topup/sell, listing
//   create/material-edit/remove, offer create/withdraw/accept/counter,
//   Buy Now, order cancel, dispute refund/split), so a zero-row-type empty
//   pin would be execution-order dependent on the shared DB; the
//   transactions empty state is therefore pinned via ?page=999 instead.
// - Unknown transaction: the detail handler already maps NOT_FOUND to the
//   French 404 error page ("Transaction introuvable") — pinned as a green
//   regression at HTTP 404.
// - Audit entity/actor filters: no pin existed (only action). The seeded
//   badge-funded order id (orderFixtureId) carries exactly one
//   ORDER_FUNDED audit row on a fresh seed, read-only here. The actor pin
//   suspends a fresh in-spec user as admin so actor=<admin id> rows exist
//   deterministically; the admin id is read from the utilisateurs row link
//   href (pure UI, no API call).
// - Mirrored outbox row: registerAndVerify completes verification, which
//   fires the EMAIL_VERIFICATION notification and its mirrored outbox row
//   (subject "Adresse e-mail vérifiée", token_link null). That row is
//   found by the fresh e-mail + subject pair, so parallel registrations
//   cannot confuse it with the token-issuance row for the same address.

async function expectFocusableTableWrap(wrap: Locator): Promise<void> {
  await expect(wrap).toBeVisible();
  await expect(wrap).toHaveAttribute("tabindex", "0");
  await wrap.focus();
  await expect(wrap).toBeFocused();
}

async function ledgerAdminSection(page: Page, headingName: string): Promise<Locator> {
  const heading = page
    .locator("main")
    .getByRole("heading", { name: headingName, exact: true })
    .first();
  await expect(heading).toBeVisible();
  const section = heading.locator("xpath=ancestor::section[1]");
  if ((await section.count()) > 0) {
    return section;
  }
  return page.locator("main");
}

async function accountRowIdentities(section: Locator): Promise<string[]> {
  return section.locator("tbody tr").evaluateAll((rows) =>
    rows.map((row) =>
      [...row.querySelectorAll("td")]
        .slice(0, 3)
        .map((cell) => cell.textContent?.trim() ?? "")
        .join("|"),
    ),
  );
}

test("admin registre, ledger-detail, emails, and audit table-wraps are keyboard-focusable when populated", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await gotoAdmin(page, "/admin/registre");

  const accountsSection = await ledgerAdminSection(page, "Comptes");
  await expectFocusableTableWrap(accountsSection.locator(".table-wrap").first());

  const transactionsSection = await ledgerAdminSection(page, "Transactions");
  await expectFocusableTableWrap(transactionsSection.locator(".table-wrap").first());

  const detailLink = transactionsSection.locator('a[href^="/admin/registre/"]').first();
  await expect(detailLink).toBeVisible();
  await detailLink.click();
  await expect(page).toHaveURL(/\/admin\/registre\/[^/]+(?:[?#]|$)/);
  await expectPageShell(page);
  await expect(
    page
      .locator("main")
      .getByText(/Transaction équilibrée/i)
      .first(),
  ).toBeVisible();
  await expectFocusableTableWrap(page.locator(".table-wrap").first());

  await gotoAdmin(page, "/admin/emails");
  await expectFocusableTableWrap(page.locator(".table-wrap").first());

  await gotoAdmin(page, "/admin/audit");
  await expectFocusableTableWrap(page.locator(".table-wrap").first());

  expectNoPageProblems(problems);
});

test("admin registre accounts paginate independently of transactions via accounts_page, preserving the Type filter", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await gotoAdmin(page, "/admin/registre?type=WELCOME_BONUS_MAD");

  const accountsSection = await ledgerAdminSection(page, "Comptes");
  const pageOneIdentities = await accountRowIdentities(accountsSection);
  expect(pageOneIdentities, "accounts page 1 rows").toHaveLength(20);

  const accountsNext = accountsSection.getByRole("link", { name: /suivant/i }).first();
  await expect(accountsNext).toBeVisible();
  const accountsNextHref = new URL((await accountsNext.getAttribute("href")) ?? "", E2E_BASE_URL)
    .searchParams;
  expect(accountsNextHref.get("accounts_page")).toBe("2");
  expect(accountsNextHref.get("type")).toBe("WELCOME_BONUS_MAD");

  await accountsNext.click();
  await expectPageShell(page);
  expect(new URL(page.url()).searchParams.get("accounts_page")).toBe("2");
  expect(new URL(page.url()).searchParams.get("type")).toBe("WELCOME_BONUS_MAD");
  await expect(page.getByLabel("Type", { exact: true })).toHaveValue("WELCOME_BONUS_MAD");

  const pageTwoIdentities = await accountRowIdentities(await ledgerAdminSection(page, "Comptes"));
  expect(pageTwoIdentities, "accounts page 2 rows").toHaveLength(20);
  expect(pageTwoIdentities.filter((identity) => pageOneIdentities.includes(identity))).toEqual([]);

  // Reciprocal direction: the transactions Suivant href keeps the applied
  // type filter and the independent accounts page.
  const transactionsSection = await ledgerAdminSection(page, "Transactions");
  const transactionsNext = transactionsSection.getByRole("link", { name: /suivant/i }).first();
  await expect(transactionsNext).toBeVisible();
  const transactionsNextParams = new URL(
    (await transactionsNext.getAttribute("href")) ?? "",
    E2E_BASE_URL,
  ).searchParams;
  expect(transactionsNextParams.get("page")).toBe("2");
  expect(transactionsNextParams.get("accounts_page")).toBe("2");
  expect(transactionsNextParams.get("type")).toBe("WELCOME_BONUS_MAD");

  expectNoPageProblems(problems);
});

test("admin registre Type filter driven by its French label shows only WELCOME_BONUS_MAD rows and reflects the selection", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await gotoAdmin(page, "/admin/registre");

  const typeSelect = page.getByLabel("Type", { exact: true });
  await expect(typeSelect).toBeVisible();
  await typeSelect.selectOption({ label: "Bonus de bienvenue (MAD)" });
  const filterForm = typeSelect.locator("xpath=ancestor::form[1]");
  await filterForm.locator('button[type="submit"]').first().click();
  await expect(page).toHaveURL(/type=WELCOME_BONUS_MAD/);
  await expectPageShell(page);
  await expect(page.getByLabel("Type", { exact: true })).toHaveValue("WELCOME_BONUS_MAD");

  // Type is the first column (Type/Date/Description/Détail).
  const transactionsSection = await ledgerAdminSection(page, "Transactions");
  const rows = transactionsSection.locator("tbody tr");
  const rowCount = await rows.count();
  expect(rowCount, "type-filtered transaction rows").toBeGreaterThanOrEqual(1);
  for (let index = 0; index < rowCount; index += 1) {
    await expect(rows.nth(index).locator("td").nth(0)).toHaveText("WELCOME_BONUS_MAD");
  }

  expectNoPageProblems(problems);
});

test("admin registre, emails, and audit empty states render their French copy with keyboard-focusable wraps", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);

  await gotoAdmin(page, "/admin/registre?page=999");
  await expect(page.locator("main").getByText("Aucune transaction.").first()).toBeVisible();
  const transactionsSection = await ledgerAdminSection(page, "Transactions");
  await expectFocusableTableWrap(transactionsSection.locator(".table-wrap").first());

  await gotoAdmin(page, "/admin/emails?page=999");
  await expect(page.locator("main").getByText("Aucun e-mail.").first()).toBeVisible();
  await expectFocusableTableWrap(page.locator(".table-wrap").first());

  await gotoAdmin(page, "/admin/audit?action=zzz-no-match");
  await expect(
    page.locator("main").getByText("Aucun enregistrement d'audit.").first(),
  ).toBeVisible();
  await expectFocusableTableWrap(page.locator(".table-wrap").first());

  expectNoPageProblems(problems);
});

test("admin registre unknown transaction id renders the French 404 error page", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);

  const response = await page.goto(`/admin/registre/${randomUUID()}`);
  expect(response?.status()).toBe(404);
  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { level: 1, name: "Transaction introuvable" }),
  ).toBeVisible();
  await expect(page.locator("main").getByText("Cette transaction n'existe pas.")).toBeVisible();
  await expect(page.locator("main").getByText(/INTERNAL_ERROR|stack/i)).toHaveCount(0);

  expectNoPageProblems(withoutExpectedHttpProblems(problems, [404]));
});

test("admin audit entity_type and entity_id form filters narrow to the seeded funded order", async ({
  page,
}) => {
  const problems = watchPage(page);
  const seededOrderId = orderFixtureId("badge-funded", project());
  await loginAdmin(page);
  await gotoAdmin(page, "/admin/audit");

  const entityTypeInput = page.locator('input[name="entity_type"]').first();
  const entityIdInput = page.locator('input[name="entity_id"]').first();
  await expect(entityTypeInput).toBeVisible();
  await expect(entityIdInput).toBeVisible();
  await entityTypeInput.fill("ORDER");
  await entityIdInput.fill(seededOrderId);
  const filterForm = entityTypeInput.locator("xpath=ancestor::form[1]");
  await filterForm.locator('button[type="submit"]').first().click();
  await expectPageShell(page);
  expect(new URL(page.url()).searchParams.get("entity_type")).toBe("ORDER");
  expect(new URL(page.url()).searchParams.get("entity_id")).toBe(seededOrderId);
  await expect(page.locator('input[name="entity_type"]')).toHaveValue("ORDER");
  await expect(page.locator('input[name="entity_id"]')).toHaveValue(seededOrderId);

  // Entité is the fourth column (Date/Acteur/Action/Entité/Détail).
  const rows = page.locator("tbody tr");
  const rowCount = await rows.count();
  expect(rowCount, "entity-filtered audit rows").toBeGreaterThanOrEqual(1);
  for (let index = 0; index < rowCount; index += 1) {
    await expect(rows.nth(index).locator("td").nth(3)).toHaveText(`ORDER · ${seededOrderId}`);
  }

  expectNoPageProblems(problems);
});

test("admin audit actor filter narrows to the admin actor after an in-spec suspension", async ({
  browser,
  page,
}) => {
  test.setTimeout(120_000);
  const userContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const userPage = await userContext.newPage();
  const userProblems = watchPage(userPage);
  const adminProblems = watchPage(page);

  const registration: Registration = {
    name: "Utilisateur Audit Acteur",
    email: uniqueEmail("audit-acteur"),
  };
  const reason = `Suspension audit acteur ${randomUUID().slice(0, 8)}`;

  try {
    await registerAndVerify(userPage, registration);

    await loginAdmin(page);

    // The admin's own id, read from the utilisateurs row link (UI only).
    await gotoAdmin(page, `/admin/utilisateurs?q=${encodeURIComponent(E2E_ADMIN_EMAIL)}`);
    const adminRow = page.getByRole("row").filter({ hasText: E2E_ADMIN_EMAIL }).first();
    await expect(adminRow).toBeVisible();
    const adminHref = await adminRow
      .locator('a[href^="/admin/utilisateurs/"]')
      .first()
      .getAttribute("href");
    const adminId = (adminHref ?? "").replace("/admin/utilisateurs/", "");
    expect(adminId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

    await gotoUserDetailByEmail(page, registration.email);
    const suspendForm = formWithButton(page, "Suspendre");
    await suspendForm.getByLabel(/motif/i).fill(reason);
    await suspendForm.getByRole("button", { name: "Suspendre", exact: true }).click();
    await expectPageShell(page);
    await expect(page.locator("main").getByText("Suspendu", { exact: true }).first()).toBeVisible();

    await gotoAdmin(page, `/admin/audit?actor=${adminId}&action=USER_SUSPENDED`);
    await expect(page.locator('input[name="actor"]')).toHaveValue(adminId);
    await expect(page.locator('input[name="action"]')).toHaveValue("USER_SUSPENDED");

    // Acteur is the second column, Action the third (Date/Acteur/Action/...).
    const rows = page.locator("tbody tr");
    const rowCount = await rows.count();
    expect(rowCount, "actor-filtered audit rows").toBeGreaterThanOrEqual(1);
    for (let index = 0; index < rowCount; index += 1) {
      await expect(rows.nth(index).locator("td").nth(1)).toHaveText(adminId);
      await expect(rows.nth(index).locator("td").nth(2)).toHaveText("USER_SUSPENDED");
    }
    await expect(page.locator("main").getByText(reason).first()).toBeVisible();

    expectNoPageProblems(adminProblems);
    expectNoPageProblems(userProblems);
  } finally {
    await userContext.close();
  }
});

test("admin emails mirrored notification row shows the dash in the Lien cell and no link", async ({
  browser,
  page,
}) => {
  test.setTimeout(120_000);
  const userContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const userPage = await userContext.newPage();
  const userProblems = watchPage(userPage);
  const adminProblems = watchPage(page);

  const registration: Registration = {
    name: "Utilisateur Miroir",
    email: uniqueEmail("miroir-email"),
  };

  try {
    // Verification fires the EMAIL_VERIFICATION notification; its mirrored
    // outbox row carries subject "Adresse e-mail vérifiée" and no token link.
    await registerAndVerify(userPage, registration);

    await loginAdmin(page);
    let mirroredRow: Locator | null = null;
    for (let pageNumber = 1; pageNumber <= 3 && mirroredRow === null; pageNumber += 1) {
      await gotoAdmin(
        page,
        pageNumber === 1 ? "/admin/emails" : `/admin/emails?page=${pageNumber}`,
      );
      const candidate = page
        .getByRole("row")
        .filter({ hasText: registration.email })
        .filter({ hasText: "Adresse e-mail vérifiée" })
        .first();
      if ((await candidate.count()) > 0) {
        mirroredRow = candidate;
      }
    }
    expect(mirroredRow, "mirrored verification row for the fresh user").not.toBeNull();
    const row = mirroredRow as Locator;
    await expect(row.locator("td").nth(0)).toHaveText(registration.email);
    await expect(row.locator("td").nth(1)).toHaveText("Adresse e-mail vérifiée");
    // Lien is the fourth column (Destinataire/Sujet/Date/Lien).
    await expect(row.locator("td").nth(3)).toHaveText("—");
    await expect(row.getByRole("link")).toHaveCount(0);

    expectNoPageProblems(adminProblems);
    expectNoPageProblems(userProblems);
  } finally {
    await userContext.close();
  }
});

test("admin registre, a transaction detail, emails, and audit fit 390 px without horizontal overflow", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await page.setViewportSize({ width: 390, height: 844 });

  await gotoAdmin(page, "/admin/registre");
  await expectNoHorizontalOverflow(page, "/admin/registre");

  const transactionsSection = await ledgerAdminSection(page, "Transactions");
  const detailLink = transactionsSection.locator('a[href^="/admin/registre/"]').first();
  await expect(detailLink).toBeVisible();
  await detailLink.click();
  await expect(page).toHaveURL(/\/admin\/registre\/[^/]+(?:[?#]|$)/);
  await expectPageShell(page);
  await expectNoHorizontalOverflow(page, "/admin/registre/:id (detail)");

  await gotoAdmin(page, "/admin/emails");
  await expectNoHorizontalOverflow(page, "/admin/emails");

  await gotoAdmin(page, "/admin/audit");
  await expectNoHorizontalOverflow(page, "/admin/audit");

  expectNoPageProblems(problems);
});
