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

// M10-02 admin KYC pages contract (manager-pinned gaps; TASKS.md M10-02,
// src/views/admin.tsx AdminKycQueuePage/AdminKycDetailPage,
// src/http/pages/admin.pages.tsx KYC handlers, src/services/kyc.service.ts):
// - Queue: the `.table-wrap` is keyboard-focusable (tabindex="0"
//   unconditionally, the M9-06 seller precedent — populated pinned here, the
//   empty state pinned in tests/integration/admin-kyc-page.test.ts because
//   the shared E2E database can never be empty for every statut), and the
//   active statut filter link carries aria-current="page".
// - Detail: a "Type de document" row shows the submission's documentMime
//   (the shared submitKyc helper uploads tests/fixtures/kyc-document.jpg,
//   detected as image/jpeg), the document download is admin-authorized
//   (200 + attachment), and a non-pending detail shows no decision forms.
// - Reject: the service trims the reason and requires 3–500 characters
//   (REJECTION_REASON_MIN/MAX in kyc.service.ts); a too-short reason renders
//   the French "Refus impossible" error page and the submission stays
//   PENDING. A valid rejection appears under ?statut=rejected as "Refusée"
//   with "Motif du refus" + the reason on its detail.
// - Unknown ids render the French "Dossier introuvable" error page (404, no
//   stack leak), and queue/detail have no horizontal page overflow at 390px.
// Non-admin/anon access to /admin/kyc is already covered elsewhere
// (tests/e2e/auth-pages.spec.ts, tests/security/ssr-pages-authz.test.ts) and
// is deliberately not duplicated here. Every scenario registers its own
// throwaway user and submits its own KYC; shared fixtures are never mutated.

function withoutExpectedHttpProblems(
  problems: ReturnType<typeof watchPage>,
  statuses: number[],
): ReturnType<typeof watchPage> {
  return {
    consoleErrors: problems.consoleErrors.filter(
      (line) => !statuses.some((status) => line.includes(`status of ${status} (`)),
    ),
    failedRequests: problems.failedRequests.filter(
      (line) => !statuses.some((status) => line.includes(`HTTP ${status}`)),
    ),
  };
}

async function expectNoHorizontalOverflow(page: Page, path: string): Promise<void> {
  const overflow = (await page.evaluate(
    "document.documentElement.scrollWidth - document.documentElement.clientWidth",
  )) as number;
  expect(overflow, `horizontal overflow on ${path}`).toBeLessThanOrEqual(1);
}

