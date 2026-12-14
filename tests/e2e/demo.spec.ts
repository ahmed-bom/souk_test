import { expect, type Locator, type Page, test } from "@playwright/test";
import { E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD, E2E_DEMO_KARIM_NAME } from "./env.js";
import {
  expectNoPageProblems,
  expectPageShell,
  login,
  type PageProblems,
  watchPage,
} from "./support.js";

// M7-08 demo pages contract (manager-pinned; PLAN.md §11.3-§11.5, §12;
// docs/API.md §12):
// - Demo banner (DEMO_MODE=true in the E2E harness): on home and on an admin
//   page it states the sums are "fictives", shows "Date simulée" and a
//   parseable French date-time, and updates when the clock advances.
// - /admin/demo (demoMode only): prominent "Date simulée" date-time plus the
//   five pinned French actions. E2E never calls the demo reset (full-reset
//   semantics are covered by the M7-05 API tests) and never clicks the
//   7-days advance on the shared server.
// - One-click panel on / and /connexion: "Comptes de démonstration" with one
//   POST form button per seeded account name. Clicking Karim (the one demo
//   account seeded in tests/e2e/server.ts) lands on / authenticated as Karim;
//   clicking an unseeded account (Fatima) shows a French error and stays
//   logged out. Switching accounts via the panel while logged in as admin
//   also lands as Karim.
// Shared-server safety: the simulated clock is global. The advance test runs
// in its own serial describe, always ends by resetting the clock to offset 0
// (also on failure), and retries the whole advance/reset sequence when the
// parallel project interferes, so a passing run proves an exact +1h step and
// an exact reset without ever leaving the shared DB time-shifted.

const DEMO_ACCOUNT_NAMES = [
  "Admin Souk",
  "Amina El Fassi",
  "Youssef Bennani",
  "Salma Ait Ali",
  "Karim Haddad",
  "Fatima Zahra",
  "Mehdi Alaoui",
  "Nadia Berrada",
] as const;

const FRENCH_MONTHS: Record<string, number> = {
  janvier: 0,
  février: 1,
  fevrier: 1,
  mars: 2,
  avril: 3,
  mai: 4,
  juin: 5,
  juillet: 6,
  août: 7,
  aout: 7,
  septembre: 8,
  octobre: 9,
  novembre: 10,
  décembre: 11,
  decembre: 11,
};

/** Parse "13 décembre 2026 à 13:34" (Intl fr-MA long date + short time) or a numeric dd/mm/yyyy variant. */
function parseFrenchDateTime(text: string): number {
  const longMatch =
    /(\d{1,2})\s+(janvier|février|mars|avril|mai|juin|juillet|août|septembre|octobre|novembre|décembre)\s+(\d{4})(?:\s+à)?\s*(\d{1,2})[:h](\d{2})(?::(\d{2}))?/i.exec(
      text,
    );
  if (longMatch !== null) {
    const month = FRENCH_MONTHS[longMatch[2]?.toLowerCase() ?? ""];
    if (month === undefined) {
      throw new Error(`Unknown French month in date text: ${JSON.stringify(text)}`);
    }
    return new Date(
      Number(longMatch[3]),
      month,
      Number(longMatch[1]),
      Number(longMatch[4]),
      Number(longMatch[5]),
      Number(longMatch[6] ?? 0),
    ).getTime();
  }
  const numericMatch =
    /(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+à)?\s*(\d{1,2})[:h](\d{2})(?::(\d{2}))?/.exec(text);
  if (numericMatch !== null) {
    return new Date(
      Number(numericMatch[3]),
      Number(numericMatch[2]) - 1,
      Number(numericMatch[1]),
      Number(numericMatch[4]),
      Number(numericMatch[5]),
      Number(numericMatch[6] ?? 0),
    ).getTime();
  }
  throw new Error(`No parseable French date-time in: ${JSON.stringify(text)}`);
}

