import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  E2E_LISTING_HOME_ID,
  E2E_UX02_APPROVED_AM_MINOR,
  E2E_UX02_APPROVED_EMAIL,
  E2E_UX02_APPROVED_NAME,
  E2E_UX02_APPROVED_PASSWORD,
  E2E_WALLET_NON_KYC_EMAIL,
  E2E_WALLET_NON_KYC_NAME,
  E2E_WALLET_PASSWORD,
} from "./env.js";
import {
  escapeRegExp,
  expectNoPageProblems,
  expectPageShell,
  login,
  watchPage,
} from "./support.js";

// UX-02 header/chrome + minimal /compte contract (TASKS.md UX-02 amended;
// PLAN.md §11.3 page map incl. /compte, §11.5 labels). Written from the
// manager-pinned acceptance, not from the current layout:
// - Anon Connexion / Créer un compte are visible in the header in the
//   initial render, without opening the mobile Menu and not inside a
//   closed <details> (browser visibility at 390px + raw SSR markup).
// - Authenticated header carries no "Vérification d'identité" link at any
//   viewport; the avatar+name block is a visible link to /compte; logout
//   stays a POST /deconnexion form with CSRF, height <= 40px.
// - The wallet pill is AM-only, links /portefeuille, shows the available
//   AM with fr-MA grouping on every authenticated page, is final at first
//   paint (no count-up-from-zero), and aria-current is server-rendered.
// - /compte: anon redirects to /connexion; approved users see profile,
//   approved-identity indication, AM balance and a /portefeuille shortcut
//   with no /kyc CTA; verified-but-not-approved users see a /kyc link.
// Known balance: the dedicated read-only UX-02 fixture seeded in
// server.ts with exactly E2E_UX02_APPROVED_AM_MINOR minor units of AM
// available ("1 234,00 AM"). No test here mutates that balance, so the
// chromium and mobile projects can share the account safely.

function normText(value: string): string {
  // \s covers regular space, NBSP and narrow NBSP (fr grouping separators).
  return value.replace(/[\s\u00a0\u202f\u2009]+/g, " ").trim();
}

// fr-MA grouping separator varies by ICU build (space / NBSP / narrow
// NBSP / dot — existing wallet specs accept the same class); what is
// pinned is that a separator is present between digit groups, never a
// bare "1234". Decimals are optional on the pill (brief example
// "1 234 AM") and always ",00" on /portefeuille, where formatAm is the
// established wallet rendering.
function groupedWholePattern(value: number): string {
  const digits = String(value);
  const groups: string[] = [];
  for (let end = digits.length; end > 0; end -= 3) {
    groups.unshift(digits.slice(Math.max(0, end - 3), end));
  }
  return groups.map(escapeRegExp).join("[.\\s\\u00a0\\u202f\\u2009]+");
}

const GROUPED_WHOLE_PATTERN = groupedWholePattern(Math.trunc(E2E_UX02_APPROVED_AM_MINOR / 100));
const PILL_PATTERN = new RegExp(`^${GROUPED_WHOLE_PATTERN}(?:,00)?\\s*AM$`);
const WALLET_AM_PATTERN = new RegExp(`${GROUPED_WHOLE_PATTERN},00\\s*AM`);
const COMPTE_AM_PATTERN = new RegExp(`${GROUPED_WHOLE_PATTERN}(?:,00)?\\s*AM`);

function amMinorFromPillText(text: string): number {
  const match = /^([\d ]+)(?:,(\d{1,2}))?\s*AM$/.exec(normText(text));
  if (match === null) {
    throw new Error(`Cannot parse an AM amount from pill text: ${JSON.stringify(text)}`);
  }
  const wholeDigits = (match[1] ?? "").replace(/ /g, "");
  const fraction = match[2] ?? "";
  return Number(wholeDigits) * 100 + Number(fraction.padEnd(2, "0"));
}

function headerPill(page: Page): Locator {
  // The nav "Portefeuille" link also points at /portefeuille but never
  // carries an amount; the pill is the header amount link.
  return page
    .locator("header")
    .locator('a[href="/portefeuille"]')
    .filter({ hasText: /\bAM\b/ });
}

