import { createHash } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, type TestInfo, test } from "@playwright/test";
import {
  E2E_ADMIN_EMAIL,
  E2E_ADMIN_PASSWORD,
  E2E_BASE_URL,
  E2E_WALLET_FLOW_CHROMIUM_EMAIL,
  E2E_WALLET_FLOW_MOBILE_EMAIL,
  E2E_WALLET_PASSWORD,
} from "./env.js";
import { expectNoPageProblems, expectPageShell, login, watchPage } from "./support.js";

// UI-01 — Tester-owned red tests for the `frontend_ex` perfect-copy + UX pass.
// Written from PLAN.md §11.2 (incl. the M8 adoption note), TASKS.md UI-01 and
// the reference design in frontend_ex/souk_palais_zellige_marketplace.html
// (tokens :root, sk-* keyframes, renderHome stats/parallax, showToast,
// openModal, countUp, pointerdown ripple, #sk-to-top). Implementation
// agnostic where the brief allows: named hooks are [data-parallax],
// [data-count], [data-reveal]/listing cards, .toast, dialog.confirm-dialog,
// .skip-link, the header "Menu" toggle, aria-current, and the header logout
// form (its action is discovered from the DOM, never assumed).
// Decisions recorded for the manager:
// - Focus ring is pinned behaviorally (keyboard Tab loop); the --focus token
//   is pinned as a secondary assertion in the tokens test.
// - Frieze drift is pinned on the .frieze element OR its ::before (the ex
//   design animates ::before; a direct element animation also satisfies it).
// - Toast pause-on-hover is pinned with a real >6s hover wait (deterministic:
//   hover happens immediately after the toast appears, well inside the 6s
//   auto-dismiss window armed on page load) — see the separate hover test.
// - Dialog ::backdrop is evaluated via getComputedStyle(el, "::backdrop");
//   Chrome exposes it reliably for an open modal dialog.
// - expectPageShell (support.ts) is left untouched per the brief; its skip
//   link visibility assertion still holds for the ex pattern (fixed/offscreen
//   or 1px-clipped element keeps a non-empty bounding box).
// UX-01 supersession (2026-12-15): the ex/cobalt palette pins below are
// replaced equal-strength by the amended PLAN §11.2 palette pins (exact new
// hex values; cobalt/turquoise asserted absent; primary focus rgb(156, 59,
// 34)). Gold-family token names are resolved through the brass value
// #C99A3C (--accent and/or --gold) rather than assumed renamed. The toast and
// modal colour pins substitute the new night/accent hues at the retained
// alphas because PLAN §11.2 gives the solid hex values, not rgba variants.

function normToken(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, "");
}

function normFrText(value: string): string {
  // \s matches regular space, NBSP and narrow NBSP (fr grouping separators).
  return value.replace(/\s+/g, " ").trim();
}

function walletEmailFor(testInfo: TestInfo): string {
  return testInfo.project.name === "mobile"
    ? E2E_WALLET_FLOW_MOBILE_EMAIL
    : E2E_WALLET_FLOW_CHROMIUM_EMAIL;
}

// UX-02 supersession: the header wallet pill must render its final text
// immediately (no count-up), pinned stronger in ux-header.spec.ts (sampled
// first-paint == final). This helper therefore keeps its exact final-value
// poll for the hero stat counters only — same >=1 row and same fr-MA final
// formatting — and no longer treats the pill's [data-count] as a count-up.
async function expectCountUpsFinal(page: Page, timeoutMs: number): Promise<void> {
  await expect
    .poll(
      async () => {
        const rows = (await page.evaluate(
          "Array.from(document.querySelectorAll('.sk-stat-num[data-count]')).map((el) => ({ target: el.getAttribute('data-count'), text: el.textContent }))",
        )) as { target: string | null; text: string | null }[];
        return (
          rows.length >= 1 &&
          rows.every(
            (row) =>
              row.target !== null &&
              normFrText(row.text ?? "") ===
                normFrText(new Intl.NumberFormat("fr-MA").format(Number(row.target))),
          )
        );
      },
      { timeout: timeoutMs },
    )
    .toBe(true);
}

async function parallaxTransforms(page: Page): Promise<string[]> {
  return (await page.evaluate(
    "Array.from(document.querySelectorAll('[data-parallax]')).map((el) => getComputedStyle(el).transform)",
  )) as string[];
}

async function heroArchTransforms(page: Page): Promise<string[]> {
  return (await page.evaluate(
    "Array.from(document.querySelectorAll('.sk-hero .sk-hero-arch-img')).map((el) => getComputedStyle(el).transform)",
  )) as string[];
}

async function heroBox(
  page: Page,
): Promise<{ x: number; y: number; width: number; height: number }> {
  const hero = page
    .locator("section")
    .filter({ has: page.getByRole("heading", { level: 1 }) })
    .first();
  await expect(hero).toBeVisible();
  const box = await hero.boundingBox();
  if (box === null) {
    throw new Error("hero section has no bounding box");
  }
  return box;
}

async function driveWalletTopupToast(page: Page, testInfo: TestInfo) {
  await login(page, walletEmailFor(testInfo), E2E_WALLET_PASSWORD);
  await page.goto("/portefeuille");
  await expectPageShell(page);
  const topup = page.locator("form").filter({ has: page.getByLabel("Montant (MAD)").first() });
  await topup.getByLabel("Montant (MAD)").first().fill("1000");
  await topup.getByRole("button", { name: "Ajouter des MAD de démonstration" }).click();
  const toast = page.locator(".toast");
  await expect(toast).toBeVisible();
  return toast;
}

