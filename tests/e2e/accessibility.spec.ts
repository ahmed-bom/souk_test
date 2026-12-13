import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, type TestInfo, test } from "@playwright/test";
import {
  E2E_ADMIN_EMAIL,
  E2E_ADMIN_PASSWORD,
  E2E_LISTING_PRICE_DROP_ID,
  E2E_WALLET_FLOW_CHROMIUM_EMAIL,
  E2E_WALLET_FLOW_MOBILE_EMAIL,
  E2E_WALLET_PASSWORD,
} from "./env.js";
import { expectNoPageProblems, expectPageShell, login, watchPage } from "./support.js";

// M8-11 visual / responsive / accessibility matrix:
// - Axe: zero serious or critical violations on home, browse, listing,
//   auth, wallet, offers, orders, and admin pages.
// - Screenshots attached at 390 / 768 / 1440 px for the same eight pages.
// - No horizontal overflow and no console/network errors anywhere.

async function expectNoSeriousAxeViolations(page: Page): Promise<void> {
  const results = await new AxeBuilder({ page }).analyze();
  const serious = results.violations
    .filter((violation) => violation.impact === "serious" || violation.impact === "critical")
    .map((violation) => `${violation.id} (${violation.impact}, ${violation.nodes.length} nodes)`);
  expect(serious, "axe serious/critical violations").toEqual([]);
}

async function expectNoOverflow(page: Page): Promise<void> {
  const overflow = (await page.evaluate(
    "document.documentElement.scrollWidth - document.documentElement.clientWidth",
  )) as number;
  expect(overflow, "horizontal overflow").toBeLessThanOrEqual(1);
}

async function capture(page: Page, testInfo: TestInfo, label: string, path: string): Promise<void> {
  for (const width of [390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(path);
    await expectNoOverflow(page);
    await testInfo.attach(`${label}-${width}px`, {
      body: await page.screenshot({ fullPage: true }),
      contentType: "image/png",
    });
  }
}

test("axe reports no serious or critical violations on key pages", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  const problems = watchPage(page);
  const walletEmail =
    testInfo.project.name === "mobile"
      ? E2E_WALLET_FLOW_MOBILE_EMAIL
      : E2E_WALLET_FLOW_CHROMIUM_EMAIL;

  for (const path of ["/", "/annonces", `/annonces/${E2E_LISTING_PRICE_DROP_ID}`, "/connexion"]) {
    await page.goto(path);
    await expectPageShell(page);
    await expectNoSeriousAxeViolations(page);
  }

  await login(page, walletEmail, E2E_WALLET_PASSWORD);
  for (const path of ["/portefeuille", "/offres", "/commandes"]) {
    await page.goto(path);
    await expectPageShell(page);
    await expectNoSeriousAxeViolations(page);
  }

  await page.goto("/connexion");
  await login(page, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD);
  await page.goto("/admin");
  await expectPageShell(page);
  await expectNoSeriousAxeViolations(page);

  // Axe injects inline styles while analyzing, which the strict CSP logs as
  // console errors; those tool artifacts are not application problems. Every
  // other console error or failed request still fails this test.
  const applicationConsoleErrors = problems.consoleErrors.filter(
    (message) => !message.includes("Applying inline style violates"),
  );
  expect(applicationConsoleErrors, "console errors").toEqual([]);
  expect(problems.failedRequests, "failed same-origin requests").toEqual([]);
});

test("visual matrix screenshots at 390/768/1440 with no overflow", async ({
  browser,
}, testInfo) => {
  test.setTimeout(300_000);
  const walletEmail =
    testInfo.project.name === "mobile"
      ? E2E_WALLET_FLOW_MOBILE_EMAIL
      : E2E_WALLET_FLOW_CHROMIUM_EMAIL;

  const anonymousContext = await browser.newContext();
  const anonymousPage = await anonymousContext.newPage();
  const anonymousProblems = watchPage(anonymousPage);
  await capture(anonymousPage, testInfo, "home", "/");
  await capture(anonymousPage, testInfo, "browse", "/annonces");
  await capture(anonymousPage, testInfo, "listing", `/annonces/${E2E_LISTING_PRICE_DROP_ID}`);
  await capture(anonymousPage, testInfo, "auth-login", "/connexion");
  expectNoPageProblems(anonymousProblems);
  await anonymousContext.close();

  const userContext = await browser.newContext();
  const userPage = await userContext.newPage();
  const userProblems = watchPage(userPage);
  await login(userPage, walletEmail, E2E_WALLET_PASSWORD);
  await capture(userPage, testInfo, "wallet", "/portefeuille");
  await capture(userPage, testInfo, "offers", "/offres");
  await capture(userPage, testInfo, "orders", "/commandes");
  expectNoPageProblems(userProblems);
  await userContext.close();

  const adminContext = await browser.newContext();
  const adminPage = await adminContext.newPage();
  const adminProblems = watchPage(adminPage);
  await login(adminPage, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD);
  await capture(adminPage, testInfo, "admin", "/admin");
  expectNoPageProblems(adminProblems);
  await adminContext.close();
});