async function expectPillOnCurrentPage(page: Page, path: string): Promise<void> {
  const pill = headerPill(page);
  await expect(pill, `wallet pill on ${path}`).toHaveCount(1);
  await expect(pill, `wallet pill on ${path}`).toBeVisible();
  await expect(pill, `wallet pill on ${path}`).toHaveAttribute("href", "/portefeuille");
  const text = normText((await pill.textContent()) ?? "");
  expect(text, `wallet pill text on ${path}`).toMatch(PILL_PATTERN);
  expect(text, `wallet pill must be AM-only on ${path}`).not.toContain("MAD");
  expect(amMinorFromPillText(text), `wallet pill AM on ${path}`).toBe(E2E_UX02_APPROVED_AM_MINOR);
}

async function expectNotInClosedDetails(locator: Locator, label: string): Promise<void> {
  const detailsOpen = await locator.evaluate((el) => {
    const details = el.closest("details");
    return details === null ? null : details.hasAttribute("open");
  });
  expect(detailsOpen, `${label} must not sit inside a closed <details>`).not.toBe(false);
}

function explorerAnchorTag(html: string): string | null {
  const anchorPattern = /<a\b[^>]*href="\/annonces"[^>]*>([\s\S]*?)<\/a>/g;
  for (const match of html.matchAll(anchorPattern)) {
    if (/Explorer/.test(match[1] ?? "")) {
      const whole = match[0];
      return whole.slice(0, whole.indexOf(">") + 1);
    }
  }
  return null;
}

test("UX-02 anon: Connexion and Créer un compte are visible without opening the Menu", async ({
  page,
}) => {
  const problems = watchPage(page);

  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    await expectPageShell(page);

    const header = page.locator("header");
    const loginLink = header.getByRole("link", { name: "Connexion", exact: true });
    const registerLink = header.getByRole("link", { name: "Créer un compte", exact: true });

    await expect(
      loginLink,
      `Connexion visible at ${width}px before any Menu interaction`,
    ).toBeVisible();
    await expect(
      registerLink,
      `Créer un compte visible at ${width}px before any Menu interaction`,
    ).toBeVisible();
    await expect(loginLink).toHaveAttribute("href", "/connexion");
    await expect(registerLink).toHaveAttribute("href", "/inscription");
    await expectNotInClosedDetails(loginLink, `Connexion at ${width}px`);
    await expectNotInClosedDetails(registerLink, `Créer un compte at ${width}px`);
  }

  // Raw SSR markup: even before any JavaScript opens a <details>, the
  // first header auth links must not live inside the nav <details> block.
  const html = await (await page.request.get("/")).text();
  const navDetails = /<details[^>]*nav-details[^>]*>[\s\S]*?<\/details>/.exec(html);
  if (navDetails !== null) {
    const start = navDetails.index;
    const end = start + navDetails[0].length;
    for (const href of ["/connexion", "/inscription"]) {
      const at = html.indexOf(`href="${href}"`);
      expect(at >= 0, `SSR / carries href="${href}"`).toBe(true);
      expect(at < start || at > end, `SSR ${href} must be outside the nav <details>`).toBe(true);
    }
  }

  expectNoPageProblems(problems);
});

