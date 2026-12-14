import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import {
  E2E_BASE_URL,
  E2E_LISTING_HOME_ID,
  E2E_LISTING_HOME_TITLE,
  E2E_LISTING_MIN_EQUALS_ASK_ID,
  E2E_LISTING_MIN_EQUALS_ASK_TITLE,
  E2E_LISTING_PRICE_DROP_ID,
  E2E_LISTING_PRICE_DROP_TITLE,
  E2E_LISTING_XSS_DESCRIPTION,
  E2E_LISTING_XSS_ID,
  E2E_LISTING_XSS_TITLE,
  E2E_PUBLIC_SELLER_NAME,
} from "./env.js";
import { expectNoPageProblems, expectPageShell, watchPage } from "./support.js";

// M4-08 public listing pages contract:
// - Home shows active listing cards linking to /annonces/:id with title, current ask in AM,
//   city, French condition label, and an image with alt text.
// - Browse pins the French filter labels, options, query parameters, result count, pagination,
//   empty state, and browser history.
// - Detail pins title, price block, minimum, shipping, offer count, condition, city,
//   description, seller card, gallery, price-drop indicator, and anonymous entry points.
// - Unknown ids and stored XSS are safe; mobile has no horizontal overflow.

const BROWSER_STORAGE_TIMEOUT = { timeout: 10_000 };

function expectedBrowseUrl(page: Page): Promise<void> {
  return expect(page).toHaveURL((url) => {
    if (url.pathname !== "/annonces") {
      return false;
    }
    return (
      url.searchParams.get("q") === "Tapis" &&
      url.searchParams.get("category") === "maison" &&
      url.searchParams.get("condition") === "NEUF" &&
      url.searchParams.get("city") === "Marrakech" &&
      url.searchParams.get("min") === "100" &&
      url.searchParams.get("max") === "2000" &&
      url.searchParams.get("sort") === "price_asc"
    );
  }, BROWSER_STORAGE_TIMEOUT);
}

function anonymousEntryHref(href: string, listingId: string): void {
  const url = new URL(href, E2E_BASE_URL);
  expect(url.pathname).toBe("/connexion");
  expect(url.searchParams.get("next")).toBe(`/annonces/${listingId}`);
}

async function expectNoHorizontalOverflow(page: Page, path: string): Promise<void> {
  const overflow = (await page.evaluate(
    "document.documentElement.scrollWidth - document.documentElement.clientWidth",
  )) as number;
  expect(overflow, `horizontal overflow on ${path}`).toBeLessThanOrEqual(1);
}

