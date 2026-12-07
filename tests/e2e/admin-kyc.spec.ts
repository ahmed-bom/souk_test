import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD, E2E_BASE_URL } from "./env.js";
import {
  escapeRegExp,
  expectNoPageProblems,
  expectPageShell,
  login,
  type Registration,
  registerAndVerify,
  submitKyc,
  uniqueEmail,
  watchPage,
} from "./support.js";

function queueRow(page: Page, values: string[]) {
  return page.getByRole("row", {
    name: new RegExp(values.map((value) => escapeRegExp(value)).join("|")),
  });
}

function userRow(page: Page, registration: Registration, idNumber: string) {
  // The display name is shared across projects, so only the e-mail and ID number
  // are safe row identifiers. The name is asserted as row content below.
  return queueRow(page, [registration.email, idNumber]);
}

test("admin approves a pending KYC submission and the user sees approved", async ({
  browser,
  page,
}) => {
  const userContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const userPage = await userContext.newPage();
  const userProblems = watchPage(userPage);
  const adminProblems = watchPage(page);

  const registration = { name: "Youssef Approbation", email: uniqueEmail("approbation") };
  const idNumber = `CIN-${randomUUID()}`;

  try {
    await registerAndVerify(userPage, registration);
    await submitKyc(userPage, { fullName: registration.name, idNumber });

    await login(page, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD);
    await expect(page).toHaveURL(/\/admin\/kyc(?:[?#]|$)/);
    await expectPageShell(page);

    const row = userRow(page, registration, idNumber);
    await expect(row).toBeVisible();
    await expect(row).toContainText(registration.name);
    await expect(row).toContainText(registration.email);
    await expect(row).toContainText(idNumber);
    await row.getByRole("link").first().click();

    await expect(page).toHaveURL(/\/admin\/kyc\/[^/]+(?:[?#]|$)/);
    await expectPageShell(page);
    await expect(page.getByText(registration.name).first()).toBeVisible();
    await expect(page.getByText(registration.email).first()).toBeVisible();
    await expect(page.getByText(idNumber).first()).toBeVisible();
    await expect(page.getByRole("link", { name: /document/i }).first()).toHaveAttribute(
      "href",
      /^\/api\/v1\/admin\/kyc\/[^/]+\/document$/,
    );

    await page.getByRole("button", { name: "Approuver" }).click();
    await expect(page).toHaveURL(/\/admin\/kyc(?:[?#]|$)/);

    await page.goto("/admin/kyc?statut=approved");
    await expectPageShell(page);
    const approvedRow = userRow(page, registration, idNumber);
    await expect(approvedRow).toBeVisible();
    await expect(approvedRow).toContainText(/approuvée/i);

    await page.goto("/admin/kyc?statut=pending");
    await expectPageShell(page);
    await expect(userRow(page, registration, idNumber)).toHaveCount(0);

    await userPage.goto("/kyc");
    await expectPageShell(userPage);
    await expect(userPage.getByText(/approuvée/i).first()).toBeVisible();

    expectNoPageProblems(adminProblems);
    expectNoPageProblems(userProblems);
  } finally {
    await userContext.close();
  }
});

test("admin rejection exposes the French reason to the user", async ({ browser, page }) => {
  const userContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const userPage = await userContext.newPage();
  const userProblems = watchPage(userPage);
  const adminProblems = watchPage(page);

  const registration = { name: "Salma Rejet", email: uniqueEmail("rejet") };
  const idNumber = `PASSPORT-${randomUUID().slice(0, 30)}`;
  const reason = "Document illisible, merci de renvoyer une photo nette.";

  try {
    await registerAndVerify(userPage, registration);
    await submitKyc(userPage, { fullName: registration.name, idNumber });

    await login(page, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD);
    await expect(page).toHaveURL(/\/admin\/kyc(?:[?#]|$)/);
    await expectPageShell(page);

    const row = userRow(page, registration, idNumber);
    await expect(row).toBeVisible();
    await expect(row).toContainText(registration.name);
    await expect(row).toContainText(registration.email);
    await expect(row).toContainText(idNumber);
    await row.getByRole("link").first().click();
    await expect(page).toHaveURL(/\/admin\/kyc\/[^/]+(?:[?#]|$)/);
    await expectPageShell(page);
    await expect(page.getByText(registration.name).first()).toBeVisible();
    await expect(page.getByText(registration.email).first()).toBeVisible();
    await expect(page.getByText(idNumber).first()).toBeVisible();

    await page.locator('[name="reason"]').fill(reason);
    await page.getByRole("button", { name: "Refuser" }).click();
    await expect(page).toHaveURL(/\/admin\/kyc(?:[?#]|$)/);

    await userPage.goto("/kyc");
    await expectPageShell(userPage);
    await expect(userPage.getByText(/refusée/i).first()).toBeVisible();
    await expect(userPage.getByText(reason).first()).toBeVisible();
    await expect(userPage.getByRole("button", { name: "Envoyer ma vérification" })).toBeVisible();

    expectNoPageProblems(adminProblems);
    expectNoPageProblems(userProblems);
  } finally {
    await userContext.close();
  }
});
