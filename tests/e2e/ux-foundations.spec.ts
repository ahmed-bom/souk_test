import { expect, type Locator, type Page, type TestInfo, test } from "@playwright/test";
import {
  E2E_LISTING_EMPTY_SELLER_EMAIL,
  E2E_LISTING_NON_KYC_EMAIL,
  E2E_LISTING_PASSWORD,
  E2E_WALLET_FLOW_CHROMIUM_EMAIL,
  E2E_WALLET_FLOW_MOBILE_EMAIL,
  E2E_WALLET_PASSWORD,
} from "./env.js";
import { expectNoPageProblems, expectPageShell, login, watchPage } from "./support.js";

// UX-01 — Tester-owned red tests for the foundations phase (new palette, one
// component system, unified focus), written from PLAN.md §11.2 as amended
// 2026-12-15 and TASKS.md UX-01. The current tree still serves the ex/cobalt
// palette, dual legacy+sk button classes, raw select/textarea fields and the
// cobalt input-focus treatment, so every group below must fail for those
// reasons before the Frontend implementation lands.
// Brass naming note: PLAN §11.2 names the colour role "Accent" (#C99A3C); the
// pre-existing token that carried the brass/gold role is --gold. These tests
// therefore pin the exact brass value on --accent and/or --gold (whichever the
// implementation defines, resolving var() aliases), never a wrong value on
// either name, instead of inventing a single mandated token name.

const PALETTE: Record<string, string> = {
  "--bg": "#efe7da",
  "--surface": "#fffdf8",
  "--ink": "#221d18",
  "--primary": "#9c3b22",
  "--primary-dark": "#7e2d18",
  "--secondary": "#55663c",
  "--danger": "#b3372e",
  "--success": "#3e7a52",
  "--night": "#1c1a17",
  "--night-ink": "#f5edde",
  "--border": "#e6ddd2",
  "--muted": "#6b6259",
};

const BRASS = "#c99a3c";
const PRIMARY_RGB = "rgb(156, 59, 34)";
const PRIMARY_DARK_RGB = "rgb(126, 45, 24)";

function normToken(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, "");
}

function normCss(value: string): string {
  return value.replace(/\s+/g, " ").replace(/ \{/g, "{").trim().toLowerCase();
}

/** Remove every @media block (brace-counted) so only top-level rules remain. */
function stripMediaBlocks(css: string): string {
  let result = css;
  for (;;) {
    const start = result.indexOf("@media");
    if (start === -1) {
      return result;
    }
    const open = result.indexOf("{", start);
    if (open === -1) {
      return result;
    }
    let depth = 0;
    let end = open;
    for (; end < result.length; end += 1) {
      const ch = result.charAt(end);
      if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          break;
        }
      }
    }
    result = result.slice(0, start) + result.slice(end + 1);
  }
}

function walletEmailFor(testInfo: TestInfo): string {
  return testInfo.project.name === "mobile"
    ? E2E_WALLET_FLOW_MOBILE_EMAIL
    : E2E_WALLET_FLOW_CHROMIUM_EMAIL;
}

type FocusStyle = {
  outlineColor: string;
  outlineWidth: string;
  outlineStyle: string;
  borderTopColor: string;
  boxShadow: string;
  transform: string;
};

function transformIsIdentity(transform: string): boolean {
  const trimmed = transform.trim();
  if (trimmed === "none") {
    return true;
  }
  const match = /matrix(?:3d)?\(([^)]+)\)/.exec(trimmed);
  if (match === null) {
    return false;
  }
  const values = (match[1] ?? "").split(",").map((part) => Number.parseFloat(part));
  if (values.length === 6) {
    return values.every((value, index) => value === (index === 0 || index === 3 ? 1 : 0));
  }
  if (values.length === 16) {
    return values.every((value, index) => (index % 5 === 0 ? value === 1 : value === 0));
  }
  return false;
}

function isPrimaryFocus(style: FocusStyle): boolean {
  const outlinePrimary =
    style.outlineWidth === "2px" &&
    style.outlineStyle === "solid" &&
    style.outlineColor === PRIMARY_RGB;
  const borderPrimaryDarkWithOutline =
    style.borderTopColor === PRIMARY_DARK_RGB &&
    style.outlineWidth === "2px" &&
    style.outlineStyle === "solid";
  const noCobaltGlow = !style.boxShadow.includes("27, 73, 128");
  return (
    (outlinePrimary || borderPrimaryDarkWithOutline) &&
    transformIsIdentity(style.transform) &&
    noCobaltGlow
  );
}