test("home shows a public listing grid with linked cards and image alt text", async ({ page }) => {
  const problems = watchPage(page);
  await page.goto("/");
  await expectPageShell(page);

  const detailLink = page.locator(`main a[href="/annonces/${E2E_LISTING_HOME_ID}"]`).first();
  await expect(detailLink).toBeVisible();
  await expect(page.getByText(E2E_LISTING_HOME_TITLE).first()).toBeVisible();
  await expect(page.getByText(/1[.\s\u00a0\u202f]?250,00\s*AM/).first()).toBeVisible();
  await expect(page.getByText("Marrakech", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Neuf", { exact: true }).first()).toBeVisible();
  // Non-active listings never appear in the public grid.
  await expect(page.getByText(/Fauteuil en rotin/)).toHaveCount(0);
  await expect(page.getByText(/Machine à café/)).toHaveCount(0);
  await expect(page.getByText(/Livre ancien/)).toHaveCount(0);

  const images = page.locator('main img[src*="/media/listings/"]');
  expect(await images.count()).toBeGreaterThan(0);
  const firstAlt = await images.first().getAttribute("alt");
  expect(firstAlt?.trim().length ?? 0).toBeGreaterThan(0);

  expectNoPageProblems(problems);
});

test("browse pins the French filter labels, options, query params, and history", async ({
  page,
}) => {
  const problems = watchPage(page);
  await page.goto("/annonces");
  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { level: 1, name: "Explorer les annonces" }),
  ).toBeVisible();

  for (const label of [
    "Recherche",
    "Catégorie",
    "État",
    "Ville",
    "Prix min (MAD)",
    "Prix max (MAD)",
    "Trier par",
  ]) {
    await expect(page.getByLabel(label, { exact: true }).first()).toBeVisible();
  }

  const category = page.getByLabel("Catégorie", { exact: true });
  const condition = page.getByLabel("État", { exact: true });
  const city = page.getByLabel("Ville", { exact: true });
  const sort = page.getByLabel("Trier par", { exact: true });

  await expect(category.locator("option", { hasText: "Toutes les catégories" })).toHaveCount(1);
  await expect(condition.locator("option", { hasText: "Tous les états" })).toHaveCount(1);
  await expect(city.locator("option", { hasText: "Toutes les villes" })).toHaveCount(1);
  await expect(sort.locator("option", { hasText: "Plus récentes" })).toHaveCount(1);
  await expect(sort.locator("option", { hasText: "Prix croissant" })).toHaveCount(1);
  await expect(sort.locator("option", { hasText: "Prix décroissant" })).toHaveCount(1);
  await expect(
    page
      .getByText(/(?:\d+\s+(?:annonces?|résultats?|objets?)|(?:annonces?|résultats?)\s*:?\s*\d+)/i)
      .first(),
  ).toBeVisible();

  await page.getByLabel("Recherche", { exact: true }).fill("Tapis");
  await category.selectOption({ label: "Maison" });
  await condition.selectOption({ label: "Neuf" });
  await city.selectOption({ label: "Marrakech" });
  await page.getByLabel("Prix min (MAD)", { exact: true }).fill("100");
  await page.getByLabel("Prix max (MAD)", { exact: true }).fill("2000");
  await sort.selectOption({ label: "Prix croissant" });
  await page.getByRole("button", { name: "Filtrer", exact: true }).click();

  await expectedBrowseUrl(page);
  await expect(
    page.locator(`main a[href="/annonces/${E2E_LISTING_HOME_ID}"]`).first(),
  ).toBeVisible();
  await expect(page.getByText(E2E_LISTING_HOME_TITLE).first()).toBeVisible();
  await expect(page.getByText(/1[.\s\u00a0\u202f]?250,00\s*AM/).first()).toBeVisible();
  await expect(page.getByText("Marrakech", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Neuf", { exact: true }).first()).toBeVisible();
  await expect(
    page
      .getByText(/(?:\d+\s+(?:annonces?|résultats?|objets?)|(?:annonces?|résultats?)\s*:?\s*\d+)/i)
      .first(),
  ).toBeVisible();

  // Opening a card and moving back/forward must restore the same filtered URL and form values.
  await page.locator(`main a[href="/annonces/${E2E_LISTING_HOME_ID}"]`).first().click();
  await expect(page.getByRole("heading", { level: 1, name: E2E_LISTING_HOME_TITLE })).toBeVisible();

  await page.goBack();
  await expectedBrowseUrl(page);
  await expect(page.getByLabel("Recherche", { exact: true })).toHaveValue("Tapis");
  await expect(category).toHaveValue("maison");
  await expect(condition).toHaveValue("NEUF");
  await expect(city).toHaveValue("Marrakech");
  await expect(page.getByLabel("Prix min (MAD)", { exact: true })).toHaveValue("100");
  await expect(page.getByLabel("Prix max (MAD)", { exact: true })).toHaveValue("2000");
  await expect(sort).toHaveValue("price_asc");

  await page.goForward();
  await expect(page.getByRole("heading", { level: 1, name: E2E_LISTING_HOME_TITLE })).toBeVisible();
  await page.goBack();
  await expectedBrowseUrl(page);

  expectNoPageProblems(problems);
});

test("browse shows a French empty state when no listing matches the search", async ({ page }) => {
  const problems = watchPage(page);
  await page.goto("/annonces");
  await expectPageShell(page);
  await page.getByLabel("Recherche", { exact: true }).fill(`introuvable-${randomUUID()}`);
  await page.getByRole("button", { name: "Filtrer", exact: true }).click();

  await expect(page).toHaveURL((url) => url.pathname === "/annonces");
  await expect(page.getByText(/aucun|vide|rien|0\s*(?:annonce|résultat)/i).first()).toBeVisible();

  expectNoPageProblems(problems);
});

test("browse paginates with French next and previous links", async ({ page }) => {
  const problems = watchPage(page);
  await page.goto("/annonces");
  await expectPageShell(page);

  const next = page.getByRole("link", { name: "Page suivante", exact: true }).first();
  await expect(next).toBeVisible();
  const nextHref = await next.getAttribute("href");
  expect(nextHref).not.toBeNull();
  const nextUrl = new URL(nextHref ?? "", E2E_BASE_URL);
  expect(nextUrl.pathname).toBe("/annonces");
  expect(nextUrl.searchParams.get("page")).toBe("2");

  await next.click();
  await expect(page).toHaveURL(
    (url) => url.pathname === "/annonces" && url.searchParams.get("page") === "2",
  );

  const previous = page.getByRole("link", { name: "Page précédente", exact: true }).first();
  await expect(previous).toBeVisible();
  const previousHref = await previous.getAttribute("href");
  expect(previousHref).not.toBeNull();
  const previousUrl = new URL(previousHref ?? "", E2E_BASE_URL);
  expect(previousUrl.pathname).toBe("/annonces");
  expect(previousUrl.searchParams.get("page")).toBe("1");

  expectNoPageProblems(problems);
});

test("detail shows price, minimum, shipping, offer count, seller card, gallery and price drop", async ({
  page,
}) => {
  const problems = watchPage(page);
  await page.goto(`/annonces/${E2E_LISTING_PRICE_DROP_ID}`);
  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { level: 1, name: E2E_LISTING_PRICE_DROP_TITLE }),
  ).toBeVisible();

  await expect(page.getByText(/480,00\s*AM/).first()).toBeVisible();
  await expect(page.getByText("Offre minimum", { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/250,00\s*AM/).first()).toBeVisible();
  await expect(page.getByText("Frais de livraison", { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/30,00\s*AM/).first()).toBeVisible();
  await expect(page.getByText(/(?:2\s*offres?|offres?\s*:?\s*2)/i).first()).toBeVisible();
  await expect(page.getByText("Bon état", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Fès", { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/Cuir tanné à la main/i).first()).toBeVisible();
  await expect(page.getByText(E2E_PUBLIC_SELLER_NAME).first()).toBeVisible();
  await expect(page.getByText(/Membre depuis/i).first()).toBeVisible();
  await expect(page.getByText(/Aucun avis/i).first()).toBeVisible();
  // A seller with no reviews shows no decorative stars next to the text.
  await expect(page.locator(".seller-stars")).toHaveCount(0);
  await expect(page.getByText(/prix en baisse/i).first()).toBeVisible();

  const gallery = page.locator('main img[src*="/media/listings/"]');
  const imageCount = await gallery.count();
  expect(imageCount).toBeGreaterThanOrEqual(2);
  const sources = new Set<string>();
  for (let index = 0; index < imageCount; index += 1) {
    const image = gallery.nth(index);
    const alt = await image.getAttribute("alt");
    expect(alt?.trim().length ?? 0).toBeGreaterThan(0);
    const src = await image.getAttribute("src");
    if (src !== null && src !== "") {
      sources.add(src);
    }
  }
  expect(sources.size).toBeGreaterThanOrEqual(2);

  const offerLink = page.getByRole("link", { name: "Faire une offre", exact: true }).first();
  const buyNowLink = page.getByRole("link", { name: "Acheter maintenant", exact: true }).first();
  await expect(offerLink).toBeVisible();
  await expect(buyNowLink).toBeVisible();
  const offerHref = await offerLink.getAttribute("href");
  const buyNowHref = await buyNowLink.getAttribute("href");
  expect(offerHref).not.toBeNull();
  expect(buyNowHref).not.toBeNull();
  anonymousEntryHref(offerHref ?? "", E2E_LISTING_PRICE_DROP_ID);
  anonymousEntryHref(buyNowHref ?? "", E2E_LISTING_PRICE_DROP_ID);

  expectNoPageProblems(problems);
});

test("detail disables offers when the minimum equals the ask and points to Buy Now", async ({
  page,
}) => {
  const problems = watchPage(page);
  await page.goto(`/annonces/${E2E_LISTING_MIN_EQUALS_ASK_ID}`);
  await expectPageShell(page);
  await expect(
    page.getByRole("heading", { level: 1, name: E2E_LISTING_MIN_EQUALS_ASK_TITLE }),
  ).toBeVisible();
  await expect(page.getByText("Comme neuf", { exact: true }).first()).toBeVisible();

  const offerEntries = page
    .getByRole("link", { name: "Faire une offre", exact: true })
    .or(page.getByRole("button", { name: "Faire une offre", exact: true }));
  const offerEntryCount = await offerEntries.count();
  for (let index = 0; index < offerEntryCount; index += 1) {
    const entry = offerEntries.nth(index);
    if (!(await entry.isVisible())) {
      continue;
    }
    const ariaDisabled = await entry.getAttribute("aria-disabled");
    const disabled = (await entry.isDisabled().catch(() => false)) || ariaDisabled === "true";
    expect(disabled, "an offer entry on a min-equals-ask listing must be disabled").toBe(true);
  }

  const buyNow = page.getByRole("link", { name: "Acheter maintenant", exact: true }).first();
  await expect(buyNow).toBeVisible();
  const buyNowHref = await buyNow.getAttribute("href");
  expect(buyNowHref).not.toBeNull();
  anonymousEntryHref(buyNowHref ?? "", E2E_LISTING_MIN_EQUALS_ASK_ID);

  expectNoPageProblems(problems);
});

test("an unknown listing id renders a French 404 page", async ({ page }) => {
  const response = await page.goto(`/annonces/annonce-introuvable-${randomUUID()}`);
  expect(response?.status()).toBe(404);
  await expectPageShell(page);
  await expect(page.getByText(/introuvable|404|n[’']existe pas/i).first()).toBeVisible();
});

test("stored XSS in the title and description renders as text and never executes", async ({
  page,
}) => {
  const problems = watchPage(page);
  let dialogOpened = false;
  page.on("dialog", async (dialog) => {
    dialogOpened = true;
    await dialog.dismiss();
  });

  await page.goto(`/annonces/${E2E_LISTING_XSS_ID}`);
  await expectPageShell(page);
  await expect(page.getByRole("heading", { level: 1, name: E2E_LISTING_XSS_TITLE })).toBeVisible();
  await expect(page.getByText(E2E_LISTING_XSS_DESCRIPTION).first()).toBeVisible();
  await expect(page.getByText("Usagé", { exact: true }).first()).toBeVisible();

  const injectedScripts = (await page.evaluate(
    "Array.from(document.scripts).filter((script) => (script.textContent || '').includes('alert(1)')).length",
  )) as number;
  expect(injectedScripts).toBe(0);
  expect(dialogOpened).toBe(false);
  expectNoPageProblems(problems);
});

test("home, browse and detail have no horizontal overflow at 390 px", async ({ page }) => {
  const problems = watchPage(page);
  await page.setViewportSize({ width: 390, height: 844 });

  for (const path of ["/", "/annonces", `/annonces/${E2E_LISTING_PRICE_DROP_ID}`]) {
    await page.goto(path);
    await expectPageShell(page);
    await expectNoHorizontalOverflow(page, path);
  }

  expectNoPageProblems(problems);
});

test("seller profile shows public stats and listings, and a French 404 for unknown sellers", async ({
  page,
}) => {
  const problems = watchPage(page);
  await page.goto(`/annonces/${E2E_LISTING_PRICE_DROP_ID}`);
  await expectPageShell(page);
  await page.getByRole("link", { name: "Voir le profil du vendeur" }).click();
  await expect(page).toHaveURL(/\/vendeurs\//);
  await expectPageShell(page);
  await expect(page.getByRole("heading", { level: 1, name: E2E_PUBLIC_SELLER_NAME })).toBeVisible();
  await expect(page.getByText(/Membre depuis/i)).toBeVisible();
  await expect(page.getByText("Annonces actives", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Articles vendus", { exact: true })).toBeVisible();
  await expect(page.getByText("Avis", { exact: true })).toBeVisible();
  // StatCard values for the public seller: 4 seeded actives + 30 fillers,
  // nothing sold, and no reviews yet (hence no stars, just the text).
  const statValue = (label: string) =>
    page
      .locator(".stat-card")
      .filter({ has: page.getByText(label, { exact: true }) })
      .locator(".stat-value");
  await expect(statValue("Annonces actives")).toHaveText("34");
  await expect(statValue("Articles vendus")).toHaveText("0");
  await expect(statValue("Avis")).toHaveText("0");
  await expect(page.getByText("Aucun avis", { exact: true }).first()).toBeVisible();
  await expect(page.locator(".seller-stars")).toHaveCount(0);
  await expect(page.locator('main a[href^="/annonces/"]').first()).toBeVisible();
  await expect(page.getByText(/@/)).toHaveCount(0);
  expectNoPageProblems(problems);

  const missing = await page.goto(`/vendeurs/${randomUUID()}`);
  expect(missing?.status()).toBe(404);
  await expect(page.getByText("Vendeur introuvable")).toBeVisible();
});