test("UX-02 authenticated: no Vérification d'identité link anywhere in the header", async ({
  page,
}) => {
  const problems = watchPage(page);
  await login(page, E2E_UX02_APPROVED_EMAIL, E2E_UX02_APPROVED_PASSWORD);

  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/annonces");
    await expectPageShell(page);

    const header = page.locator("header");
    await expect(
      header.getByText(/Vérification d['’]identité/, { exact: false }),
      `no identity-verification label in the header at ${width}px`,
    ).toHaveCount(0);
    await expect(
      header.locator('a[href="/kyc"]'),
      `no /kyc link in the header at ${width}px`,
    ).toHaveCount(0);
  }

  expectNoPageProblems(problems);
});

test("UX-02 authenticated: avatar+name block is a visible link to /compte", async ({ page }) => {
  const problems = watchPage(page);
  await login(page, E2E_UX02_APPROVED_EMAIL, E2E_UX02_APPROVED_PASSWORD);
  await page.goto("/");
  await expectPageShell(page);

  const accountLink = page.locator("header").locator('a[href="/compte"]');
  await expect(accountLink).toHaveCount(1);
  await expect(accountLink).toBeVisible();
  await expect(accountLink).toHaveAttribute("href", "/compte");
  await expect(accountLink.getByText(E2E_UX02_APPROVED_NAME, { exact: true })).toBeVisible();

  expectNoPageProblems(problems);
});

test("UX-02 authenticated: logout is a quiet POST /deconnexion form with CSRF, height <= 40px", async ({
  page,
}) => {
  const problems = watchPage(page);
  await login(page, E2E_UX02_APPROVED_EMAIL, E2E_UX02_APPROVED_PASSWORD);

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    await expectPageShell(page);

    const logoutButton = page.locator("header").getByRole("button", { name: /Déconnexion/ });
    await expect(logoutButton, `logout visible at ${width}px`).toBeVisible();
    const form = await logoutButton.evaluate((button) => {
      const formEl = button.closest("form");
      return formEl === null
        ? null
        : {
            action: formEl.getAttribute("action"),
            method: (formEl.getAttribute("method") ?? "get").toLowerCase(),
            hasCsrf: formEl.querySelector('input[name="csrf_token"]') !== null,
            height: button.getBoundingClientRect().height,
          };
    });
    expect(form, `header logout form at ${width}px`).not.toBeNull();
    if (form === null) {
      throw new Error("header logout form is missing");
    }
    expect(form.method, `logout form method at ${width}px`).toBe("post");
    expect(form.action, `logout form action at ${width}px`).toBe("/deconnexion");
    expect(form.hasCsrf, `logout form carries csrf_token at ${width}px`).toBe(true);
    expect(form.height, `logout button height at ${width}px`).toBeLessThanOrEqual(40);
    expect(form.height, `logout button height at ${width}px`).toBeGreaterThan(0);
  }

  expectNoPageProblems(problems);
});

test("UX-02 wallet pill: AM-only pill equals the available AM on every authenticated page", async ({
  page,
}) => {
  const problems = watchPage(page);
  await login(page, E2E_UX02_APPROVED_EMAIL, E2E_UX02_APPROVED_PASSWORD);

  // The same number /portefeuille shows as available AM is the oracle.
  await page.goto("/portefeuille");
  await expectPageShell(page);
  const walletMainText = normText((await page.locator("main").textContent()) ?? "");
  expect(walletMainText, "/portefeuille shows the seeded available AM").toMatch(WALLET_AM_PATTERN);

  const paths = [
    "/",
    "/annonces",
    `/annonces/${E2E_LISTING_HOME_ID}`,
    "/offres",
    "/commandes",
    "/notifications",
    "/vendre",
    "/kyc",
    "/compte",
  ];
  for (const path of paths) {
    await page.goto(path);
    await expectPageShell(page);
    await expect(page).toHaveURL(new RegExp(`${escapeRegExp(path)}(?:[?#]|$)`));
    await expectPillOnCurrentPage(page, path);
  }

  expectNoPageProblems(problems);
});

test("UX-02 wallet pill: no count-up — text at load already equals the final text", async ({
  page,
}) => {
  const problems = watchPage(page);
  await login(page, E2E_UX02_APPROVED_EMAIL, E2E_UX02_APPROVED_PASSWORD);

  await page.goto("/", { waitUntil: "domcontentloaded" });
  const pill = headerPill(page);
  await expect(pill).toHaveCount(1);

  // Sample through the first paint window: a from-zero count-up changes
  // the text between samples, a server-rendered final value never does.
  const samples: string[] = [];
  for (let attempt = 0; attempt < 18; attempt += 1) {
    samples.push(normText((await pill.textContent()) ?? ""));
    await page.waitForTimeout(50);
  }
  expect(samples[0], "pill text at first paint").not.toBe("");
  expect(samples[samples.length - 1], "pill text after 800ms equals first paint").toBe(samples[0]);
  expect(new Set(samples).size, "pill text must never change (no count-up)").toBe(1);
  expect(samples[0], "pill final text").toMatch(PILL_PATTERN);
  expect(amMinorFromPillText(samples[0] ?? "")).toBe(E2E_UX02_APPROVED_AM_MINOR);

  expectNoPageProblems(problems);
});