async function focusFieldByKeyboard(page: Page, locator: Locator): Promise<void> {
  await locator.scrollIntoViewIfNeeded();
  await locator.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
}

async function readFocusStyle(locator: Locator): Promise<FocusStyle> {
  return (await locator.evaluate((el) => {
    const view = el.ownerDocument.defaultView;
    const cs = view?.getComputedStyle(el);
    return {
      outlineColor: cs?.outlineColor ?? "",
      outlineWidth: cs?.outlineWidth ?? "",
      outlineStyle: cs?.outlineStyle ?? "",
      borderTopColor: cs?.borderTopColor ?? "",
      boxShadow: cs?.boxShadow ?? "",
      transform: cs?.transform ?? "",
    };
  })) as FocusStyle;
}

type LegacyReport = {
  legacy: string[];
  submitWithoutSk: string[];
  skBtnCount: number;
};

async function legacyReport(page: Page): Promise<LegacyReport> {
  return (await page.evaluate(
    `(() => {
      const legacy = [];
      const submitWithoutSk = [];
      let skBtnCount = 0;
      for (const el of Array.from(document.querySelectorAll("*"))) {
        const raw = typeof el.className === "string" ? el.className : "";
        const classes = raw.split(/\\s+/).filter(Boolean);
        if (classes.includes("sk-btn")) skBtnCount += 1;
        for (const c of classes) {
          if (c === "button" || c.startsWith("button-")) {
            legacy.push(el.tagName.toLowerCase() + "." + c + " :: " + (el.textContent ?? "").trim().replace(/\\s+/g, " ").slice(0, 50));
          }
        }
        if (el.tagName === "BUTTON" && el.getAttribute("type") === "submit" && !classes.includes("sk-btn")) {
          submitWithoutSk.push((el.textContent ?? "").trim().replace(/\\s+/g, " ").slice(0, 50));
        }
      }
      return { legacy, submitWithoutSk, skBtnCount };
    })()`,
  )) as LegacyReport;
}

function expectCleanLegacy(label: string, report: LegacyReport): void {
  expect.soft(report.legacy, `${label}: legacy button/button-* classes`).toEqual([]);
  expect.soft(report.submitWithoutSk, `${label}: submit buttons without sk-btn`).toEqual([]);
  expect.soft(report.skBtnCount, `${label}: sk-btn element count`).toBeGreaterThan(0);
}

test("UX-01 tokens.css: new palette, one deduped :root, primary focus token", async ({
  request,
}) => {
  const response = await request.get("/assets/css/tokens.css");
  expect(response.status(), "tokens.css status").toBe(200);
  const css = await response.text();
  const topLevel = stripMediaBlocks(css);

  const bodies = [...topLevel.matchAll(/:root\s*\{([\s\S]*?)\}/g)].map((match) => match[1] ?? "");
  expect(bodies.length, "top-level :root block count in tokens.css").toBe(1);

  const props = bodies.flatMap((body) =>
    [...body.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1] ?? ""),
  );
  const duplicates = props.filter((name, index) => props.indexOf(name) !== index);
  expect(duplicates, "duplicate custom-property definitions in tokens.css").toEqual([]);

  const norm = normCss(topLevel);
  for (const [name, want] of Object.entries(PALETTE)) {
    const pattern = new RegExp(`${name}\\s*:\\s*${want}`);
    expect(pattern.test(norm), `${name}: ${want} in served tokens.css`).toBe(true);
  }
  expect(
    /--accent\s*:\s*#c99a3c/.test(norm) || /--gold\s*:\s*#c99a3c/.test(norm),
    "brass accent #C99A3C defined as --accent or --gold",
  ).toBe(true);

  expect(norm, "--focus token defined in tokens.css").toContain("--focus:");
  expect(
    norm.includes("2px solid var(--primary)") || norm.includes("2px solid #9c3b22"),
    "--focus is 2px solid primary (#9C3B22)",
  ).toBe(true);
});

