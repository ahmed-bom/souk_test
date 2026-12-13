import { expect, test } from "@playwright/test";
import {
  E2E_ADMIN_EMAIL,
  E2E_ADMIN_PASSWORD,
  E2E_LISTING_PRICE_DROP_ID,
  E2E_WALLET_FLOW_CHROMIUM_EMAIL,
  E2E_WALLET_FLOW_MOBILE_EMAIL,
  E2E_WALLET_PASSWORD,
} from "./env.js";
import { expectNoPageProblems, expectPageShell, login, watchPage } from "./support.js";

// M8-10 client JavaScript contract:
// - External modules only (app.js + one module per concern), no inline scripts.
// - Wallet fee preview updates live; success toast dismisses itself after 6 s.
// - Listing expiry countdown is rendered by JS from the SSR fallback text.
// - Demo clock element is present with the simulated timestamp.
// - Demo reset is guarded by a native confirm dialog (cancel path only here;
//   the reset itself is API-covered because it would wipe the shared server).

test("wallet fee preview updates live and the success toast dismisses itself", async ({
  page,
}, testInfo) => {
  const problems = watchPage(page);
  const email =
    testInfo.project.name === "mobile"
      ? E2E_WALLET_FLOW_MOBILE_EMAIL
      : E2E_WALLET_FLOW_CHROMIUM_EMAIL;
  await login(page, email, E2E_WALLET_PASSWORD);
  await page.goto("/portefeuille");
  await expectPageShell(page);

  const topup = page.locator("form").filter({ has: page.getByLabel("Montant (MAD)").first() });
  await topup.getByLabel("Montant (MAD)").first().fill("1000");
  await topup.getByRole("button", { name: "Ajouter des MAD de démonstration" }).click();
  const toast = page.locator(".toast");
  await expect(toast).toBeVisible();
  await expect(toast).toBeHidden({ timeout: 10_000 });

  await page.getByLabel("Montant (MAD)").nth(1).fill("500");
  await expect(page.getByText(/Vous recevrez 499,00 AM \(frais : 1 AM\)\./)).toBeVisible();

  expectNoPageProblems(problems);
});

test("listing expiry countdown and demo clock are enhanced by JS", async ({ page }) => {
  const problems = watchPage(page);

  await page.goto(`/annonces/${E2E_LISTING_PRICE_DROP_ID}`);
  await expectPageShell(page);
  await expect(page.locator("[data-countdown]")).toContainText(/Expire dans/);

  await page.goto("/");
  await expect(page.locator("[data-demo-clock]")).toBeVisible();
  await expect(page.locator("[data-demo-clock]")).toContainText(/\d{4}/);

  expectNoPageProblems(problems);
});

test("demo reset asks for confirmation in a native dialog", async ({ page }) => {
  const problems = watchPage(page);
  await login(page, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD);
  await page.goto("/admin/demo");
  await expectPageShell(page);

  await page.getByRole("button", { name: /Réinitialiser la démo/ }).click();
  const dialog = page.locator("dialog.confirm-dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Annuler" }).click();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/\/admin\/demo$/);

  expectNoPageProblems(problems);
});