type LogoutFormInfo = {
  action: string | null;
  method: string;
  hasCsrf: boolean;
} | null;

async function discoverLogoutForm(page: Page): Promise<LogoutFormInfo> {
  return page.locator("header").evaluate((header) => {
    const buttons = [...header.querySelectorAll("button")];
    const button = buttons.find(
      (candidate) =>
        (candidate.textContent ?? "").includes("Déconnexion") ||
        (candidate.getAttribute("aria-label") ?? "").includes("Déconnexion"),
    );
    if (button === undefined) {
      return null;
    }
    const form = button.closest("form");
    if (form === null) {
      return null;
    }
    return {
      action: form.getAttribute("action"),
      method: (form.getAttribute("method") ?? "get").toLowerCase(),
      hasCsrf: form.querySelector('input[name="csrf_token"]') !== null,
    };
  });
}

test("UX-01 tokens: :root palette matches the new palette exactly", async ({ page }) => {
  const problems = watchPage(page);
  await page.goto("/");
  await expectPageShell(page);

  const names = [
    "--bg",
    "--surface",
    "--ink",
    "--primary",
    "--primary-dark",
    "--secondary",
    "--accent",
    "--gold",
    "--danger",
    "--success",
    "--night",
    "--night-ink",
    "--border",
    "--muted",
    "--cobalt",
    "--cobalt-dark",
    "--turquoise",
    "--focus",
    "--focus-offset",
  ];
  const tokens = (await page.evaluate(
    `(() => {
      const cs = getComputedStyle(document.documentElement);
      const out = {};
      for (const n of ${JSON.stringify(names)}) out[n] = cs.getPropertyValue(n);
      return out;
    })()`,
  )) as Record<string, string>;

  // UX-01 replacements (equal-strength, exact new values from PLAN §11.2):
  // cobalt->primary, cobalt-dark->primary-dark, turquoise->secondary,
  // emerald->success, gold-dark/ochre->brass accent, surface-tint->surface,
  // border-strong->border. The gold-hairline rgba pin has no exact PLAN
  // successor value and is replaced by the brass + cobalt-absence pins below.
  const expected: Record<string, string> = {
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
    "--focus-offset": "2px",
  };
  for (const [name, want] of Object.entries(expected)) {
    expect(normToken(tokens[name] ?? ""), name).toBe(normToken(want));
  }
  const resolveToken = (name: string, depth = 0): string => {
    const raw = tokens[name] ?? "";
    if (depth > 4) {
      return raw;
    }
    return raw.replace(/var\((--[\w-]+)\)/g, (_match, dep: string) => resolveToken(dep, depth + 1));
  };
  const brassValues = ["--accent", "--gold"]
    .map((name) => normToken(resolveToken(name)))
    .filter((value) => value.length > 0);
  expect(
    brassValues.length,
    "a brass token (--accent or --gold) is defined",
  ).toBeGreaterThanOrEqual(1);
  for (const value of brassValues) {
    expect(value, "brass token computed value").toBe(normToken("#c99a3c"));
  }
  for (const gone of ["--cobalt", "--cobalt-dark", "--turquoise"]) {
    expect(normToken(resolveToken(gone)), `${gone} computed (must be removed)`).toBe("");
  }
  const focusRaw = normToken(tokens["--focus"] ?? "");
  const focus = normToken(resolveToken("--focus"));
  expect(focus.includes("2pxsolid"), "--focus width").toBe(true);
  expect(
    focusRaw.includes("var(--primary)") ||
      focus.includes("#9c3b22") ||
      focus.includes("rgb(156,59,34)"),
    "--focus color must reference primary #9C3B22",
  ).toBe(true);
  expect(
    focusRaw.includes("cobalt") || focus.includes("#1b4980") || focus.includes("27,73,128"),
    "--focus must not reference cobalt",
  ).toBe(false);

  expectNoPageProblems(problems);
});

test("UX-01 focus ring: keyboard focus shows a 2px solid primary outline", async ({ page }) => {
  await page.goto("/");
  await expectPageShell(page);
  await page.evaluate("window.scrollTo(0, 0)");

  let found: { tag: string; color: string; width: string; style: string } | null = null;
  for (let attempt = 0; attempt < 15 && found === null; attempt += 1) {
    await page.keyboard.press("Tab");
    const info = (await page.evaluate(
      "(() => { const a = document.activeElement; if (!a || a === document.body) return null; const cs = getComputedStyle(a); return { tag: a.tagName, color: cs.outlineColor, width: cs.outlineWidth, style: cs.outlineStyle }; })()",
    )) as { tag: string; color: string; width: string; style: string } | null;
    if (
      info !== null &&
      info.width === "2px" &&
      info.style === "solid" &&
      info.color === "rgb(156, 59, 34)"
    ) {
      found = info;
    }
  }
  expect(found, "a keyboard-focused element with a 2px solid primary outline").not.toBeNull();
});

