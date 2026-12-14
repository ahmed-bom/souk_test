import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  E2E_BASE_URL,
  E2E_WALLET_EMPTY_EMAIL,
  E2E_WALLET_FLOW_CHROMIUM_EMAIL,
  E2E_WALLET_FLOW_MOBILE_EMAIL,
  E2E_WALLET_HISTORY_CHROMIUM_EMAIL,
  E2E_WALLET_HISTORY_MOBILE_EMAIL,
  E2E_WALLET_NOJS_CHROMIUM_EMAIL,
  E2E_WALLET_NOJS_MOBILE_EMAIL,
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
// - M9-01 pins the remaining wallet acceptance: the empty transaction state,
//   transaction rows (date/description/signed amount) after top-up/buy/sell,
//   the sell insufficient-funds error, the sell fee preview (buy preview is
//   pinned in client-js.spec.ts), and the full flow with JavaScript disabled.
//   Mutating M9-01 flows use their own per-project seeded accounts (env.ts)
//   so they cannot race the shared flow/empty accounts above.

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

function historyEmail(projectName: string): string {
  return projectName === "mobile"
    ? E2E_WALLET_HISTORY_MOBILE_EMAIL
    : E2E_WALLET_HISTORY_CHROMIUM_EMAIL;
}

function noJsEmail(projectName: string): string {
  return projectName === "mobile" ? E2E_WALLET_NOJS_MOBILE_EMAIL : E2E_WALLET_NOJS_CHROMIUM_EMAIL;
}

const FRENCH_MONTHS =
  "janvier|février|mars|avril|mai|juin|juillet|août|septembre|octobre|novembre|décembre";

/**
 * Assert one wallet transaction row carries a French date-time, the exact
 * description, and the exact signed amount. Rows are matched by description
 * plus amount because one conversion posts two user rows (MAD and AM).
 */
async function expectTransactionRow(
  page: Page,
  description: string,
  signedAmount: RegExp,
): Promise<void> {
  const row = page
    .getByRole("table")
    .getByRole("row")
    .filter({ hasText: description })
    .filter({ hasText: signedAmount });
  await expect(row).toHaveCount(1);
  const cells = row.getByRole("cell");
  await expect(cells).toHaveCount(3);
  await expect(cells.nth(0)).toContainText(new RegExp(`\\d{1,2}.*(${FRENCH_MONTHS}).*\\d{4}`));
  await expect(cells.nth(0)).toContainText(/\d{1,2}:\d{2}/);
  await expect(cells.nth(1)).toHaveText(description);
  // Anchor only the amount cell: an anchored pattern cannot match a whole row.
  await expect(cells.nth(2)).toHaveText(new RegExp(`^${signedAmount.source}$`));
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

test("empty wallet shows the empty transaction state under the table headings", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAndOpenWallet(page, E2E_WALLET_EMPTY_EMAIL);

  await expect(page.getByRole("heading", { name: "Transactions récentes" })).toBeVisible();
  await expect(page.getByText(/0 transactions au total\./)).toBeVisible();

  const table = page.getByRole("table");
  for (const heading of ["Date", "Description", "Montant"]) {
    await expect(table.getByRole("columnheader", { name: heading })).toBeVisible();
  }

  await expect(table.locator("tbody tr")).toHaveCount(1);
  await expect(table.locator("tbody tr td")).toHaveText("Aucune transaction pour le moment.");
  await expect(table.locator("tbody tr td.empty-state")).toBeVisible();

  expectNoPageProblems(problems);
});

test("selling AM from a zero balance shows the French insufficient-funds error and keeps balances", async ({
  page,
}) => {
  await loginAndOpenWallet(page, E2E_WALLET_EMPTY_EMAIL);

  const sell = formWithButton(page, "Vendre des AM");
  await sell.getByLabel("Montant (AM)").fill("100");
  await sell.getByRole("button", { name: "Vendre des AM" }).click();

  await expect(page.getByRole("alert")).toContainText(/solde insuffisant/i);
  await expect(page.locator(".toast")).toHaveCount(0);
  await expect(page.getByText(/0,00\s*MAD/i).first()).toBeVisible();
  await expect(page.getByText(/0,00\s*AM/i).first()).toBeVisible();
  await expect(page.getByText("Aucune transaction pour le moment.")).toBeVisible();
});

