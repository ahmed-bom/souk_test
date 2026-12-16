import { randomUUID } from "node:crypto";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD, E2E_USER_PASSWORD } from "./env.js";
import { expectPageShell, login, registerAndVerify, uniqueEmail } from "./support.js";

async function tabTo(page: Page, target: Locator): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await target.and(page.locator(":focus")).count()) > 0) {
      return;
    }
    await page.keyboard.press("Tab");
  }
  throw new Error("Could not reach the target with the keyboard");
}

test("invalid registration renders a French password error linked to the field", async ({
  page,
}) => {
  const email = uniqueEmail("validation");

  await page.goto("/inscription");
  await expectPageShell(page);
  await page.getByLabel("Nom", { exact: true }).fill("Validation Test");
  await page.getByLabel("Adresse e-mail").fill(email);
  await page.getByLabel("Mot de passe").fill("SansChiffre");
  await page.getByRole("button", { name: "Créer un compte" }).click();

  await expectPageShell(page);
  const password = page.locator('input[name="password"]');
  await expect(password).toHaveAttribute("aria-invalid", "true");

  const describedBy = await password.getAttribute("aria-describedby");
  if (describedBy === null || describedBy.trim() === "") {
    throw new Error("The password input has no aria-describedby");
  }
  const errorId = describedBy.split(/\s+/)[0];
  if (errorId === undefined) {
    throw new Error(`Invalid aria-describedby value: ${describedBy}`);
  }

  const error = page.locator(`[id="${errorId}"]`);
  await expect(error).toBeVisible();
  await expect(error).toHaveText(/mot de passe|chiffre|caractère|invalide/i);
});

test("invalid credentials render a generic French error", async ({ page }) => {
  const unknownEmail = uniqueEmail("inconnu");

  await page.goto("/connexion");
  await expectPageShell(page);
  await page.getByLabel("Adresse e-mail").fill(E2E_ADMIN_EMAIL);
  await page.getByLabel("Mot de passe").fill("MauvaisMotDePasse1");
  await page.getByRole("button", { name: "Se connecter" }).click();

  const firstError = page.getByText(/incorrect|invalide/i).first();
  await expect(firstError).toBeVisible();
  await expect(firstError).not.toContainText(E2E_ADMIN_EMAIL);

  await page.getByLabel("Adresse e-mail").fill(unknownEmail);
  await page.getByLabel("Mot de passe").fill("MauvaisMotDePasse1");
  await page.getByRole("button", { name: "Se connecter" }).click();

  const secondError = page.getByText(/incorrect|invalide/i).first();
  await expect(secondError).toBeVisible();
  await expect(secondError).not.toContainText(unknownEmail);
});

test("sign in with the keyboard only and land on the admin queue", async ({ page }) => {
  await page.goto("/connexion");
  await expectPageShell(page);

  await tabTo(page, page.locator('input[name="email"]'));
  await page.keyboard.type(E2E_ADMIN_EMAIL);
  await tabTo(page, page.locator('input[name="password"]'));
  await page.keyboard.type(E2E_ADMIN_PASSWORD);
  await tabTo(page, page.getByRole("button", { name: "Se connecter" }));
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL(/\/admin\/kyc(?:[?#]|$)/);
  await expectPageShell(page);
});

test("anonymous visitors are redirected from protected pages to login", async ({ page }) => {
  await page.goto("/kyc");
  await expect(page).toHaveURL(/\/connexion(?:[?#]|$)/);
  await expectPageShell(page);

  await page.goto("/admin/kyc");
  await expect(page).toHaveURL(/\/connexion(?:[?#]|$)/);

  // UX-02: /compte joins the protected set (status+location pin lives in
  // ux-header.spec.ts; this keeps the redirect-list pin at equal strength).
  await page.goto("/compte");
  await expect(page).toHaveURL(/\/connexion(?:[?#]|$)/);
  await expectPageShell(page);
});

test("a signed-in non-admin gets a 403 on the admin KYC queue", async ({ page }) => {
  const registration = { name: "Nadia Non Admin", email: uniqueEmail("non-admin") };
  await registerAndVerify(page, registration);

  const response = await page.goto("/admin/kyc");
  expect(response?.status()).toBe(403);
  await expect(
    page.getByText(/403|accès|autoris|interdit|refus|droits|permis/i).first(),
  ).toBeVisible();

  await page.context().clearCookies();
  await login(page, registration.email, E2E_USER_PASSWORD);
  await expect(page).toHaveURL(/\/kyc(?:[?#]|$)/);
  await expectPageShell(page);
});

test("an invalid verification token shows a French error", async ({ page }) => {
  await page.goto(`/verifier?token=invalide-${randomUUID()}`);
  await expectPageShell(page);
  await page.getByRole("button", { name: "Vérifier mon adresse" }).click();
  await expectPageShell(page);
  await expect(page.getByText(/invalide|expiré/i).first()).toBeVisible();
});

test("forgot password always shows a generic French message", async ({ page }) => {
  await page.goto("/mot-de-passe-oublie");
  await expectPageShell(page);
  await page.getByLabel("Adresse e-mail").fill(uniqueEmail("inconnu"));
  await page.getByRole("button", { name: "Envoyer le lien" }).click();
  await expectPageShell(page);
  await expect(page.getByText(/envoy|adress|si un compte/i).first()).toBeVisible();
});

test("an invalid reset token shows a French error", async ({ page }) => {
  await page.goto(`/reinitialiser?token=invalide-${randomUUID()}`);
  await expectPageShell(page);
  await page.getByLabel("Mot de passe").fill("NouveauMot1");
  await page.getByRole("button", { name: "Réinitialiser le mot de passe" }).click();
  await expectPageShell(page);
  await expect(page.getByText(/invalide|expiré/i).first()).toBeVisible();
});
