import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  E2E_WALLET_EMPTY_EMAIL,
  E2E_WALLET_FLOW_CHROMIUM_EMAIL,
  E2E_WALLET_FLOW_MOBILE_EMAIL,
  E2E_WALLET_NON_KYC_EMAIL,
  E2E_WALLET_PASSWORD,
} from "./env.js";
import { expectNoPageProblems, expectPageShell, login, watchPage } from "./support.js";

// M3-05 wallet page contract:
// - /portefeuille is KYC-only; anonymous -> /connexion and non-approved KYC sees a French
//   verification notice with a /kyc link and no money forms.
// - KYC page shows MAD/AM available, AM held, AM escrow, a fictional-money notice, and
//   server-rendered top-up/buy/sell forms with CSRF and idempotency hidden fields.
// - Exact conversion/fee/formatting and the French error messages are exercised end to end.
// - The mobile layout has no horizontal overflow and no console/network failures.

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

function flowEmail(projectName: string): string {
  return projectName === "mobile" ? E2E_WALLET_FLOW_MOBILE_EMAIL : E2E_WALLET_FLOW_CHROMIUM_EMAIL;
}

async function loginAndOpenWallet(page: Page, email: string): Promise<void> {
  await login(page, email, E2E_WALLET_PASSWORD);
  await expect(page).toHaveURL(/\/kyc(?:[?#]|$)/);
  await page.goto("/portefeuille");
  await expectPageShell(page);
}

test("anonymous /portefeuille redirects to login", async ({ page }) => {
  await page.goto("/portefeuille");
  await expect(page).toHaveURL(/\/connexion(?:[?#]|$)/);
  await expectPageShell(page);
});

test("non-KYC user sees a French verification notice and no wallet forms", async ({ page }) => {
  await loginAndOpenWallet(page, E2E_WALLET_NON_KYC_EMAIL);

  await expect(page.getByText(/vérification d['’]identité.*requise/i).first()).toBeVisible();
  await expect(page.locator('main a[href^="/kyc"]').first()).toBeVisible();

  await expect(page.getByRole("button", { name: "Ajouter des MAD de démonstration" })).toHaveCount(
    0,
  );
  await expect(page.getByRole("button", { name: "Acheter des AM" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Vendre des AM" })).toHaveCount(0);
});

test("KYC wallet shows balances, notices, presets, forms, CSRF and idempotency fields", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAndOpenWallet(page, E2E_WALLET_EMPTY_EMAIL);

  for (const label of ["MAD disponible", "AM disponible", "AM retenu", "AM en séquestre"]) {
    await expect(page.getByText(new RegExp(label, "i")).first()).toBeVisible();
  }
  await expect(page.getByText(/fictif|fictive|aucun paiement réel/i).first()).toBeVisible();

  for (const preset of [
    /^\s*100(?:,00)?(?:\s*MAD)?\s*$/i,
    /^\s*500(?:,00)?(?:\s*MAD)?\s*$/i,
    /^\s*1[.\s\u00a0\u202f]?000(?:,00)?(?:\s*MAD)?\s*$/i,
  ]) {
    await expect(page.getByText(preset).first()).toBeVisible();
  }

  const topup = formWithButton(page, "Ajouter des MAD de démonstration");
  const buy = formWithButton(page, "Acheter des AM");
  const sell = formWithButton(page, "Vendre des AM");

  await expect(topup.getByLabel("Montant (MAD)")).toBeVisible();
  await expect(buy.getByLabel("Montant (MAD)")).toBeVisible();
  await expect(sell.getByLabel("Montant (AM)")).toBeVisible();
  await expectHiddenFormFields(topup);
  await expectHiddenFormFields(buy);
  await expectHiddenFormFields(sell);

  await expect(
    page.getByText(/(frais.*1(?:[.,]00)?\s*AM|1(?:[.,]00)?\s*AM.*frais)/i).first(),
  ).toBeVisible();
  expectNoPageProblems(problems);
});

test("top up 1 000 MAD, buy 500 MAD, then sell 100 AM", async ({ page }) => {
  const problems = watchPage(page);
  await loginAndOpenWallet(page, flowEmail(test.info().project.name));

  const topup = formWithButton(page, "Ajouter des MAD de démonstration");
  await topup.getByLabel("Montant (MAD)").fill("1000");
  await topup.getByRole("button", { name: "Ajouter des MAD de démonstration" }).click();
  await expect(page.getByText(/1[.\s\u00a0\u202f]?000,00\s*MAD/i).first()).toBeVisible();
  await expect(page.getByText(/rechargement|dépôt/i).first()).toBeVisible();

  const buy = formWithButton(page, "Acheter des AM");
  await buy.getByLabel("Montant (MAD)").fill("500");
  await buy.getByRole("button", { name: "Acheter des AM" }).click();
  await expect(page.getByText(/499,00\s*AM/i).first()).toBeVisible();
  await expect(page.getByText(/500,00\s*MAD/i).first()).toBeVisible();

  const sell = formWithButton(page, "Vendre des AM");
  await sell.getByLabel("Montant (AM)").fill("100");
  await sell.getByRole("button", { name: "Vendre des AM" }).click();
  await expect(page.getByText(/599,00\s*MAD/i).first()).toBeVisible();
  await expect(page.getByText(/399,00\s*AM/i).first()).toBeVisible();

  expectNoPageProblems(problems);
});

test("buying from a zero balance shows the French insufficient-funds error", async ({ page }) => {
  await loginAndOpenWallet(page, E2E_WALLET_EMPTY_EMAIL);

  const buy = formWithButton(page, "Acheter des AM");
  await buy.getByLabel("Montant (MAD)").fill("100");
  await buy.getByRole("button", { name: "Acheter des AM" }).click();

  await expect(page.getByText(/solde insuffisant/i).first()).toBeVisible();
  await expect(page.getByText(/0,00\s*MAD/i).first()).toBeVisible();
  await expect(page.getByText(/0,00\s*AM/i).first()).toBeVisible();
});

test("top-up above the bound shows a French bounds error and keeps the balance", async ({
  page,
}) => {
  await loginAndOpenWallet(page, E2E_WALLET_EMPTY_EMAIL);

  const topup = formWithButton(page, "Ajouter des MAD de démonstration");
  await topup.getByLabel("Montant (MAD)").fill("10001");
  await topup.getByRole("button", { name: "Ajouter des MAD de démonstration" }).click();

  await expect(
    page
      .getByText(
        /montant.*(entre|maximum|invalide|dépasse|élevé)|données invalides|plafond|maximal/i,
      )
      .first(),
  ).toBeVisible();
  await expect(page.getByText(/0,00\s*MAD/i).first()).toBeVisible();
});

test("wallet page has no horizontal overflow and keeps the shared accessible shell", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAndOpenWallet(page, E2E_WALLET_EMPTY_EMAIL);

  const overflow = (await page.evaluate(
    "document.documentElement.scrollWidth - document.documentElement.clientWidth",
  )) as number;
  expect(overflow).toBeLessThanOrEqual(1);

  await expect(
    formWithButton(page, "Ajouter des MAD de démonstration").getByLabel("Montant (MAD)"),
  ).toBeVisible();
  await expect(formWithButton(page, "Acheter des AM").getByLabel("Montant (MAD)")).toBeVisible();
  await expect(formWithButton(page, "Vendre des AM").getByLabel("Montant (AM)")).toBeVisible();

  await expect(page.locator("h1")).toHaveCount(1);
  await expect(page.getByRole("link", { name: /contenu/i }).first()).toBeVisible();
  expectNoPageProblems(problems);
});