test("sell fee preview shows MAD credited after the 1 AM fee and amounts at or below the fee are refused", async ({
  page,
}) => {
  await loginAndOpenWallet(page, E2E_WALLET_EMPTY_EMAIL);

  const sell = formWithButton(page, "Vendre des AM");
  const sellPreview = sell.locator('[data-wallet-preview="sell"]');
  await expect(sellPreview).toBeHidden();
  await sell.getByLabel("Montant (AM)").fill("100");
  await expect(sellPreview).toBeVisible();
  await expect(sellPreview).toHaveText("Vous recevrez 99,00 MAD (frais : 1 AM).");

  await sell.getByLabel("Montant (AM)").fill("1");
  await expect(sellPreview).toHaveText("Montant insuffisant pour couvrir les frais de 1 AM.");

  const buy = formWithButton(page, "Acheter des AM");
  const buyPreview = buy.locator('[data-wallet-preview="buy"]');
  await buy.getByLabel("Montant (MAD)").fill("1");
  await expect(buyPreview).toHaveText("Montant insuffisant pour couvrir les frais de 1 AM.");
});

test("wallet transactions table lists top-up, purchase and sale rows with date, description and signed amount", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAndOpenWallet(page, historyEmail(test.info().project.name));
  await expect(page.getByText("Aucune transaction pour le moment.")).toBeVisible();

  const topup = formWithButton(page, "Ajouter des MAD de démonstration");
  await topup.getByLabel("Montant (MAD)").fill("300");
  await topup.getByRole("button", { name: "Ajouter des MAD de démonstration" }).click();
  await expect(page.getByRole("status").filter({ hasText: /Rechargement effectué/ })).toBeVisible();
  await expectTransactionRow(page, "Rechargement de démonstration", /\+ 300,00 MAD/);
  await expect(page.getByText(/1 transaction au total\./)).toBeVisible();

  const buy = formWithButton(page, "Acheter des AM");
  await buy.getByLabel("Montant (MAD)").fill("200");
  await buy.getByRole("button", { name: "Acheter des AM" }).click();
  await expect(page.getByRole("status").filter({ hasText: /Achat effectué/ })).toBeVisible();
  await expectTransactionRow(page, "Achat d'AM", /- 200,00 MAD/);
  await expectTransactionRow(page, "Achat d'AM", /\+ 199,00 AM/);

  const sell = formWithButton(page, "Vendre des AM");
  await sell.getByLabel("Montant (AM)").fill("50");
  await sell.getByRole("button", { name: "Vendre des AM" }).click();
  await expect(page.getByRole("status").filter({ hasText: /Vente effectuée/ })).toBeVisible();
  await expectTransactionRow(page, "Vente d'AM", /- 50,00 AM/);
  await expectTransactionRow(page, "Vente d'AM", /\+ 49,00 MAD/);

  await expect(page.getByText(/5 transactions au total\./)).toBeVisible();
  await expect(page.getByRole("table").locator("tbody tr")).toHaveCount(5);
  await expect(page.getByText("Aucune transaction pour le moment.")).toHaveCount(0);
  await expect(page.getByText(/149,00\s*MAD/i).first()).toBeVisible();
  await expect(page.getByText(/149,00\s*AM/i).first()).toBeVisible();

  expectNoPageProblems(problems);
});

test("wallet top-up, AM purchase and AM sale work with JavaScript disabled", async ({
  browser,
}) => {
  const context = await browser.newContext({ baseURL: E2E_BASE_URL, javaScriptEnabled: false });
  const page = await context.newPage();
  const problems = watchPage(page);
  try {
    await loginAndOpenWallet(page, noJsEmail(test.info().project.name));

    // Server-rendered fee notes stay; the live previews never appear without JS.
    await expect(page.getByText("Frais de conversion : 1 AM.").first()).toBeVisible();
    await expect(page.locator('[data-wallet-preview="buy"]')).toBeHidden();
    await expect(page.locator('[data-wallet-preview="sell"]')).toBeHidden();

    const topup = formWithButton(page, "Ajouter des MAD de démonstration");
    await topup.getByLabel("Montant (MAD)").fill("250");
    await topup.getByRole("button", { name: "Ajouter des MAD de démonstration" }).click();
    await expect(
      page.getByRole("status").filter({ hasText: "Rechargement effectué : 250,00 MAD crédités." }),
    ).toBeVisible();

    const buy = formWithButton(page, "Acheter des AM");
    await buy.getByLabel("Montant (MAD)").fill("100");
    await buy.getByRole("button", { name: "Acheter des AM" }).click();
    await expect(
      page
        .getByRole("status")
        .filter({ hasText: "Achat effectué : 99,00 AM crédités, frais 1,00 AM." }),
    ).toBeVisible();

    const sell = formWithButton(page, "Vendre des AM");
    await sell.getByLabel("Montant (AM)").fill("50");
    await sell.getByRole("button", { name: "Vendre des AM" }).click();
    await expect(
      page
        .getByRole("status")
        .filter({ hasText: "Vente effectuée : 49,00 MAD crédités, frais 1,00 AM." }),
    ).toBeVisible();

    await expect(page.getByText(/199,00\s*MAD/i).first()).toBeVisible();
    await expect(page.getByText(/49,00\s*AM/i).first()).toBeVisible();

    expectNoPageProblems(problems);
  } finally {
    await context.close();
  }
});