test("UX-01 served CSS: zero cobalt string, no turquoise token, cobalt glow gone or unused", async ({
  request,
}) => {
  const texts: Record<string, string> = {};
  for (const path of ["/assets/css/tokens.css", "/assets/css/base.css"]) {
    const response = await request.get(path);
    expect(response.status(), `${path} status`).toBe(200);
    const css = await response.text();
    texts[path] = css;
    expect(/cobalt/i.test(css), `${path} must contain zero occurrences of "cobalt"`).toBe(false);
    expect(
      /--turquoise/i.test(css),
      `${path} must contain no --turquoise token or class (PLAN: turquoise removed entirely)`,
    ).toBe(false);
  }

  const tokensLower = (texts["/assets/css/tokens.css"] ?? "").toLowerCase();
  const baseLower = (texts["/assets/css/base.css"] ?? "").toLowerCase();
  const glowDefined = tokensLower.includes("--shadow-glow-cobalt:");
  const glowUsed = baseLower.includes("var(--shadow-glow-cobalt)");
  expect(glowDefined && glowUsed, "--shadow-glow-cobalt must be gone or unused").toBe(false);
});

test("UX-01 computed: :root palette resolves to the new values on home", async ({ page }) => {
  const problems = watchPage(page);
  await page.goto("/");
  await expectPageShell(page);

  const names = [...Object.keys(PALETTE), "--accent", "--gold", "--focus", "--focus-offset"];
  const tokens = (await page.evaluate(
    `(() => {
      const cs = getComputedStyle(document.documentElement);
      const raw = {};
      for (const n of ${JSON.stringify(names)}) raw[n] = cs.getPropertyValue(n).trim();
      const resolve = (value, depth) => {
        if (depth > 4) return value;
        return value.replace(/var\\((--[\\w-]+)\\)/g, (_m, dep) => resolve(raw[dep] ?? "", depth + 1));
      };
      const out = {};
      for (const n of ${JSON.stringify(names)}) out[n] = resolve(raw[n] ?? "", 0);
      return out;
    })()`,
  )) as Record<string, string>;

  for (const [name, want] of Object.entries(PALETTE)) {
    expect(normToken(tokens[name] ?? ""), `${name} computed`).toBe(normToken(want));
  }

  const brassValues = ["--accent", "--gold"]
    .map((name) => normToken(tokens[name] ?? ""))
    .filter((value) => value.length > 0);
  expect(
    brassValues.length,
    "a brass token (--accent or --gold) is defined",
  ).toBeGreaterThanOrEqual(1);
  for (const value of brassValues) {
    expect(value, "brass token computed value").toBe(normToken(BRASS));
  }

  const focus = normToken(tokens["--focus"] ?? "");
  expect(focus.includes("2pxsolid"), "--focus computed width/style").toBe(true);
  expect(focus.includes("#9c3b22"), "--focus computed colour is primary #9C3B22").toBe(true);
  expect(normToken(tokens["--focus-offset"] ?? ""), "--focus-offset computed").toBe("2px");

  expectNoPageProblems(problems);
});

test("UX-01 focus: component text input on login shows primary focus, no lift", async ({
  page,
}) => {
  const problems = watchPage(page);
  await page.goto("/connexion");
  await expectPageShell(page);

  const email = page.getByLabel("Adresse e-mail");
  await expect(email).toBeVisible();
  await focusFieldByKeyboard(page, email);
  await expect
    .poll(async () => isPrimaryFocus(await readFocusStyle(email)), {
      timeout: 4000,
      message:
        "login email input: 2px solid primary outline (or primary-dark border with outline), no cobalt glow, no transform/lift",
    })
    .toBe(true);

  expectNoPageProblems(problems);
});

test("UX-01 focus: raw browse search input and category select show primary focus", async ({
  page,
}) => {
  const problems = watchPage(page);
  await page.goto("/annonces");
  await expectPageShell(page);

  const search = page.locator("#browse-q");
  await expect(search).toBeVisible();
  await focusFieldByKeyboard(page, search);
  await expect
    .poll(async () => isPrimaryFocus(await readFocusStyle(search)), {
      timeout: 4000,
      message: "browse search input (raw field): primary focus treatment, no cobalt glow, no lift",
    })
    .toBe(true);

  const category = page.locator("#browse-category");
  await expect(category).toBeVisible();
  await focusFieldByKeyboard(page, category);
  await expect
    .poll(async () => isPrimaryFocus(await readFocusStyle(category)), {
      timeout: 4000,
      message:
        "browse category select (raw field): primary focus treatment, no cobalt glow, no lift",
    })
    .toBe(true);

  expectNoPageProblems(problems);
});

