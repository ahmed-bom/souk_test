import { randomUUID } from "node:crypto";
import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  E2E_BASE_URL,
  E2E_LISTING_INSUFFICIENT_EMAIL,
  E2E_LISTING_NON_KYC_EMAIL,
  E2E_LISTING_PASSWORD,
  LISTING_IMAGE_PATH,
  listingFixtureId,
  listingFixtureTitle,
  listingSellerEmail,
} from "./env.js";
import { expectNoPageProblems, expectPageShell, login, watchPage } from "./support.js";

// M4-09 seller listing pages contract:
// - Anonymous visitors are redirected; non-KYC sellers see a French verification notice
//   with no form or table; KYC sellers get the publish link and the full listing table.
// - The create form pins every French label, the 2,00 AM preview, CSRF and idempotency
//   fields, success, validation, insufficient funds, and the no-JavaScript flow.
// - The edit form is prefilled, charges 2,00 AM only for material edits, keeps title-only
//   edits free, and protects the last image.
// - Pause, resume, and removal (2,00 AM or 10,00 AM with a pending offer) work from the
//   seller table and confirmation page.
// - All pages keep the shared shell, have no console/network failures, and do not overflow
//   at 390 px.

const CREATE_FIELD_LABELS = [
  "Titre",
  "Description",
  "Catégorie",
  "État",
  "Ville",
  "Prix demandé (AM)",
  "Offre minimum (AM)",
  "Frais de livraison (AM)",
  "Durée",
] as const;

function projectName(): string {
  return test.info().project.name;
}

function formWithButton(page: Page, buttonName: string): Locator {
  return page.locator("form").filter({ has: page.getByRole("button", { name: buttonName }) });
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

function control(root: Page | Locator, name: string): Locator {
  return root
    .getByRole("button", { name, exact: true })
    .or(root.getByRole("link", { name, exact: true }));
}

function listingRow(page: Page, title: string): Locator {
  return page.getByRole("row").filter({ hasText: title });
}

async function loginAndGo(page: Page, email: string, path: string): Promise<void> {
  await login(page, email, E2E_LISTING_PASSWORD);
  await page.goto(path);
  await expectPageShell(page);
}

async function firstAvailableFixture(
  page: Page,
  titles: readonly string[],
  actionName: string,
): Promise<{ title: string; row: Locator } | null> {
  for (const title of titles) {
    const row = listingRow(page, title).first();
    if ((await row.count()) === 0) {
      continue;
    }
    const action = control(row, actionName).first();
    if ((await action.count()) > 0 && (await action.isVisible())) {
      return { title, row };
    }
  }
  return null;
}

async function expectNoHorizontalOverflow(page: Page, path: string): Promise<void> {
  const overflow = (await page.evaluate(
    "document.documentElement.scrollWidth - document.documentElement.clientWidth",
  )) as number;
  expect(overflow, `horizontal overflow on ${path}`).toBeLessThanOrEqual(1);
}

const VALIDATION_MESSAGE_PATTERN =
  /titre|caract|invalide|requis|données|erreur|correct|minimum|maximum|entre/i;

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

async function fillCreateForm(page: Page, title: string): Promise<void> {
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

async function confirmRemoval(page: Page, feeAm: "2,00" | "10,00"): Promise<string> {
  const feePattern = new RegExp(`Frais de retrait\\s*:\\s*${feeAm.replace(",", "\\,")}\\s*AM`, "i");
  await expect(page.getByText(feePattern).first()).toBeVisible();
  await expect(page.getByText("Confirmer le retrait", { exact: true }).first()).toBeVisible();

  await control(page, "Confirmer le retrait").first().click();
  await expectPageShell(page);
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: /retir|supprim|effectu/i })
      .first(),
  ).toBeVisible();
  return page.url();
}