async function openPendingKycDetail(
  userPage: Page,
  adminPage: Page,
  registration: Registration,
  idNumber: string,
): Promise<string> {
  await registerAndVerify(userPage, registration);
  await submitKyc(userPage, { fullName: registration.name, idNumber });

  await login(adminPage, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD);
  await expect(adminPage).toHaveURL(/\/admin\/kyc(?:[?#]|$)/);
  await expectPageShell(adminPage);

  const row = userRow(adminPage, registration, idNumber);
  await expect(row).toBeVisible();
  await expect(row).toContainText(registration.name);
  await expect(row).toContainText(registration.email);
  await expect(row).toContainText(idNumber);
  await row.getByRole("link").first().click();

  await expect(adminPage).toHaveURL(/\/admin\/kyc\/[^/]+(?:[?#]|$)/);
  await expectPageShell(adminPage);
  await expect(adminPage.getByText(registration.name).first()).toBeVisible();
  await expect(adminPage.getByText(registration.email).first()).toBeVisible();
  await expect(adminPage.getByText(idNumber).first()).toBeVisible();
  return adminPage.url();
}

test("admin KYC queue table-wrap is keyboard-focusable when populated", async ({
  browser,
  page,
}) => {
  test.setTimeout(120_000);
  const userContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const userPage = await userContext.newPage();
  const userProblems = watchPage(userPage);
  const adminProblems = watchPage(page);

  const registration = { name: "Youssef File Attente", email: uniqueEmail("file-attente") };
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

    const wrap = page.locator(".table-wrap").first();
    await expect(wrap).toBeVisible();
    await expect(wrap).toHaveAttribute("tabindex", "0");
    await wrap.focus();
    await expect(wrap).toBeFocused();

    expectNoPageProblems(adminProblems);
    expectNoPageProblems(userProblems);
  } finally {
    await userContext.close();
  }
});

test("admin KYC detail shows the document type from the submitted file", async ({
  browser,
  page,
}) => {
  test.setTimeout(120_000);
  const userContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const userPage = await userContext.newPage();
  const userProblems = watchPage(userPage);
  const adminProblems = watchPage(page);

  const registration = { name: "Salma Type Document", email: uniqueEmail("type-document") };
  const idNumber = `CIN-${randomUUID()}`;

  try {
    await openPendingKycDetail(userPage, page, registration, idNumber);

    const main = page.locator("main");
    await expect(main.getByText("Type de document", { exact: true })).toBeVisible();
    // submitKyc uploads kyc-document.jpg (JPEG magic bytes), so the DTO
    // documentMime for this submission is image/jpeg.
    await expect(main.getByText(/image\/jpeg/i).first()).toBeVisible();

    expectNoPageProblems(adminProblems);
    expectNoPageProblems(userProblems);
  } finally {
    await userContext.close();
  }
});

test("admin can download the KYC document from the detail page", async ({ browser, page }) => {
  test.setTimeout(120_000);
  const userContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const userPage = await userContext.newPage();
  const userProblems = watchPage(userPage);
  const adminProblems = watchPage(page);

  const registration = { name: "Youssef Telechargement", email: uniqueEmail("telechargement") };
  const idNumber = `CIN-${randomUUID()}`;

  try {
    await openPendingKycDetail(userPage, page, registration, idNumber);

    const link = page.getByRole("link", { name: "Télécharger le document", exact: true });
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute("href", /^\/api\/v1\/admin\/kyc\/[^/]+\/document$/);

    const downloadPromise = page.waitForEvent("download");
    const responsePromise = page.waitForResponse((response) => {
      try {
        return /\/api\/v1\/admin\/kyc\/[^/]+\/document$/.test(new URL(response.url()).pathname);
      } catch {
        return false;
      }
    });
    await link.click();
    const download = await downloadPromise;
    const response = await responsePromise;

    expect(response.status()).toBe(200);
    expect(response.headers()["content-disposition"] ?? "").toContain("attachment");
    expect(download.suggestedFilename()).toMatch(/\.jpg$/i);
    await expect(page.getByText(registration.email).first()).toBeVisible();

    // Chromium reports the intercepted download navigation itself as
    // ERR_ABORTED (the 200 + attachment response above is the real success);
    // filter only that artifact, keep every other page problem strict.
    expectNoPageProblems({
      consoleErrors: adminProblems.consoleErrors,
      failedRequests: adminProblems.failedRequests.filter(
        (line) => !line.includes("/document — net::ERR_ABORTED"),
      ),
    });
    expectNoPageProblems(userProblems);
  } finally {
    await userContext.close();
  }
});

test("admin KYC reject with a too-short reason renders Refus impossible and stays pending", async ({
  browser,
  page,
}) => {
  test.setTimeout(120_000);
  const userContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const userPage = await userContext.newPage();
  const userProblems = watchPage(userPage);
  const adminProblems = watchPage(page);

  const registration = { name: "Salma Motif Court", email: uniqueEmail("motif-court") };
  const idNumber = `CIN-${randomUUID()}`;

  try {
    const detailUrl = await openPendingKycDetail(userPage, page, registration, idNumber);
    await expect(page.getByRole("button", { name: "Approuver", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Refuser", exact: true })).toBeVisible();

    // "ab" is non-empty (native `required` passes) but below the service
    // minimum of 3 trimmed characters, so the server-side French error runs.
    await page.locator('[name="reason"]').fill("ab");
    await page.getByRole("button", { name: "Refuser", exact: true }).click();

    await expectPageShell(page);
    await expect(
      page.getByRole("heading", { name: "Refus impossible", exact: true }),
    ).toBeVisible();
    await expect(
      page
        .locator("main")
        .getByText(/Le motif doit contenir entre 3 et 500 caractères\./)
        .first(),
    ).toBeVisible();

    await page.goto("/admin/kyc?statut=pending");
    await expectPageShell(page);
    const pendingRow = userRow(page, registration, idNumber);
    await expect(pendingRow).toBeVisible();
    await expect(pendingRow).toContainText(/en attente/i);

    await page.goto(detailUrl);
    await expectPageShell(page);
    await expect(page.getByRole("button", { name: "Approuver", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Refuser", exact: true })).toBeVisible();

    expectNoPageProblems(withoutExpectedHttpProblems(adminProblems, [422]));
    expectNoPageProblems(userProblems);
  } finally {
    await userContext.close();
  }
});

test("admin KYC rejected filter and detail show Refusée with the rejection reason", async ({
  browser,
  page,
}) => {
  test.setTimeout(120_000);
  const userContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const userPage = await userContext.newPage();
  const userProblems = watchPage(userPage);
  const adminProblems = watchPage(page);

  const registration = { name: "Youssef Filtre Refusee", email: uniqueEmail("filtre-refusee") };
  const idNumber = `CIN-${randomUUID()}`;
  const reason = `Document illisible ${randomUUID().slice(0, 8)}, merci de renvoyer une photo nette.`;

  try {
    await openPendingKycDetail(userPage, page, registration, idNumber);

    await page.locator('[name="reason"]').fill(reason);
    await page.getByRole("button", { name: "Refuser", exact: true }).click();
    await expect(page).toHaveURL(/\/admin\/kyc(?:[?#]|$)/);

    await page.goto("/admin/kyc?statut=rejected");
    await expectPageShell(page);
    const rejectedRow = userRow(page, registration, idNumber);
    await expect(rejectedRow).toBeVisible();
    await expect(rejectedRow).toContainText(registration.name);
    await expect(rejectedRow).toContainText(registration.email);
    await expect(rejectedRow).toContainText(idNumber);
    await expect(rejectedRow).toContainText(/refusée/i);

    await rejectedRow.getByRole("link").first().click();
    await expect(page).toHaveURL(/\/admin\/kyc\/[^/]+(?:[?#]|$)/);
    await expectPageShell(page);

    const main = page.locator("main");
    await expect(main.getByText(/refusée/i).first()).toBeVisible();
    await expect(main.getByText("Motif du refus", { exact: true }).first()).toBeVisible();
    await expect(main.getByText(reason).first()).toBeVisible();

    expectNoPageProblems(adminProblems);
    expectNoPageProblems(userProblems);
  } finally {
    await userContext.close();
  }
});

test("admin KYC pending filter link is aria-current on ?statut=pending", async ({ page }) => {
  const problems = watchPage(page);
  await login(page, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD);

  await page.goto("/admin/kyc?statut=pending");
  await expectPageShell(page);

  const link = page.getByRole("link", { name: "En attente", exact: true }).first();
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute("href", "/admin/kyc?statut=pending");
  await expect(link).toHaveAttribute("aria-current", "page");

  expectNoPageProblems(problems);
});

test("approved admin KYC detail shows no decision forms", async ({ browser, page }) => {
  test.setTimeout(120_000);
  const userContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const userPage = await userContext.newPage();
  const userProblems = watchPage(userPage);
  const adminProblems = watchPage(page);

  const registration = { name: "Salma Detail Approuvee", email: uniqueEmail("detail-approuvee") };
  const idNumber = `CIN-${randomUUID()}`;

  try {
    await openPendingKycDetail(userPage, page, registration, idNumber);

    await page.getByRole("button", { name: "Approuver", exact: true }).click();
    await expect(page).toHaveURL(/\/admin\/kyc(?:[?#]|$)/);

    await page.goto("/admin/kyc?statut=approved");
    await expectPageShell(page);
    const approvedRow = userRow(page, registration, idNumber);
    await expect(approvedRow).toBeVisible();
    await expect(approvedRow).toContainText(/approuvée/i);
    await approvedRow.getByRole("link").first().click();

    await expect(page).toHaveURL(/\/admin\/kyc\/[^/]+(?:[?#]|$)/);
    await expectPageShell(page);
    await expect(
      page
        .locator("main")
        .getByText(/approuvée/i)
        .first(),
    ).toBeVisible();

    await expect(page.getByRole("button", { name: "Approuver", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Refuser", exact: true })).toHaveCount(0);
    await expect(page.locator('form[action$="/approuver"]')).toHaveCount(0);
    await expect(page.locator('form[action$="/rejeter"]')).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Décision", exact: true })).toHaveCount(0);

    expectNoPageProblems(adminProblems);
    expectNoPageProblems(userProblems);
  } finally {
    await userContext.close();
  }
});

test("unknown admin KYC id renders the French Dossier introuvable page", async ({ page }) => {
  const problems = watchPage(page);
  await login(page, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD);

  const response = await page.goto(`/admin/kyc/${randomUUID()}`);
  expect(response?.status()).toBe(404);
  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { name: "Dossier introuvable", exact: true }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: /Ressource introuvable\./ })
      .first(),
  ).toBeVisible();

  const mainText = (await page.locator("main").textContent()) ?? "";
  expect(mainText).not.toMatch(/node_modules|node:internal|\.tsx?:\d+/);

  expectNoPageProblems(withoutExpectedHttpProblems(problems, [404]));
});

test("admin KYC queue and detail have no horizontal overflow at 390px", async ({
  browser,
  page,
}) => {
  test.setTimeout(120_000);
  const userContext = await browser.newContext({ baseURL: E2E_BASE_URL });
  const userPage = await userContext.newPage();
  const userProblems = watchPage(userPage);
  const adminProblems = watchPage(page);

  const registration = { name: "Youssef Mobile KYC", email: uniqueEmail("mobile-kyc") };
  const idNumber = `CIN-${randomUUID()}`;

  try {
    const detailUrl = await openPendingKycDetail(userPage, page, registration, idNumber);

    await page.setViewportSize({ width: 390, height: 844 });

    await page.goto("/admin/kyc?statut=pending");
    await expectPageShell(page);
    await expect(userRow(page, registration, idNumber)).toBeVisible();
    await expectNoHorizontalOverflow(page, "/admin/kyc?statut=pending");

    await page.goto(detailUrl);
    await expectPageShell(page);
    await expect(page.getByText(registration.email).first()).toBeVisible();
    await expectNoHorizontalOverflow(page, "/admin/kyc/<detail>");

    expectNoPageProblems(adminProblems);
    expectNoPageProblems(userProblems);
  } finally {
    await userContext.close();
  }
});