test("UI-01 fonts: self-hosted woff2 files exist and are distinct per weight", async ({
  request,
}) => {
  const families: Record<string, string[]> = {
    Cinzel: ["Cinzel-400.woff2", "Cinzel-600.woff2", "Cinzel-700.woff2"],
    Inter: ["Inter-400.woff2", "Inter-500.woff2", "Inter-600.woff2", "Inter-700.woff2"],
    "Cormorant Garamond": ["CormorantGaramond-600.woff2", "CormorantGaramond-600-italic.woff2"],
  };
  for (const [family, files] of Object.entries(families)) {
    const hashes: string[] = [];
    for (const file of files) {
      const response = await request.get(`/assets/fonts/${file}`);
      expect(response.status(), `${file} status`).toBe(200);
      const body = await response.body();
      expect(body.length, `${file} non-empty`).toBeGreaterThan(0);
      hashes.push(createHash("sha256").update(body).digest("hex"));
    }
    expect(new Set(hashes).size, `${family} files must be distinct per weight`).toBe(hashes.length);
  }
});

test("UI-01 fonts: faces load on home with zero external font requests", async ({ page }) => {
  const externalFontRequests: string[] = [];
  page.on("request", (req) => {
    if (/fonts\.(googleapis|gstatic)\.com/.test(req.url())) {
      externalFontRequests.push(req.url());
    }
  });
  await page.goto("/");
  await expectPageShell(page);
  await page.evaluate("document.fonts.ready");

  const specs = ["700 16px Cinzel", "500 16px Inter", "italic 600 16px 'Cormorant Garamond'"];
  await page.evaluate(`Promise.all(${JSON.stringify(specs)}.map((s) => document.fonts.load(s)))`);
  const checks = (await page.evaluate(
    `${JSON.stringify(specs)}.map((s) => document.fonts.check(s))`,
  )) as boolean[];
  for (const [index, spec] of specs.entries()) {
    expect(checks[index], `document.fonts.check("${spec}")`).toBe(true);
  }
  expect(externalFontRequests, "external font requests").toEqual([]);
});

// UX-04 supersession (manager-pulled-forward, 2026-12-15): hero parallax is
// removed, so the ex follow-the-pointer pin is replaced equal-strength by a
// no-drift pin. Strength preserved: Cinzel h1 assertion unchanged; at least
// 2 hero photo layers required (same >=2 count threshold, now counted by the
// stable .sk-hero-arch-img class so the pin survives removal of the
// data-parallax attribute) and every layer's computed transform must be
// identical before vs after pointer movement to both hero extremes (the old
// pin required some layer's transform to change after one move; the double
// rAF settle mirrors the reduced-motion pin below). RED on the chromium
// (fine-pointer) project while parallax is present; the mobile
// (coarse-pointer) project is already drift-free because the old
// parallax.js ignored coarse pointers.
test("UI-01 hero: title uses Cinzel and photo layers do not drift", async ({ page }) => {
  const problems = watchPage(page);
  await page.goto("/");
  await expectPageShell(page);

  const title = page.getByRole("heading", { level: 1 }).first();
  const fontFamily = await title.evaluate(
    (el) => el.ownerDocument.defaultView?.getComputedStyle(el).fontFamily,
  );
  expect(fontFamily, "hero h1 font-family").toContain("Cinzel");

  const hero = page
    .locator("section")
    .filter({ has: page.getByRole("heading", { level: 1 }) })
    .first();
  await expect
    .poll(() => hero.locator(".sk-hero-arch-img").count(), { timeout: 5000 })
    .toBeGreaterThanOrEqual(2);
  const initialCount = await hero.locator(".sk-hero-arch-img").count();
  expect(
    initialCount,
    "at least 2 .sk-hero-arch-img photo layers inside the hero",
  ).toBeGreaterThanOrEqual(2);

  const box = await heroBox(page);
  const initial = await heroArchTransforms(page);
  expect(initial, "hero arch layer transforms captured").toHaveLength(initialCount);
  await page.mouse.move(box.x + box.width * 0.1, box.y + box.height * 0.3);
  await page.mouse.move(box.x + box.width * 0.9, box.y + box.height * 0.9);
  (await page.evaluate(
    "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
  )) as unknown;
  const after = await heroArchTransforms(page);
  expect(after, "hero arch layer transforms must not drift with the pointer").toEqual(initial);

  expectNoPageProblems(problems);
});

test("UI-01 reveal: listing cards animate in and end fully visible after scroll", async ({
  page,
}) => {
  await page.goto("/");
  await expectPageShell(page);

  const card = page.locator(".listing-card").first();
  await expect(card).toBeVisible();

  const animated = (await page.evaluate(
    "Array.from(document.querySelectorAll('[data-reveal], .listing-card')).slice(0, 12).map((el) => getComputedStyle(el).animationName)",
  )) as string[];
  expect(
    animated.some((name) => /reveal|fade-up/i.test(name)),
    `an entrance animation-name containing reveal/fade-up (got ${animated.join(", ")})`,
  ).toBe(true);

  await card.scrollIntoViewIfNeeded();
  await expect
    .poll(
      async () => card.evaluate((el) => el.ownerDocument.defaultView?.getComputedStyle(el).opacity),
      { timeout: 5000 },
    )
    .toBe("1");
});

test("UI-01 count-up: hero stats count up to their fr-MA targets", async ({ page }) => {
  await page.goto("/");
  await expectPageShell(page);
  await expectCountUpsFinal(page, 6000);
});