test("anonymous visitors are redirected from the seller area to login", async ({ page }) => {
  await page.goto("/vendre");
  await expect(page).toHaveURL(/\/connexion(?:[?#]|$)/);
  await expectPageShell(page);

  await page.goto("/vendre/annonces");
  await expect(page).toHaveURL(/\/connexion(?:[?#]|$)/);
  await expectPageShell(page);

  await page.goto("/vendre/annonces/nouvelle");
  await expect(page).toHaveURL(/\/connexion(?:[?#]|$)/);
});

test("a non-KYC seller sees a French verification notice and no publish form or table", async ({
  page,
}) => {
  await login(page, E2E_LISTING_NON_KYC_EMAIL, E2E_LISTING_PASSWORD);

  for (const path of ["/vendre", "/vendre/annonces"]) {
    await page.goto(path);
    await expectPageShell(page);
    await expect(page.getByText(/vérification d['’]identité.*requise/i).first()).toBeVisible();
    await expect(page.locator('main a[href^="/kyc"]').first()).toBeVisible();
    await expect(page.getByRole("link", { name: /publier une annonce/i })).toHaveCount(0);
    await expect(page.getByRole("table")).toHaveCount(0);
  }
});

test("KYC seller sees the publish link and the listing table with French statuses", async ({
  page,
}) => {
  const project = projectName();
  const problems = watchPage(page);
  await loginAndGo(page, listingSellerEmail(project), "/vendre");

  for (const path of ["/vendre", "/vendre/annonces"]) {
    await page.goto(path);
    await expectPageShell(page);
    const publish = page.getByRole("link", { name: "Publier une annonce", exact: true }).first();
    await expect(publish).toBeVisible();
    await expect(publish).toHaveAttribute("href", "/vendre/annonces/nouvelle");
    await expect(page.getByRole("table").first()).toBeVisible();

    const active = listingRow(page, listingFixtureTitle("Table de salon", project)).first();
    await expect(active).toBeVisible();
    await expect(active).toContainText(/Active/);
    await expect(active).toContainText(/500,00\s*AM/);
    await expect(page.getByRole("columnheader", { name: /offres?/i }).first()).toBeVisible();
    await expect(active).toContainText(/\b2\b/);
    await expect(control(active, "Modifier").first()).toBeVisible();
    await expect(control(active, "Mettre en pause").first()).toBeVisible();
    await expect(control(active, "Retirer").first()).toBeVisible();

    const paused = listingRow(page, listingFixtureTitle("Fauteuil en rotin", project)).first();
    await expect(paused).toContainText(/En pause/);
    await expect(control(paused, "Reprendre").first()).toBeVisible();

    await expect(
      listingRow(page, listingFixtureTitle("Vélo de ville", project)).first(),
    ).toContainText(/Vendue/);
    await expect(
      listingRow(page, listingFixtureTitle("Machine à café", project)).first(),
    ).toContainText(/Expirée/);
    await expect(
      listingRow(page, listingFixtureTitle("Livre ancien", project)).first(),
    ).toContainText(/Retirée/);
  }

  expectNoPageProblems(problems);
});

test("pause then resume a listing from the seller table", async ({ page }) => {
  const project = projectName();
  const problems = watchPage(page);
  await loginAndGo(page, listingSellerEmail(project), "/vendre/annonces");

  const titles = [1, 2, 3].map((index) =>
    listingFixtureTitle(`Objet à mettre en pause ${index}`, project),
  );
  const target = await firstAvailableFixture(page, titles, "Mettre en pause");
  if (target === null) {
    throw new Error("No active pause fixture available on the seller table");
  }

  await control(target.row, "Mettre en pause").first().click();
  await expectPageShell(page);
  const pausedRow = listingRow(page, target.title).first();
  await expect(pausedRow).toContainText(/En pause/);
  await expect(control(pausedRow, "Reprendre").first()).toBeVisible();

  await control(pausedRow, "Reprendre").first().click();
  await expectPageShell(page);
  const activeRow = listingRow(page, target.title).first();
  await expect(activeRow).toContainText(/Active/);
  await expect(control(activeRow, "Mettre en pause").first()).toBeVisible();

  expectNoPageProblems(problems);
});

test("create form pins labels, fee preview, hidden fields, and publishes a listing", async ({
  page,
}) => {
  const project = projectName();
  const problems = watchPage(page);
  await loginAndGo(page, listingSellerEmail(project), "/vendre/annonces/nouvelle");

  for (const label of CREATE_FIELD_LABELS) {
    await expect(page.getByLabel(label, { exact: true }).first()).toBeVisible();
  }
  await expect(
    page.getByLabel("Activer la baisse de prix automatique", { exact: true }),
  ).toBeVisible();
  const imagesInput = page.getByLabel("Images", { exact: true }).first();
  await expect(imagesInput).toBeVisible();
  expect(await imagesInput.getAttribute("multiple")).not.toBeNull();
  await expect(page.getByText(/Frais de publication\s*:\s*2,00\s*AM/i).first()).toBeVisible();

  const form = formWithButton(page, "Publier l'annonce");
  await expectHiddenFormFields(form);

  const title = `Table publiée ${randomUUID().slice(0, 8)} — ${project}`;
  await fillCreateForm(page, title);
  await page.getByRole("button", { name: "Publier l'annonce", exact: true }).click();
  await expectPageShell(page);

  await page.goto("/vendre/annonces");
  await expectPageShell(page);
  const row = listingRow(page, title).first();
  await expect(row).toBeVisible();
  await expect(row).toContainText(/Active/);
  await expect(row).toContainText(/400,00\s*AM/);

  expectNoPageProblems(problems);
});

test("create with an invalid title shows a French error and creates nothing", async ({ page }) => {
  const project = projectName();
  const title = `Ab1${randomUUID().slice(0, 1)}`;
  await loginAndGo(page, listingSellerEmail(project), "/vendre/annonces/nouvelle");

  await fillCreateForm(page, title);
  await page.getByRole("button", { name: "Publier l'annonce", exact: true }).click();
  await expectPageShell(page);
  await expectFrenchValidationError(page);

  await page.goto("/vendre/annonces");
  await expectPageShell(page);
  await expect(page.getByRole("row").filter({ hasText: title })).toHaveCount(0);
});

test("create with insufficient AM shows a French error and creates nothing", async ({ page }) => {
  const project = projectName();
  const title = `Sans AM ${randomUUID().slice(0, 8)} — ${project}`;
  await loginAndGo(page, E2E_LISTING_INSUFFICIENT_EMAIL, "/vendre/annonces/nouvelle");

  await fillCreateForm(page, title);
  await page.getByRole("button", { name: "Publier l'annonce", exact: true }).click();
  await expectPageShell(page);
  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: /solde insuffisant/i })
      .first(),
  ).toBeVisible();

  await page.goto("/vendre/annonces");
  await expectPageShell(page);
  await expect(page.getByRole("row").filter({ hasText: title })).toHaveCount(0);
});

test("create flow works with JavaScript disabled", async ({ browser }) => {
  const project = projectName();
  const context = await browser.newContext({
    baseURL: E2E_BASE_URL,
    javaScriptEnabled: false,
  });
  const page = await context.newPage();
  const problems = watchPage(page);

  try {
    await login(page, listingSellerEmail(project), E2E_LISTING_PASSWORD);
    await page.goto("/vendre/annonces/nouvelle");
    await expectPageShell(page);

    const title = `Annonce sans JS ${randomUUID().slice(0, 8)} — ${project}`;
    await fillCreateForm(page, title);
    await page.getByRole("button", { name: "Publier l'annonce", exact: true }).click();
    await expectPageShell(page);

    await page.goto("/vendre/annonces");
    await expectPageShell(page);
    const row = listingRow(page, title).first();
    await expect(row).toBeVisible();
    await expect(row).toContainText(/Active/);

    expectNoPageProblems(problems);
  } finally {
    await context.close();
  }
});

test("material ask edit is prefilled, shows the 2,00 AM fee and charges it once", async ({
  page,
}) => {
  const project = projectName();
  const title = listingFixtureTitle("Objet à modifier", project);
  const id = listingFixtureId("edit-material", project);
  const problems = watchPage(page);
  await loginAndGo(page, listingSellerEmail(project), `/vendre/annonces/${id}/modifier`);

  for (const label of CREATE_FIELD_LABELS) {
    await expect(page.getByLabel(label, { exact: true }).first()).toBeVisible();
  }
  await expect(page.getByLabel("Titre", { exact: true })).toHaveValue(title);
  await expect(page.getByLabel("Description", { exact: true })).not.toHaveValue("");
  await expect(page.getByText(/Frais.*2,00\s*AM|2,00\s*AM.*frais/i).first()).toBeVisible();

  const form = formWithButton(page, "Enregistrer les modifications");
  await expectHiddenFormFields(form);

  const askInput = page.getByLabel("Prix demandé (AM)", { exact: true });
  const currentAsk = Number((await askInput.inputValue()).replace(",", "."));
  expect(Number.isFinite(currentAsk)).toBe(true);
  const nextAsk = currentAsk + 10;
  await askInput.fill(String(nextAsk));
  await page.getByRole("button", { name: "Enregistrer les modifications", exact: true }).click();
  await expectPageShell(page);
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: /2,00\s*AM/ })
      .first(),
  ).toBeVisible();

  await page.goto("/vendre/annonces");
  await expectPageShell(page);
  const row = listingRow(page, title).first();
  await expect(row).toBeVisible();
  await expect(row).toContainText(new RegExp(`${nextAsk},00\\s*AM`));

  expectNoPageProblems(problems);
});

test("edit surfaces the service validation error instead of raising the minimum", async ({
  page,
}) => {
  const project = projectName();
  const id = listingFixtureId("edit-invalid-min", project);
  const title = listingFixtureTitle("Objet à revalider", project);
  const editPath = `/vendre/annonces/${id}/modifier`;
  await loginAndGo(page, listingSellerEmail(project), editPath);

  const askInput = page.getByLabel("Prix demandé (AM)", { exact: true });
  const minInput = page.getByLabel("Offre minimum (AM)", { exact: true });
  await expect(askInput).toHaveValue("500");
  await expect(minInput).toHaveValue("300");

  // Raise the ask so the floor becomes 400 AM, then keep the existing 300 AM minimum.
  await askInput.fill("800");
  await minInput.fill("300");
  await page.getByRole("button", { name: "Enregistrer les modifications", exact: true }).click();
  await expectPageShell(page);

  // The invalid minimum must be surfaced, not silently raised by the form.
  const alert = page.getByRole("alert").filter({ hasText: /minimum|offre|invalide|données|400/i });
  await expect(alert.first()).toBeVisible();

  await page.goto("/vendre/annonces");
  await expectPageShell(page);
  const row = listingRow(page, title).first();
  await expect(row).toBeVisible();
  await expect(row).toContainText(/Active/);
  await expect(row).toContainText(/500,00\s*AM/);
  await expect(row).not.toContainText(/800,00\s*AM/);

  await page.goto(editPath);
  await expectPageShell(page);
  await expect(page.getByLabel("Prix demandé (AM)", { exact: true })).toHaveValue("500");
  await expect(page.getByLabel("Offre minimum (AM)", { exact: true })).toHaveValue("300");
});

test("a title-only edit succeeds for free", async ({ page }) => {
  const project = projectName();
  const id = listingFixtureId("edit-free", project);
  const problems = watchPage(page);
  await loginAndGo(page, listingSellerEmail(project), `/vendre/annonces/${id}/modifier`);

  const form = formWithButton(page, "Enregistrer les modifications");
  await expectHiddenFormFields(form);

  const newTitle = listingFixtureTitle(`Objet renommé ${randomUUID().slice(0, 8)}`, project);
  await page.getByLabel("Titre", { exact: true }).fill(newTitle);
  await page.getByRole("button", { name: "Enregistrer les modifications", exact: true }).click();
  await expectPageShell(page);
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: /sans frais|0,00\s*AM/i })
      .first(),
  ).toBeVisible();

  await page.goto("/vendre/annonces");
  await expectPageShell(page);
  await expect(listingRow(page, newTitle).first()).toBeVisible();
  await expect(listingRow(page, newTitle).first()).toContainText(/Active/);

  expectNoPageProblems(problems);
});

test("edit shows current images with alt text, an add input, and per-image delete buttons", async ({
  page,
}) => {
  const project = projectName();
  const id = listingFixtureId("image-multi", project);
  const problems = watchPage(page);
  await loginAndGo(page, listingSellerEmail(project), `/vendre/annonces/${id}/modifier`);

  const images = page.locator('main img[src*="/media/listings/"]');
  const imageCount = await images.count();
  expect(imageCount).toBeGreaterThanOrEqual(2);
  const sources = new Set<string>();
  for (let index = 0; index < imageCount; index += 1) {
    const image = images.nth(index);
    const alt = await image.getAttribute("alt");
    expect(alt?.trim().length ?? 0).toBeGreaterThan(0);
    const src = await image.getAttribute("src");
    if (src !== null && src !== "") {
      sources.add(src);
    }
  }
  expect(sources.size).toBeGreaterThanOrEqual(2);

  const addImage = page.getByLabel("Ajouter une image", { exact: true }).first();
  await expect(addImage).toBeVisible();
  expect(await addImage.getAttribute("type")).toBe("file");
  await expect(page.getByRole("button", { name: "Supprimer", exact: true })).toHaveCount(2);

  expectNoPageProblems(problems);
});

test("the last image of a listing cannot be deleted", async ({ page }) => {
  const project = projectName();
  const id = listingFixtureId("image-single", project);
  const editPath = `/vendre/annonces/${id}/modifier`;
  await loginAndGo(page, listingSellerEmail(project), editPath);

  const deleteButton = page.getByRole("button", { name: "Supprimer", exact: true });
  await expect(deleteButton).toHaveCount(1);
  const button = deleteButton.first();
  const ariaDisabled = await button.getAttribute("aria-disabled");

  if ((await button.isDisabled()) || ariaDisabled === "true") {
    return;
  }

  await button.click();
  await expectPageShell(page);
  await expect(
    page.getByText(/dernière image|seule image|impossible|conflit|au moins une image/i).first(),
  ).toBeVisible();

  await page.goto(editPath);
  await expectPageShell(page);
  await expect(page.locator('main img[src*="/media/listings/"]').first()).toBeVisible();
});

test("removal without pending offers confirms the 2,00 AM fee", async ({ page }) => {
  const project = projectName();
  const problems = watchPage(page);
  await loginAndGo(page, listingSellerEmail(project), "/vendre/annonces");

  const titles = [1, 2, 3].map((index) =>
    listingFixtureTitle(`Objet à retirer sans offre ${index}`, project),
  );
  const target = await firstAvailableFixture(page, titles, "Retirer");
  if (target === null) {
    throw new Error("No removable listing without offers available on the seller table");
  }

  await control(target.row, "Retirer").first().click();
  await expectPageShell(page);
  await confirmRemoval(page, "2,00");

  await page.goto("/vendre/annonces");
  await expectPageShell(page);
  const removed = listingRow(page, target.title).first();
  if ((await removed.count()) > 0) {
    await expect(removed).toContainText(/Retirée/);
  }

  expectNoPageProblems(problems);
});

test("removal with a pending offer confirms the 10,00 AM fee", async ({ page }) => {
  const project = projectName();
  const problems = watchPage(page);
  await loginAndGo(page, listingSellerEmail(project), "/vendre/annonces");

  const titles = [1, 2, 3].map((index) =>
    listingFixtureTitle(`Objet à retirer avec offre ${index}`, project),
  );
  const target = await firstAvailableFixture(page, titles, "Retirer");
  if (target === null) {
    throw new Error("No removable listing with a pending offer available on the seller table");
  }

  await control(target.row, "Retirer").first().click();
  await expectPageShell(page);
  await confirmRemoval(page, "10,00");

  await page.goto("/vendre/annonces");
  await expectPageShell(page);
  const removed = listingRow(page, target.title).first();
  if ((await removed.count()) > 0) {
    await expect(removed).toContainText(/Retirée/);
  }

  expectNoPageProblems(problems);
});

test("seller pages have no horizontal overflow at 390 px", async ({ page }) => {
  const project = projectName();
  const problems = watchPage(page);
  await login(page, listingSellerEmail(project), E2E_LISTING_PASSWORD);
  await page.setViewportSize({ width: 390, height: 844 });

  const editPath = `/vendre/annonces/${listingFixtureId("edit-material", project)}/modifier`;
  for (const path of ["/vendre/annonces", "/vendre/annonces/nouvelle", editPath]) {
    await page.goto(path);
    await expectPageShell(page);
    await expectNoHorizontalOverflow(page, path);
  }
  await page.goto("/vendre/annonces/nouvelle");
  await expectPageShell(page);
  await expect(page.getByLabel("Titre", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Publier l'annonce", exact: true })).toBeVisible();

  await page.goto("/vendre/annonces");
  await expectPageShell(page);
  const previewRow = listingRow(
    page,
    listingFixtureTitle("Objet à prévisualiser", project),
  ).first();
  await expect(previewRow).toBeVisible();
  await control(previewRow, "Retirer").first().click();
  await expectPageShell(page);
  await expectNoHorizontalOverflow(page, "confirmation de retrait");

  expectNoPageProblems(problems);
});
