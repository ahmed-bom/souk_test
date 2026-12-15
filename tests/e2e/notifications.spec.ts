import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { E2E_DEMO_KARIM_EMAIL, E2E_DEMO_KARIM_PASSWORD, E2E_USER_PASSWORD } from "./env.js";
import {
  expectNoPageProblems,
  expectPageShell,
  login,
  openHeaderMenuIfNeeded,
  registerAndVerify,
  submitKyc,
  uniqueEmail,
  watchPage,
} from "./support.js";

// M7-10 notifications page contract (manager-pinned; PLAN.md §11.3 page map,
// §11.4 layout nav, docs/API.md §10):
// - GET /notifications (authenticated only): the caller's notifications
//   newest-first in French, each with title/body/date and a "Non lue" badge
//   on unread items. Per unread item a "Marquer comme lue" form POSTs to
//   /notifications/:id/lire; with at least one unread, a header form
//   "Tout marquer comme lues" POSTs to /notifications/tout-lire. Both 303
//   back to /notifications; forms work without JavaScript.
// - ?unread=true filters to unread items ("Aucune notification non lue"
//   when the filter is empty) behind the "Non lues uniquement" toggle and
//   the "Toutes les notifications" back-link.
// - Anonymous visitors redirect to /connexion; the header nav shows
//   "Notifications" (href /notifications) only when authenticated.
// Registering and verifying fires the EMAIL_VERIFICATION notification
// ("Adresse e-mail vérifiée"); submitting KYC fires KYC_SUBMITTED
// ("Vérification d'identité reçue"). Each test uses a fresh unique user, so
// the shared E2E server stays serial-safe with no clock manipulation.

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = (await page.evaluate(
    "document.documentElement.scrollWidth - document.documentElement.clientWidth",
  )) as number;
  expect(overflow, "horizontal overflow on /notifications").toBeLessThanOrEqual(1);
}

async function registerVerifyAndLogin(page: Page): Promise<{ name: string; email: string }> {
  const registration = { name: "Nadia Alertes", email: uniqueEmail("notif-page") };
  await registerAndVerify(page, registration);
  await login(page, registration.email, E2E_USER_PASSWORD);
  return registration;
}

test("verification notification lists unread, marks read, and filters to empty", async ({
  page,
}) => {
  const problems = watchPage(page);
  await registerVerifyAndLogin(page);

  await page.goto("/notifications");
  await expectPageShell(page);
  await expect(page.getByText("Adresse e-mail vérifiée")).toBeVisible();
  await expect(page.getByText(/Votre adresse e-mail a été vérifiée/)).toBeVisible();
  await expect(page.getByText("Non lue", { exact: true })).toHaveCount(1);

  await page
    .getByRole("button", { name: /Marquer comme lue/ })
    .first()
    .click();
  await expect(page).toHaveURL(/\/notifications(?:\?.*)?$/);
  await page.reload();
  await expect(page.getByText("Adresse e-mail vérifiée")).toBeVisible();
  await expect(page.getByText("Non lue", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Marquer comme lue/ })).toHaveCount(0);

  await page.getByRole("link", { name: "Non lues uniquement" }).click();
  await expect(page).toHaveURL(/\/notifications\?unread=true$/);
  await expect(page.getByText(/Aucune notification non lue/)).toBeVisible();

  await page.getByRole("link", { name: "Toutes les notifications" }).click();
  await expect(page).toHaveURL(/\/notifications(?:\?.*)?$/);
  await expect(page.getByText("Adresse e-mail vérifiée")).toBeVisible();
  await expect(page.getByText("Non lue", { exact: true })).toHaveCount(0);

  expectNoPageProblems(problems);
});

test("mark-all reads every unread notification and empties the filter", async ({ page }) => {
  const problems = watchPage(page);
  const registration = await registerVerifyAndLogin(page);
  await submitKyc(page, {
    fullName: registration.name,
    idNumber: `CIN-${randomUUID().slice(0, 8)}`,
  });

  await page.goto("/notifications");
  await expectPageShell(page);
  await expect(page.getByText("Adresse e-mail vérifiée")).toBeVisible();
  await expect(page.getByText("Vérification d'identité reçue")).toBeVisible();
  await expect(page.getByText("Non lue", { exact: true })).toHaveCount(2);

  await page.getByRole("button", { name: /Tout marquer comme lues/ }).click();
  await expect(page).toHaveURL(/\/notifications(?:\?.*)?$/);
  await page.reload();
  await expect(page.getByText("Non lue", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Adresse e-mail vérifiée")).toBeVisible();
  await expect(page.getByText("Vérification d'identité reçue")).toBeVisible();
  await expect(page.getByRole("button", { name: /Tout marquer comme lues/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Marquer comme lue/ })).toHaveCount(0);

  await page.goto("/notifications?unread=true");
  await expect(page.getByText(/Aucune notification non lue/)).toBeVisible();

  expectNoPageProblems(problems);
});

test("anonymous visitors are redirected from /notifications to login", async ({ page }) => {
  const problems = watchPage(page);

  await page.goto("/notifications");
  await expect(page).toHaveURL(/\/connexion(?:[?#]|$)/);

  expectNoPageProblems(problems);
});

test("header nav shows Notifications only when authenticated", async ({ page }) => {
  const problems = watchPage(page);

  await page.goto("/connexion");
  await expectPageShell(page);
  await expect(page.getByRole("link", { name: "Notifications", exact: true })).toHaveCount(0);

  await login(page, E2E_DEMO_KARIM_EMAIL, E2E_DEMO_KARIM_PASSWORD);
  // Mobile starts with the header nav closed (UI-01); open it via the real
  // "Menu" toggle so the visibility assertion below keeps its full strength.
  await openHeaderMenuIfNeeded(page);
  const navLink = page.getByRole("link", { name: "Notifications", exact: true });
  await expect(navLink).toBeVisible();
  expect(await navLink.getAttribute("href")).toBe("/notifications");

  expectNoPageProblems(problems);
});

test("notifications page has no horizontal overflow at 390 px", async ({ page }) => {
  const problems = watchPage(page);
  await registerVerifyAndLogin(page);

  await page.goto("/notifications");
  await expectPageShell(page);
  await expect(page.getByText("Adresse e-mail vérifiée")).toBeVisible();
  await expectNoHorizontalOverflow(page);

  expectNoPageProblems(problems);
});