function simulatedDateTimeFrom(text: string): number {
  const marker = "Date simulée";
  const index = text.indexOf(marker);
  if (index < 0) {
    throw new Error(`No "Date simulée" marker in: ${JSON.stringify(text.slice(0, 200))}`);
  }
  return parseFrenchDateTime(text.slice(index, index + 80));
}

async function bannerText(page: Page): Promise<string> {
  const banner = page.locator(".demo-banner").first();
  await expect(banner).toBeVisible();
  return (await banner.textContent()) ?? "";
}

async function expectDemoBanner(page: Page): Promise<string> {
  const text = await bannerText(page);
  expect(text).toMatch(/fictives/i);
  expect(text).toContain("Date simulée");
  // Throws with the offending text when the date-time is missing or unparseable.
  expect(Number.isFinite(simulatedDateTimeFrom(text))).toBe(true);
  return text;
}

async function loginAdmin(page: Page): Promise<void> {
  await login(page, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD);
}

function panelSection(page: Page): Locator {
  return page
    .locator("section")
    .filter({ has: page.getByRole("heading", { name: "Comptes de démonstration" }) })
    .first();
}

async function expectPanel(page: Page): Promise<Locator> {
  const section = panelSection(page);
  await expect(section).toBeVisible();
  for (const name of DEMO_ACCOUNT_NAMES) {
    await expect(
      section.getByRole("button", { name: new RegExp(name, "i") }).first(),
    ).toBeVisible();
  }
  await expect(section.getByRole("button")).toHaveCount(DEMO_ACCOUNT_NAMES.length);
  return section;
}

function withoutExpectedHttpProblems(problems: PageProblems, statuses: number[]): PageProblems {
  return {
    consoleErrors: problems.consoleErrors.filter(
      (line) => !statuses.some((status) => line.includes(`status of ${status} (`)),
    ),
    failedRequests: problems.failedRequests.filter(
      (line) => !statuses.some((status) => line.includes(`HTTP ${status}`)),
    ),
  };
}

