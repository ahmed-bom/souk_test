import { expect, test } from "@playwright/test";
import { expectNoPageProblems, expectPageShell, watchPage } from "./support.js";

// M8-09 legal pages contract:
// - The six footer legal routes render French content with one H1 each.
// - Every page carries the demo disclaimer (no other placeholder text).
// - Legal links work from the footer; no console errors.

const LEGAL_ROUTES: { path: string; title: string }[] = [
  { path: "/legal/conditions", title: "Conditions d'utilisation" },
  { path: "/legal/confidentialite", title: "Confidentialité" },
  { path: "/legal/cookies", title: "Cookies" },
  { path: "/legal/retours", title: "Retours et litiges" },
  { path: "/legal/vendeur", title: "Vendeurs" },
  { path: "/legal/livraison", title: "Livraison" },
];

test("legal pages render French content with the demo disclaimer", async ({ page }) => {
  const problems = watchPage(page);

  for (const route of LEGAL_ROUTES) {
    await page.goto(route.path);
    await expectPageShell(page);
    await expect(page.getByRole("heading", { level: 1, name: route.title })).toBeVisible();
    await expect(page.getByText(/sans valeur juridique/)).toBeVisible();
    await expect(page.getByText(/lorem ipsum/i)).toHaveCount(0);
  }

  expectNoPageProblems(problems);
});

test("footer legal links reach the legal pages", async ({ page }) => {
  const problems = watchPage(page);
  await page.goto("/");
  await expectPageShell(page);

  await page.getByRole("link", { name: "Conditions d'utilisation" }).click();
  await expect(page).toHaveURL(/\/legal\/conditions$/);
  await expect(
    page.getByRole("heading", { level: 1, name: "Conditions d'utilisation" }),
  ).toBeVisible();

  await page.getByRole("link", { name: "Livraison", exact: true }).click();
  await expect(page).toHaveURL(/\/legal\/livraison$/);
  await expect(page.getByRole("heading", { level: 1, name: "Livraison" })).toBeVisible();

  expectNoPageProblems(problems);
});