test("UX-02 SSR aria-current: /annonces HTML marks Explorer current without JavaScript", async ({
  request,
}) => {
  const annoncesResponse = await request.get("/annonces");
  expect(annoncesResponse.status(), "GET /annonces status").toBe(200);
  const annoncesHtml = await annoncesResponse.text();
  const explorerOnAnnonces = explorerAnchorTag(annoncesHtml);
  expect(explorerOnAnnonces, "Explorer anchor in SSR /annonces HTML").not.toBeNull();
  expect(
    explorerOnAnnonces ?? "",
    'SSR Explorer on /annonces carries aria-current="page"',
  ).toContain('aria-current="page"');

  const homeResponse = await request.get("/");
  expect(homeResponse.status(), "GET / status").toBe(200);
  const explorerOnHome = explorerAnchorTag(await homeResponse.text());
  expect(explorerOnHome, "Explorer anchor in SSR home HTML").not.toBeNull();
  expect(explorerOnHome ?? "", "SSR Explorer must not be current on /").not.toContain(
    'aria-current="page"',
  );
});

test("UX-02 mobile header at 390px: no horizontal overflow, sticky block <= 180px", async ({
  page,
}) => {
  const problems = watchPage(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expectPageShell(page);
  await expect(page.locator("#demo-banner")).toBeVisible();

  const overflow = (await page.evaluate(
    "document.documentElement.scrollWidth - document.documentElement.clientWidth",
  )) as number;
  expect(overflow, "horizontal overflow at 390px on anon home").toBeLessThanOrEqual(1);

  const stickyHeight = (await page.evaluate(
    `(() => {
      const sticky = document.querySelector(".chrome-sticky");
      if (sticky !== null) return sticky.getBoundingClientRect().height;
      const banner = document.querySelector("#demo-banner");
      const header = document.querySelector("header");
      return (banner?.getBoundingClientRect().height ?? 0) + (header?.getBoundingClientRect().height ?? 0);
    })()`,
  )) as number;
  expect(stickyHeight, "sticky header block height at 390px (demo banner on)").toBeGreaterThan(0);
  expect(stickyHeight, "sticky header block height at 390px (demo banner on)").toBeLessThanOrEqual(
    180,
  );

  expectNoPageProblems(problems);
});

test("UX-02 /compte anon: redirected to /connexion (status + location)", async ({ page }) => {
  const response = await page.request.get("/compte", { maxRedirects: 0 });
  expect([302, 303], "anon GET /compte status").toContain(response.status());
  expect(response.headers()["location"] ?? "", "anon GET /compte location").toContain("/connexion");

  await page.goto("/compte");
  await expect(page).toHaveURL(/\/connexion(?:[?#]|$)/);
  await expectPageShell(page);
});

test("UX-02 /compte approved: profile, approved identity, AM balance, shortcut, no /kyc CTA", async ({
  page,
}) => {
  const problems = watchPage(page);
  await login(page, E2E_UX02_APPROVED_EMAIL, E2E_UX02_APPROVED_PASSWORD);

  await page.goto("/compte");
  await expectPageShell(page);
  await expect(page).toHaveURL(/\/compte(?:[?#]|$)/);

  const main = page.locator("main");
  await expect(main.getByText(E2E_UX02_APPROVED_NAME, { exact: true }).first()).toBeVisible();
  await expect(main.getByText(E2E_UX02_APPROVED_EMAIL, { exact: true }).first()).toBeVisible();
  const mainText = normText((await main.textContent()) ?? "");
  expect(mainText, "identity-approved indication on /compte").toMatch(/approuv|vérifié/i);
  expect(mainText, "AM balance on /compte").toMatch(COMPTE_AM_PATTERN);

  const walletShortcut = main.locator('a[href="/portefeuille"]');
  await expect(walletShortcut.first()).toBeVisible();
  await expect(main.locator('a[href="/kyc"]'), "no /kyc CTA for an approved user").toHaveCount(0);

  expectNoPageProblems(problems);
});

test("UX-02 /compte verified-but-not-approved: sees a link to /kyc", async ({ page }) => {
  const problems = watchPage(page);
  await login(page, E2E_WALLET_NON_KYC_EMAIL, E2E_WALLET_PASSWORD);

  await page.goto("/compte");
  await expectPageShell(page);
  await expect(page).toHaveURL(/\/compte(?:[?#]|$)/);

  const main = page.locator("main");
  await expect(main.getByText(E2E_WALLET_NON_KYC_NAME, { exact: true }).first()).toBeVisible();
  await expect(main.getByText(E2E_WALLET_NON_KYC_EMAIL, { exact: true }).first()).toBeVisible();
  await expect(main.locator('a[href="/kyc"]').first()).toBeVisible();

  expectNoPageProblems(problems);
});