async function expectKarimSession(page: Page): Promise<void> {
  await expect(page).toHaveURL(/\/(?:[?#]|$)/);
  await expectPageShell(page);
  await expect(page.locator("header").getByText(E2E_DEMO_KARIM_NAME).first()).toBeVisible();
  await page.goto("/portefeuille");
  await expectPageShell(page);
  await expect(
    page
      .locator("main")
      .getByText(/MAD disponible/i)
      .first(),
  ).toBeVisible();
}

test("demo banner on the home page states fictional sums and the simulated date", async ({
  page,
}) => {
  const problems = watchPage(page);
  await page.goto("/");
  await expectPageShell(page);
  await expectDemoBanner(page);
  expectNoPageProblems(problems);
});

test("demo banner on an admin page states fictional sums and the simulated date", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await page.goto("/admin");
  await expectPageShell(page);
  await expectDemoBanner(page);
  expectNoPageProblems(problems);
});

test("demo panel renders eight account buttons on the home page", async ({ page }) => {
  const problems = watchPage(page);
  await page.goto("/");
  await expectPageShell(page);
  await expectPanel(page);
  expectNoPageProblems(problems);
});

test("demo panel renders eight account buttons on the login page", async ({ page }) => {
  const problems = watchPage(page);
  await page.goto("/connexion");
  await expectPageShell(page);
  await expectPanel(page);
  expectNoPageProblems(problems);
});

test("clicking Karim in the panel logs in as Karim Haddad", async ({ page }) => {
  const problems = watchPage(page);
  await page.goto("/");
  await expectPageShell(page);
  const section = await expectPanel(page);
  await section
    .getByRole("button", { name: /Karim Haddad/i })
    .first()
    .click();
  await expectKarimSession(page);
  expectNoPageProblems(problems);
});

test("panel switches the session from the E2E admin to Karim", async ({ page }) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await page.goto("/");
  await expectPageShell(page);
  const section = panelSection(page);
  await section
    .getByRole("button", { name: /Karim Haddad/i })
    .first()
    .click();
  await expectKarimSession(page);
  expectNoPageProblems(problems);
});

test("clicking an unseeded panel account shows a French error and stays logged out", async ({
  page,
}) => {
  const problems = watchPage(page);
  await page.goto("/");
  await expectPageShell(page);
  const section = await expectPanel(page);
  await section
    .getByRole("button", { name: /Fatima Zahra/i })
    .first()
    .click();
  await expect(
    page.getByText(/404|introuvable|indisponible|n['’]existe pas/i).first(),
  ).toBeVisible();

  await page.goto("/portefeuille");
  await expect(page).toHaveURL(/\/connexion(?:[?#]|$)/);
  await expectPageShell(page);

  expectNoPageProblems(withoutExpectedHttpProblems(problems, [404]));
});

test("admin demo page shows the simulated date and every pinned control", async ({ page }) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await page.goto("/admin/demo");
  await expectPageShell(page);

  const main = page.locator("main");
  await expect(main.getByText(/Date simulée/i).first()).toBeVisible();
  expect(Number.isFinite(simulatedDateTimeFrom((await main.textContent()) ?? ""))).toBe(true);

  for (const pattern of [
    /Avancer d['’]1 heure/,
    /Avancer d['’]1 jour/,
    /Avancer de 7 jours/,
    /Réinitialiser l['’]horloge/,
    /Réinitialiser la démo/,
  ]) {
    await expect(page.getByRole("button", { name: pattern }).first()).toBeVisible();
  }

  for (const pattern of [
    /Avancer d['’]1 heure/,
    /Réinitialiser l['’]horloge/,
    /Réinitialiser la démo/,
  ]) {
    const form = page
      .getByRole("button", { name: pattern })
      .first()
      .locator("xpath=ancestor::form[1]");
    await expect(form.locator('input[type="hidden"][name="csrf_token"]')).toHaveCount(1);
    await expect(form.locator('input[type="hidden"][name="csrf_token"]')).toHaveValue(/.+/);
    await expect(form.locator('input[type="hidden"][name="idempotency_key"]')).toHaveCount(1);
    await expect(form.locator('input[type="hidden"][name="idempotency_key"]')).toHaveValue(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  }

  expectNoPageProblems(problems);
});

// M10-07 demo controls page gap pins (manager audit):
// - The reset confirmation dialog was only pinned for visibility/cancel/URL
//   in tests/e2e/client-js.spec.ts ("demo reset asks for confirmation in a
//   native dialog"); the pinned French dialog text and the still-authenticated
//   post-cancel state are pinned below. "Confirmer" is never clicked in E2E:
//   it would wipe the shared harness database (M7-08 safety rule); reset
//   semantics are covered by tests/integration/demo-reset.test.ts.
// - The :254 test above pins CSRF/idempotency hidden fields on only three of
//   the five forms and no unit/amount field anywhere. All three advance
//   forms are pinned below for action, unit, amount, CSRF, and idempotency.
//   The 1d/7d advances themselves are deliberately not clicked on the shared
//   server (manager scope decision; their semantics are covered by
//   tests/integration/demo-time.test.ts).

test("demo reset button asks for confirmation and Annuler keeps the admin on the demo page", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await page.goto("/admin/demo");
  await expectPageShell(page);

  const main = page.locator("main");
  await expect(main.getByText(/Date simulée/i).first()).toBeVisible();

  const resetButton = page.getByRole("button", { name: /Réinitialiser la démo/ }).first();
  await expect(resetButton).toHaveAttribute(
    "data-confirm",
    "Réinitialiser complètement la démo ? Toutes les données actuelles seront perdues.",
  );
  await resetButton.click();

  const dialog = page.locator("dialog.confirm-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Réinitialiser complètement la démo ?");
  await dialog.getByRole("button", { name: "Annuler", exact: true }).click();
  await expect(dialog).toBeHidden();

  await expect(page).toHaveURL(/\/admin\/demo(?:[?#]|$)/);
  await expectPageShell(page);
  await expect(main.getByText(/Date simulée/i).first()).toBeVisible();
  await expect(page.getByRole("button", { name: /Réinitialiser la démo/ }).first()).toBeVisible();

  expectNoPageProblems(problems);
});

test("admin demo advance forms carry the pinned hidden unit and amount fields", async ({
  page,
}) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await page.goto("/admin/demo");
  await expectPageShell(page);

  const advanceForms = [
    { pattern: /Avancer d['’]1 heure/, unit: "hours", amount: "1" },
    { pattern: /Avancer d['’]1 jour/, unit: "days", amount: "1" },
    { pattern: /Avancer de 7 jours/, unit: "days", amount: "7" },
  ];
  for (const advanceForm of advanceForms) {
    const form = page
      .getByRole("button", { name: advanceForm.pattern })
      .first()
      .locator("xpath=ancestor::form[1]");
    await expect(form).toHaveAttribute("action", "/admin/demo/avancer");
    await expect(form.locator('input[type="hidden"][name="unit"]')).toHaveCount(1);
    await expect(form.locator('input[type="hidden"][name="unit"]')).toHaveValue(advanceForm.unit);
    await expect(form.locator('input[type="hidden"][name="amount"]')).toHaveCount(1);
    await expect(form.locator('input[type="hidden"][name="amount"]')).toHaveValue(
      advanceForm.amount,
    );
    await expect(form.locator('input[type="hidden"][name="csrf_token"]')).toHaveCount(1);
    await expect(form.locator('input[type="hidden"][name="csrf_token"]')).toHaveValue(/.+/);
    await expect(form.locator('input[type="hidden"][name="idempotency_key"]')).toHaveCount(1);
    await expect(form.locator('input[type="hidden"][name="idempotency_key"]')).toHaveValue(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  }

  expectNoPageProblems(problems);
});

test("admin demo page has no horizontal overflow at 390 px", async ({ page }) => {
  const problems = watchPage(page);
  await loginAdmin(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/admin/demo");
  await expectPageShell(page);

  const overflow = (await page.evaluate(
    "document.documentElement.scrollWidth - document.documentElement.clientWidth",
  )) as number;
  expect(overflow).toBeLessThanOrEqual(1);

  expectNoPageProblems(problems);
});

test.describe("demo clock controls (serial, shared-server safe)", () => {
  test.describe.configure({ mode: "serial" });

  test("advancing one hour updates banner and page dates, then the clock resets", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const problems = watchPage(page);
    await loginAdmin(page);
    await page.goto("/admin/demo");
    await expectPageShell(page);

    // Presence is asserted here; the 7-days and demo-reset actions are never
    // clicked in E2E (shared DB safety; semantics are API-covered in M7-05/06).
    await expect(page.getByRole("button", { name: /Avancer de 7 jours/ }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: /Réinitialiser la démo/ }).first()).toBeVisible();

    const clickAndSettle = async (button: RegExp): Promise<void> => {
      await page.getByRole("button", { name: button }).first().click();
      await expect(page).toHaveURL(/\/admin\/demo(?:[?#]|$)/);
      await expectPageShell(page);
    };

    const minuteDiff = (later: number, earlier: number): number =>
      Math.round((later - earlier) / 60_000);

    let lastFailure = "clock advance sequence never succeeded";
    let succeeded = false;

    try {
      for (let attempt = 0; attempt < 4 && !succeeded; attempt += 1) {
        await clickAndSettle(/Réinitialiser l['’]horloge/);
        const beforeText = await bannerText(page);
        const before = simulatedDateTimeFrom(beforeText);

        await clickAndSettle(/Avancer d['’]1 heure/);
        const advanced = simulatedDateTimeFrom(await bannerText(page));
        const pageDate = simulatedDateTimeFrom((await page.locator("main").textContent()) ?? "");
        const bannerStep = minuteDiff(advanced, before);
        const pageStep = minuteDiff(pageDate, before);
        if (!(bannerStep >= 59 && bannerStep <= 61 && pageStep >= 59 && pageStep <= 61)) {
          lastFailure = `attempt ${attempt}: banner step ${bannerStep} min, page step ${pageStep} min (before=${JSON.stringify(beforeText)})`;
          continue;
        }

        await clickAndSettle(/Réinitialiser l['’]horloge/);
        const restored = simulatedDateTimeFrom(await bannerText(page));
        const restoredOffset = minuteDiff(restored, before);
        if (!(restoredOffset >= -1 && restoredOffset <= 2)) {
          lastFailure = `attempt ${attempt}: restored offset ${restoredOffset} min from before`;
          continue;
        }

        succeeded = true;
      }
      expect(succeeded, lastFailure).toBe(true);
    } finally {
      // Always leave the shared simulated clock at offset 0, even on failure.
      const resetButton = page.getByRole("button", { name: /Réinitialiser l['’]horloge/ }).first();
      if ((await resetButton.count()) > 0) {
        await resetButton.click().catch(() => undefined);
      }
    }

    expectNoPageProblems(problems);
  });

  // M10-07: a tampered advance must be rejected by the page handler with the
  // pinned French alert. Alert-only date pin, deliberately: the parallel
  // project may legitimately advance or reset the shared simulated clock
  // between two banner snapshots (the race the test above retries around),
  // so a date-unchanged assertion here would be flaky. The offset-unchanged
  // guarantee for invalid input is pinned deterministically on a temporary
  // database in tests/integration/demo-time.test.ts. A successful advance
  // would redirect and re-render with no alert, so the alert discriminates
  // rejection from success at page level.
  test("tampered advance values are rejected with the French alert on the demo page", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const problems = watchPage(page);
    await loginAdmin(page);
    await page.goto("/admin/demo");
    await expectPageShell(page);

    const hourForm = (): Locator =>
      page
        .getByRole("button", { name: /Avancer d['’]1 heure/ })
        .first()
        .locator("xpath=ancestor::form[1]");
    const hourButton = (): Locator =>
      page.getByRole("button", { name: /Avancer d['’]1 heure/ }).first();

    // Amount beyond the hours bound (720), submitted through the real form.
    await hourForm().evaluate((element) => {
      const amount = element.querySelector('input[type="hidden"][name="amount"]');
      if (amount === null) {
        throw new Error("amount hidden field missing on the 1-hour advance form");
      }
      amount.value = "99999";
    });
    await hourButton().click();
    await expect(page.getByRole("alert").first()).toContainText("La durée à avancer est invalide.");
    // Rejection renders the demo page in place on the POST response (the
    // URL stays /admin/demo/avancer); only a successful advance 303-
    // redirects to /admin/demo.
    await expect(page).toHaveURL(/\/admin\/demo\/avancer(?:[?#]|$)/);
    await expectPageShell(page);

    // Unknown unit, submitted the same way on the re-rendered form.
    await hourForm().evaluate((element) => {
      const unit = element.querySelector('input[type="hidden"][name="unit"]');
      if (unit === null) {
        throw new Error("unit hidden field missing on the 1-hour advance form");
      }
      unit.value = "weeks";
    });
    await hourButton().click();
    await expect(page.getByRole("alert").first()).toContainText("La durée à avancer est invalide.");
    await expect(page).toHaveURL(/\/admin\/demo\/avancer(?:[?#]|$)/);
    await expectPageShell(page);
    await expect(hourButton()).toBeVisible();

    expectNoPageProblems(withoutExpectedHttpProblems(problems, [422]));
  });
});