test("UI-01 ripple: pointerdown on a primary button creates a span that is removed", async ({
  page,
}) => {
  await page.goto("/");
  await expectPageShell(page);

  const button = page.locator(".hero-search button[type='submit']");
  await expect(button).toBeVisible();
  const spanCount = () => button.evaluate((el) => el.querySelectorAll("span").length);
  const before = await spanCount();

  await button.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const view = el.ownerDocument.defaultView;
    if (view === null) throw new Error("no default view");
    el.dispatchEvent(
      new view.PointerEvent("pointerdown", {
        bubbles: true,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
      }),
    );
  });
  await expect.poll(spanCount, { timeout: 3000 }).toBeGreaterThan(before);
  await expect.poll(spanCount, { timeout: 4000 }).toBe(before);
});

test("UI-01 back-to-top: hidden at rest, appears on scroll, returns to top on click", async ({
  page,
}) => {
  await page.goto("/");
  await expectPageShell(page);

  const fab = page.getByRole("button", { name: "Retour en haut de page" });
  await expect(fab).toHaveCount(1);
  const rest = await fab.evaluate((el) => {
    const cs = el.ownerDocument.defaultView?.getComputedStyle(el);
    return { opacity: cs?.opacity, pointerEvents: cs?.pointerEvents, visibility: cs?.visibility };
  });
  const restHidden =
    rest.opacity === "0" || rest.pointerEvents === "none" || !(await fab.isVisible());
  expect(restHidden, "back-to-top must be hidden at scrollY 0").toBe(true);

  await page.evaluate("window.scrollTo(0, 1000)");
  await expect
    .poll(() => fab.evaluate((el) => el.ownerDocument.defaultView?.getComputedStyle(el).opacity), {
      timeout: 5000,
    })
    .toBe("1");

  await fab.click();
  await expect
    .poll(() => page.evaluate("window.scrollY"), { timeout: 6000 })
    .toBeLessThanOrEqual(5);
});

test("UI-01 frieze: the frieze drift animation is present", async ({ page }) => {
  await page.goto("/");
  await expectPageShell(page);

  const info = await page
    .locator(".frieze")
    .first()
    .evaluate((el) => {
      const view = el.ownerDocument.defaultView;
      const own = view?.getComputedStyle(el);
      const before = view?.getComputedStyle(el, "::before");
      return {
        names: `${own?.animationName ?? ""} ${before?.animationName ?? ""}`,
        durations: [own?.animationDuration ?? "", before?.animationDuration ?? ""],
      };
    });
  expect(info.names, "frieze element or ::before animation-name").toContain("frieze");
  const maxDuration = Math.max(...info.durations.map((d) => Number.parseFloat(d) || 0));
  expect(maxDuration, "frieze animation duration").toBeGreaterThan(0);
});

test("UI-01 card hover: hovering a listing card lifts it", async ({ page }) => {
  await page.goto("/");
  await expectPageShell(page);

  const card = page.locator(".listing-card").first();
  await expect(card).toBeVisible();
  const rest = await card.evaluate(
    (el) => el.ownerDocument.defaultView?.getComputedStyle(el).transform,
  );
  await card.hover();
  await expect
    .poll(
      () => card.evaluate((el) => el.ownerDocument.defaultView?.getComputedStyle(el).transform),
      {
        timeout: 4000,
      },
    )
    .not.toBe(rest);
});

test("UI-01 toast: night/gold choreography, count-bar and a working close button", async ({
  page,
}, testInfo) => {
  const toast = await driveWalletTopupToast(page, testInfo);

  const style = await toast.evaluate((el) => {
    const view = el.ownerDocument.defaultView;
    const cs = view?.getComputedStyle(el);
    const after = view?.getComputedStyle(el, "::after");
    return {
      background: cs?.backgroundColor,
      borderLeftWidth: cs?.borderLeftWidth,
      borderLeftColor: cs?.borderLeftColor,
      animationName: cs?.animationName,
      afterAnimationName: after?.animationName,
    };
  });
  // UX-01: night #1C1A17 and brass accent #C99A3C replace the ex night/gold hexes.
  expect(style.background, "toast background (night #1C1A17)").toBe("rgb(28, 26, 23)");
  expect(style.borderLeftWidth, "toast brass left border width").toBe("4px");
  expect(style.borderLeftColor, "toast brass left border color").toBe("rgb(201, 154, 60)");
  expect(style.animationName, "toast entrance animation").toContain("toast-in");
  expect(style.afterAnimationName, "toast count-bar animation").toContain("count-bar");

  const close = toast.getByRole("button", { name: "Fermer la notification" });
  await expect(close).toBeVisible();
  await close.click();
  await expect(toast).toBeHidden({ timeout: 5000 });
});

test("UI-01 toast pause: hovering pauses auto-dismiss beyond the 6s window", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  const toast = await driveWalletTopupToast(page, testInfo);
  const startedAt = Date.now();
  await toast.hover();
  await expect
    .poll(async () => (await toast.isVisible()) && Date.now() - startedAt > 6500, { timeout: 9000 })
    .toBe(true);
});