test("UX-01 focus: seller description textarea shows primary focus, no lift", async ({ page }) => {
  const problems = watchPage(page);
  await login(page, E2E_LISTING_EMPTY_SELLER_EMAIL, E2E_LISTING_PASSWORD);
  await page.goto("/vendre/annonces/nouvelle");
  await expectPageShell(page);

  const description = page.locator("#listing-description");
  await expect(description).toBeVisible();
  await focusFieldByKeyboard(page, description);
  await expect
    .poll(async () => isPrimaryFocus(await readFocusStyle(description)), {
      timeout: 4000,
      message: "seller description textarea: primary focus treatment, no cobalt glow, no lift",
    })
    .toBe(true);

  expectNoPageProblems(problems);
});

test("UX-01 legacy buttons: anon home/browse/login/register have no legacy classes, submits carry sk-btn", async ({
  page,
}) => {
  const problems = watchPage(page);
  const pages: [string, string][] = [
    ["home", "/"],
    ["browse", "/annonces"],
    ["login", "/connexion"],
    ["register", "/inscription"],
  ];
  for (const [label, path] of pages) {
    await page.goto(path);
    await expectPageShell(page);
    expectCleanLegacy(label, await legacyReport(page));
  }
  expectNoPageProblems(problems);
});

test("UX-01 legacy buttons: wallet page (logged in) has no legacy classes", async ({
  page,
}, testInfo) => {
  const problems = watchPage(page);
  await login(page, walletEmailFor(testInfo), E2E_WALLET_PASSWORD);
  await page.goto("/portefeuille");
  await expectPageShell(page);
  expectCleanLegacy("wallet", await legacyReport(page));
  expectNoPageProblems(problems);
});

test("UX-01 legacy buttons: seller create page (logged in) has no legacy classes", async ({
  page,
}) => {
  const problems = watchPage(page);
  await login(page, E2E_LISTING_EMPTY_SELLER_EMAIL, E2E_LISTING_PASSWORD);
  await page.goto("/vendre/annonces/nouvelle");
  await expectPageShell(page);
  expectCleanLegacy("seller create", await legacyReport(page));
  expectNoPageProblems(problems);
});

test("UX-01 fields: browse category select renders with sk-select", async ({ page }) => {
  await page.goto("/annonces");
  await expectPageShell(page);

  const select = page.locator("#browse-category");
  await expect(select).toBeVisible();
  const classes = ((await select.evaluate((el) => el.className)) as string)
    .split(/\s+/)
    .filter(Boolean);
  expect(classes, "browse category select classes").toContain("sk-select");
});

test("UX-01 fields: KYC document-type select renders with sk-select", async ({ page }) => {
  await login(page, E2E_LISTING_NON_KYC_EMAIL, E2E_LISTING_PASSWORD);
  await expectPageShell(page);

  const select = page.locator("#id_type");
  await expect(select).toBeVisible();
  const classes = ((await select.evaluate((el) => el.className)) as string)
    .split(/\s+/)
    .filter(Boolean);
  expect(classes, "KYC id_type select classes").toContain("sk-select");

  const nameClasses = ((await page.locator("#full_name").evaluate((el) => el.className)) as string)
    .split(/\s+/)
    .filter(Boolean);
  expect(nameClasses, "KYC full_name TextField classes").toContain("sk-input");
});

test("UX-01 fields: seller category/condition selects and description textarea render sk classes", async ({
  page,
}) => {
  await login(page, E2E_LISTING_EMPTY_SELLER_EMAIL, E2E_LISTING_PASSWORD);
  await page.goto("/vendre/annonces/nouvelle");
  await expectPageShell(page);

  const classTokens = async (selector: string): Promise<string[]> => {
    const locator = page.locator(selector);
    await expect(locator).toBeVisible();
    return ((await locator.evaluate((el) => el.className)) as string).split(/\s+/).filter(Boolean);
  };

  expect
    .soft(await classTokens("#listing-category"), "seller category select classes")
    .toContain("sk-select");
  expect
    .soft(await classTokens("#listing-condition"), "seller condition select classes")
    .toContain("sk-select");
  expect
    .soft(await classTokens("#listing-description"), "seller description textarea classes")
    .toContain("sk-textarea");
});