test("UI-01 modal: confirm dialog animation, ex border treatment and focus return", async ({
  page,
}) => {
  const problems = watchPage(page);
  await login(page, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD);
  await page.goto("/admin/demo");
  await expectPageShell(page);

  const trigger = page.getByRole("button", { name: /Réinitialiser la démo/ });
  await trigger.focus();
  await trigger.click();
  const dialog = page.locator("dialog.confirm-dialog");
  await expect(dialog).toBeVisible();

  const style = await dialog.evaluate((el) => {
    const view = el.ownerDocument.defaultView;
    const cs = view?.getComputedStyle(el);
    const backdrop = view?.getComputedStyle(el, "::backdrop");
    return {
      animationName: cs?.animationName,
      borderTopWidth: cs?.borderTopWidth,
      borderTopColor: cs?.borderTopColor,
      borderRadius: cs?.borderTopLeftRadius,
      boxShadow: cs?.boxShadow,
      backdropBackground: backdrop?.backgroundColor,
    };
  });
  expect(style.animationName, "dialog entrance animation").toContain("modal-in");
  // Blink snaps any 1.5px used border width to 1px in getComputedStyle
  // (Chromium isolation experiments: inline/stylesheet/calc/pt, DSF 1/2/3),
  // so "1.5px" is unreachable for the ex `border: 1.5px solid ...` source.
  expect(["1px", "1.5px"]).toContain(style.borderTopWidth);
  // UX-01: brass hairline = new accent hue at the retained 0.36 alpha.
  expect(style.borderTopColor, "dialog border color (brass hairline)").toBe(
    "rgba(201, 154, 60, 0.36)",
  );
  expect(style.borderRadius, "dialog radius").toBe("16px");
  expect(style.boxShadow, "dialog overlay shadow").toContain("54px");
  // UX-01: backdrop follows the new night #1C1A17 hue (alpha retained).
  expect(style.backdropBackground, "dialog backdrop (dark night)").toMatch(/^rgba\(28, 26, 23,/);

  await dialog.getByRole("button", { name: "Annuler" }).click();
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();

  expectNoPageProblems(problems);
});

test("UI-01 skip link: hidden at rest, visible on keyboard focus", async ({ page }) => {
  await page.goto("/");

  const skip = page.locator("a.skip-link");
  await expect(skip).toHaveCount(1);
  const restBox = await skip.boundingBox();
  const restHidden = restBox === null || restBox.height <= 1 || restBox.y + restBox.height <= 0;
  expect(restHidden, "skip link must be visually hidden at rest").toBe(true);

  await page.keyboard.press("Tab");
  const focusedClass = (await page.evaluate(
    "document.activeElement ? String(document.activeElement.className) : ''",
  )) as string;
  expect(focusedClass, "first Tab stop must be the skip link").toContain("skip-link");

  await expect
    .poll(
      async () => {
        const box = await skip.boundingBox();
        return box !== null && box.y >= 0 && box.height > 1;
      },
      { timeout: 5000 },
    )
    .toBe(true);
});

test("UI-01 mobile nav: closed at 390px, toggle opens it, Escape closes it", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expectPageShell(page);

  const toggle = page.locator("header").getByText("Menu", { exact: true });
  await expect(toggle).toBeVisible();
  const list = page.locator("header .nav-list").first();
  await expect(list).toBeHidden();

  await toggle.click();
  await expect(list).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(list).toBeHidden({ timeout: 5000 });
});

// UX-02 supersession: aria-current must be server-rendered, not set by
// JS. The raw-HTML assertions below are added equal-strength on top of
// the original browser assertions, which are kept unchanged.
test("UX-02 aria-current: Explorer is SSR-current on /annonces only", async ({ page }) => {
  const explorerTag = (html: string): string | null => {
    const anchors = /<a\b[^>]*href="\/annonces"[^>]*>([\s\S]*?)<\/a>/g;
    for (const match of html.matchAll(anchors)) {
      if (/Explorer/.test(match[1] ?? "")) {
        return match[0].slice(0, match[0].indexOf(">") + 1);
      }
    }
    return null;
  };
  const ssrAnnonces = explorerTag(await (await page.request.get("/annonces")).text());
  expect(ssrAnnonces, "SSR Explorer anchor on /annonces").not.toBeNull();
  expect(ssrAnnonces ?? "", "SSR Explorer carries aria-current on /annonces").toContain(
    'aria-current="page"',
  );
  const ssrHome = explorerTag(await (await page.request.get("/")).text());
  expect(ssrHome, "SSR Explorer anchor on /").not.toBeNull();
  expect(ssrHome ?? "", "SSR Explorer is not current on /").not.toContain('aria-current="page"');

  const explorer = page.locator('header nav a[href="/annonces"]');

  await page.goto("/annonces");
  await expectPageShell(page);
  await expect(explorer).toHaveAttribute("aria-current", "page");

  await page.goto("/");
  const onHome = await explorer.getAttribute("aria-current");
  expect(onHome, "Explorer must not be aria-current on /").not.toBe("page");
});

// UX-02 supersession: the named-user pin is strengthened from "name text
// visible anywhere in the header" to "name visible inside the /compte
// account link"; the logout-form and logout-flow assertions below are
// unchanged.
test("UX-02 header identity and page logout: /compte name link, logout form logs out", async ({
  page,
}, testInfo) => {
  const problems = watchPage(page);
  await login(page, walletEmailFor(testInfo), E2E_WALLET_PASSWORD);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expectPageShell(page);

  const userName =
    testInfo.project.name === "mobile" ? "Portefeuille Mobile" : "Portefeuille Chromium";
  await expect(page.locator("header").getByText(userName, { exact: true })).toBeVisible();
  const accountLink = page.locator("header").locator('a[href="/compte"]');
  await expect(accountLink, "header account link to /compte").toHaveCount(1);
  await expect(accountLink).toBeVisible();
  await expect(accountLink.getByText(userName, { exact: true })).toBeVisible();

  const logoutButton = page.locator("header").getByRole("button", { name: /Déconnexion/ });
  await expect(logoutButton).toBeVisible();
  const form = await discoverLogoutForm(page);
  expect(form, "header logout form").not.toBeNull();
  if (form === null) {
    throw new Error("header logout form is missing");
  }
  expect(form.method, "logout form method").toBe("post");
  expect(form.hasCsrf, "logout form carries csrf_token").toBe(true);

  await logoutButton.click();
  await expect
    .poll(() => page.evaluate("window.location.pathname"), { timeout: 6000 })
    .toMatch(/^\/(connexion)?$/);

  await page.goto("/portefeuille");
  await expect(page).toHaveURL(/\/connexion(?:[?#]|$)/);

  expectNoPageProblems(problems);
});

test("UI-01 logout CSRF: POST without csrf_token is 403 and the session survives", async ({
  page,
}, testInfo) => {
  await login(page, walletEmailFor(testInfo), E2E_WALLET_PASSWORD);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");

  const form = await discoverLogoutForm(page);
  expect(form, "header logout form").not.toBeNull();
  if (form === null || form.action === null) {
    throw new Error("header logout form action is missing");
  }
  const url = new URL(form.action, E2E_BASE_URL).toString();
  const response = await page.request.post(url, { form: {}, maxRedirects: 0 });
  expect(response.status(), "logout POST without csrf_token").toBe(403);

  await page.goto("/portefeuille");
  await expect(page).toHaveURL(/\/portefeuille(?:[?#]|$)/);
  await expectPageShell(page);
});

test("UI-01 admin link: signed-in admin header link points to /admin", async ({ page }) => {
  await login(page, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");

  const link = page.locator("header").getByRole("link", { name: "Administration" });
  await expect(link).toHaveAttribute("href", "/admin");
});

test("UI-01 reduced motion: animations inert, count-up final, no parallax, no ripple", async ({
  browser,
}) => {
  const context = await browser.newContext({ reducedMotion: "reduce", baseURL: E2E_BASE_URL });
  const page = await context.newPage();
  try {
    await page.goto("/");
    const h1 = page.getByRole("heading", { level: 1 }).first();
    await expect(h1).toBeVisible();

    const durations = (await page.evaluate(
      "['.listing-card', 'h1', '.frieze', '.hero-night'].map((sel) => { const el = document.querySelector(sel); return el === null ? null : Number.parseFloat(getComputedStyle(el).animationDuration) || 0; }).filter((v) => v !== null)",
    )) as number[];
    expect(durations.length, "sampled elements").toBeGreaterThanOrEqual(3);
    for (const duration of durations) {
      expect(duration, "reduced-motion animation duration").toBeLessThanOrEqual(0.01);
    }

    await expectCountUpsFinal(page, 3000);

    const hero = page
      .locator("section")
      .filter({ has: page.getByRole("heading", { level: 1 }) })
      .first();
    const parallaxCount = await hero.locator("[data-parallax]").count();
    expect(
      parallaxCount,
      "parallax layers still exist under reduced motion",
    ).toBeGreaterThanOrEqual(2);

    const box = await heroBox(page);
    const initial = await parallaxTransforms(page);
    await page.mouse.move(box.x + box.width * 0.1, box.y + box.height * 0.3);
    await page.mouse.move(box.x + box.width * 0.9, box.y + box.height * 0.9);
    (await page.evaluate(
      "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
    )) as unknown;
    const after = await parallaxTransforms(page);
    expect(after, "parallax transforms must not change under reduced motion").toEqual(initial);

    const button = page.locator(".hero-search button[type='submit']");
    await expect(button).toBeVisible();
    const spanCount = () =>
      button.evaluate((el) => el.querySelectorAll("span").length) as Promise<number>;
    const before = await spanCount();
    await button.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const view = el.ownerDocument.defaultView;
      if (view === null) throw new Error("no default view");
      el.dispatchEvent(
        new view.PointerEvent("pointerdown", {
          bubbles: true,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
        }),
      );
    });
    expect(await spanCount(), "no ripple span persists under reduced motion").toBe(before);
  } finally {
    await context.close();
  }
});

test("UI-01 no-JS: listing cards are visible without JavaScript", async ({ browser }) => {
  const context = await browser.newContext({
    javaScriptEnabled: false,
    baseURL: E2E_BASE_URL,
  });
  const page = await context.newPage();
  try {
    await page.goto("/");
    const card = page.locator(".listing-card").first();
    await expect(card).toBeVisible();
    const opacity = await card.evaluate(
      (el) => el.ownerDocument.defaultView?.getComputedStyle(el).opacity,
    );
    expect(opacity, "card opacity without JS").toBe("1");
  } finally {
    await context.close();
  }
});

test("UI-01 home hygiene: no overflow at 390/768/1440, axe clean, no console errors", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const problems = watchPage(page);

  for (const width of [390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    await expectPageShell(page);
    const overflow = (await page.evaluate(
      "document.documentElement.scrollWidth - document.documentElement.clientWidth",
    )) as number;
    expect(overflow, `horizontal overflow at ${width}px`).toBeLessThanOrEqual(1);
  }

  const results = await new AxeBuilder({ page }).analyze();
  const serious = results.violations
    .filter((violation) => violation.impact === "serious" || violation.impact === "critical")
    .map((violation) => violation.id);
  expect(serious, "axe serious/critical violations on home").toEqual([]);

  const applicationConsoleErrors = problems.consoleErrors.filter(
    (message) => !message.includes("Applying inline style violates"),
  );
  expect(applicationConsoleErrors, "console errors").toEqual([]);
  expect(problems.failedRequests, "failed same-origin requests").toEqual([]);
});

// UI-02 Phase 1 — RED pins for the verbatim frontend_ex CSS port.
// Written from frontend_ex/souk_palais_zellige_marketplace.html <style>
// (lines 11-1244) and TASKS.md UI-02-P1; no production code is assumed.
// Pins are normalized CSS text (whitespace runs collapsed to one space,
// space before "{" removed, case folded) so verbatim copies match
// regardless of line wrapping, while selector/declaration text must
// match ex exactly. Verified against ex before pinning:
// - Every brief token string matches ex verbatim modulo case/whitespace
//   (rgba()/cubic-bezier() keep ", " separators in ex). Ex sets
//   --demo-banner-h: 44px; it is pinned prefix-only ("any value") per brief.
// - "@keyframes sk-spin {" is pinned distinctly from sk-spin-slow: after
//   normalization it is "@keyframes sk-spin{", never a prefix of slow.
// - Where the brief listed separate substrings, the exact combined ex
//   selector+declaration fragment is pinned instead (stat-card reveal,
//   frieze height, listing-card img zoom, btn sheen, reduced-motion sk-*).
test.describe("UI-02 Phase 1 — verbatim frontend_ex stylesheet", () => {
  function normCss(value: string): string {
    return value.replace(/\s+/g, " ").replace(/ \{/g, "{").trim().toLowerCase();
  }

  async function fetchNormCss(request: Page["request"], path: string): Promise<string> {
    const response = await request.get(path);
    expect(response.status(), `${path} status`).toBe(200);
    return normCss(await response.text());
  }

  test("UX-01 tokens.css: new palette tokens in served stylesheet", async ({ request }) => {
    const css = await fetchNormCss(request, "/assets/css/tokens.css");
    // UX-01 replacements (20 exact pins, count preserved): ex bg-sand/
    // surface-white/glaze and the cobalt/turquoise/emerald tints, danger-dark,
    // ochre and glow tokens have no exact amended-PLAN values and are
    // replaced by the core new-palette hex pins plus the brass, primary-focus
    // and cobalt/turquoise-absence assertions after the loop.
    const pins = [
      "--bg: #EFE7DA",
      "--surface: #FFFDF8",
      "--ink: #221D18",
      "--primary: #9C3B22",
      "--primary-dark: #7E2D18",
      "--secondary: #55663C",
      "--danger: #B3372E",
      "--success: #3E7A52",
      "--night: #1C1A17",
      "--night-ink: #F5EDDE",
      "--border: #E6DDD2",
      "--muted: #6B6259",
      "--demo-banner-h:",
      "--ease-glide: cubic-bezier(0.22, 1, 0.36, 1)",
      "--ease-settle: cubic-bezier(0.16, 1, 0.3, 1)",
      "--ease-spring: cubic-bezier(0.34, 1.48, 0.64, 1)",
      "--grain:",
      "--zellige-frieze:",
      "--zellige-frieze-night:",
      "--zellige-rosette-tile:",
    ];
    for (const pin of pins) {
      expect(css, pin).toContain(normCss(pin));
    }
    expect(
      /--accent\s*:\s*#c99a3c/.test(css) || /--gold\s*:\s*#c99a3c/.test(css),
      "brass accent #C99A3C in tokens.css",
    ).toBe(true);
    expect(css, "--focus token in tokens.css").toContain("--focus:");
    expect(
      css.includes("2px solid var(--primary)") || css.includes("2px solid #9c3b22"),
      "--focus is 2px solid primary in tokens.css",
    ).toBe(true);
    expect(/cobalt/i.test(css), "tokens.css must contain zero cobalt").toBe(false);
    expect(/--turquoise/i.test(css), "tokens.css must contain no --turquoise").toBe(false);
  });

  test("UI-02 Phase 1 base.css: all 17 ex sk-* keyframes verbatim", async ({ request }) => {
    const css = await fetchNormCss(request, "/assets/css/base.css");
    const names = [
      "sk-fade-up",
      "sk-reveal",
      "sk-pop-balance",
      "sk-pulse-gold",
      "sk-toast-in",
      "sk-modal-in",
      "sk-sheen",
      "sk-ripple",
      "sk-float",
      "sk-frieze-drift",
      "sk-pop-in",
      "sk-slide-in-right",
      "sk-step-pulse",
      "sk-spin-slow",
      "sk-spin",
      "sk-count-bar",
      "sk-glow-pulse",
    ];
    for (const name of names) {
      // "{" (post-normalization) keeps sk-spin distinct from sk-spin-slow.
      expect(css, `@keyframes ${name}`).toContain(normCss(`@keyframes ${name} {`));
    }
  });

  test("UI-02 Phase 1 base.css: .sk-stat-card horizontal reveal verbatim", async ({ request }) => {
    const css = await fetchNormCss(request, "/assets/css/base.css");
    const pin = ".sk-stat-card.sk-reveal { transform: translate3d(-24px, 0, 0); }";
    expect(css, pin).toContain(normCss(pin));
  });

  test("UI-02 Phase 1 base.css: .sk-frieze 28px height and drift verbatim", async ({ request }) => {
    const css = await fetchNormCss(request, "/assets/css/base.css");
    const pins = [
      ".sk-frieze { position: relative; display: block; height: 28px;",
      "animation: sk-frieze-drift 18s linear infinite;",
    ];
    for (const pin of pins) {
      expect(css, pin).toContain(normCss(pin));
    }
  });

  test("UI-02 Phase 1 base.css: .sk-listing-card image zoom verbatim", async ({ request }) => {
    const css = await fetchNormCss(request, "/assets/css/base.css");
    const pin = ".sk-listing-card:hover img { transform: scale3d(1.06, 1.06, 1); }";
    expect(css, pin).toContain(normCss(pin));
  });

  test("UI-02 Phase 1 base.css: dialog.sk-dialog verbatim", async ({ request }) => {
    const css = await fetchNormCss(request, "/assets/css/base.css");
    const pin = "dialog.sk-dialog { max-width: 560px;";
    expect(css, pin).toContain(normCss(pin));
  });

  test("UI-02 Phase 1 base.css: .sk-toast and .sk-toast-stack verbatim", async ({ request }) => {
    const css = await fetchNormCss(request, "/assets/css/base.css");
    const pins = [".sk-toast-stack { position: fixed;", ".sk-toast { position: relative;"];
    for (const pin of pins) {
      expect(css, pin).toContain(normCss(pin));
    }
  });

  test("UI-02 Phase 1 base.css: ex arch/tab/medallion/shimmer rules verbatim", async ({
    request,
  }) => {
    const css = await fetchNormCss(request, "/assets/css/base.css");
    const pins = [
      ".sk-hero-arch-img { position: absolute;",
      ".sk-cat-arch { display: block;",
      ".sk-medallion { flex: none; width: 48px; height: 48px;",
    ];
    for (const pin of pins) {
      expect(css, pin).toContain(normCss(pin));
    }
    // UX-01: vault-tab/shimmer declarations keep their exact border/colour
    // declarations; only the brass token name may be the legacy gold name or
    // its accent successor (exact brass value is pinned computed above).
    expect(css, ".sk-vault-tab brass hairline border").toMatch(
      /\.sk-vault-tab\s*\{\s*border:\s*1px solid var\((?:--gold-hairline|--accent-hairline|--accent)\)/,
    );
    expect(css, ".sk-shimmer-word brass colour").toMatch(
      /\.sk-shimmer-word\s*\{\s*color:\s*var\((?:--gold-strong|--accent-strong|--accent)\)/,
    );
  });

  test("UX-01 base.css: .sk-btn--primary sheen rule without the cobalt variant", async ({
    request,
  }) => {
    const css = await fetchNormCss(request, "/assets/css/base.css");
    // UX-01 replaces the ex combined selector pin (which named the removed
    // .sk-btn--cobalt variant) with the primary selector + exact sheen
    // declaration as separate pins, plus a cobalt-absence assertion.
    expect(css, ".sk-btn--primary sheen selector").toContain(
      normCss(".sk-btn--primary:hover:not(:disabled)::before"),
    );
    expect(css, "sk-sheen declaration").toContain(
      normCss("animation: sk-sheen 900ms var(--ease-glide);"),
    );
    expect(/cobalt/i.test(css), "base.css must contain zero cobalt").toBe(false);
  });

  test("UI-02 Phase 1 base.css: #sk-to-top and #sk-scroll-progress verbatim", async ({
    request,
  }) => {
    const css = await fetchNormCss(request, "/assets/css/base.css");
    const pins = ["#sk-to-top { position: fixed;", "#sk-scroll-progress { position: fixed;"];
    for (const pin of pins) {
      expect(css, pin).toContain(normCss(pin));
    }
  });

  test("UI-02 Phase 1 base.css: ex prefers-reduced-motion sk-* block verbatim", async ({
    request,
  }) => {
    const css = await fetchNormCss(request, "/assets/css/base.css");
    const pins = [
      "@media (prefers-reduced-motion: reduce)",
      ".sk-brand-rosette, .sk-frieze::before, .sk-medallion::after { animation: none !important; }",
    ];
    for (const pin of pins) {
      expect(css, pin).toContain(normCss(pin));
    }
  });

  test("UX-01 computed: --bg, --surface and --night-ink resolve on home", async ({ page }) => {
    await page.goto("/");
    await expectPageShell(page);
    const tokens = (await page.evaluate(
      `(() => {
        const cs = getComputedStyle(document.documentElement);
        return {
          "--bg": cs.getPropertyValue("--bg"),
          "--surface": cs.getPropertyValue("--surface"),
          "--night-ink": cs.getPropertyValue("--night-ink"),
        };
      })()`,
    )) as Record<string, string>;
    // UX-01: --bg/--surface replace the ex --bg-sand/--surface-glaze pins at
    // the exact new palette values; --night-ink is an added exact assertion.
    expect(normToken(tokens["--bg"] ?? ""), "--bg computed").toBe(normToken("#efe7da"));
    expect(normToken(tokens["--surface"] ?? ""), "--surface computed").toBe(normToken("#fffdf8"));
    expect(normToken(tokens["--night-ink"] ?? ""), "--night-ink computed").toBe(
      normToken("#f5edde"),
    );
  });
});
