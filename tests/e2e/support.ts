import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { E2E_ADMIN_EMAIL, E2E_BASE_URL, E2E_USER_PASSWORD, KYC_DOCUMENT_PATH } from "./env.js";

const origin = new URL(E2E_BASE_URL).origin;

export type PageProblems = {
  consoleErrors: string[];
  failedRequests: string[];
};

function isSameOrigin(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).origin === origin;
  } catch {
    return false;
  }
}

/**
 * Record console errors and failed same-origin requests. Any response with a
 * 4xx/5xx status (including a missing favicon) fails when the test checks the
 * collected problems at the end.
 */
export function watchPage(page: Page): PageProblems {
  const consoleErrors: string[] = [];
  const failedRequests: string[] = [];

  page.on("console", (message) => {
    if (message.type() === "error") {
      consoleErrors.push(message.text());
    }
  });

  page.on("requestfailed", (request) => {
    if (!isSameOrigin(request.url())) {
      return;
    }

    const failure = request.failure()?.errorText ?? "failed";
    // Back/forward navigation cancels in-flight passive assets. Chromium reports
    // those cancellations as ERR_ABORTED; they are not application failures.
    const resourceType = request.resourceType();
    const passiveAsset =
      resourceType === "image" ||
      resourceType === "stylesheet" ||
      resourceType === "font" ||
      resourceType === "media";
    if (failure === "net::ERR_ABORTED" && passiveAsset) {
      return;
    }

    failedRequests.push(`${request.method()} ${request.url()} — ${failure}`);
  });

  page.on("response", (response) => {
    if (isSameOrigin(response.url()) && response.status() >= 400) {
      failedRequests.push(
        `${response.request().method()} ${response.url()} — HTTP ${response.status()}`,
      );
    }
  });

  return { consoleErrors, failedRequests };
}

export function expectNoPageProblems(problems: PageProblems): void {
  expect(problems.consoleErrors, "console errors").toEqual([]);
  expect(problems.failedRequests, "failed same-origin requests").toEqual([]);
}

export function uniqueEmail(prefix: string): string {
  return `${prefix}-${randomUUID()}@example.com`;
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Enforce the shared page contract: one visible H1, a skip link, and a favicon
 * link on every page.
 */
export async function expectPageShell(page: Page): Promise<void> {
  const heading = page.locator("h1");
  await expect(heading).toHaveCount(1);
  await expect(heading).toBeVisible();
  await expect(page.getByRole("link", { name: /contenu/i }).first()).toBeVisible();
  expect(await page.locator('link[rel~="icon"]').count()).toBeGreaterThan(0);
}

/**
 * Open the mobile header nav when it starts closed (UI-01 contract: the
 * "Menu" toggle is shown and the link list hidden at narrow widths, while
 * desktop always shows the list and hides the toggle). No-op when the toggle
 * is not visible or the nav is already open, so desktop runs are unaffected.
 */
export async function openHeaderMenuIfNeeded(page: Page): Promise<void> {
  const toggle = page.locator("header").getByText("Menu", { exact: true });
  const details = page.locator("header .nav-details").first();
  if ((await toggle.isVisible()) && !(await details.evaluate((el) => el.hasAttribute("open")))) {
    await toggle.click();
  }
}

export type Registration = {
  name: string;
  email: string;
};

/**
 * Register through the server-rendered form and return the demo verification
 * link shown on the success page.
 */
export async function register(page: Page, registration: Registration): Promise<string> {
  await page.goto("/inscription");
  await expectPageShell(page);
  await page.getByLabel("Nom", { exact: true }).fill(registration.name);
  await page.getByLabel("Adresse e-mail").fill(registration.email);
  await page.getByLabel("Mot de passe").fill(E2E_USER_PASSWORD);
  await page.getByRole("button", { name: "Créer un compte" }).click();

  await expectPageShell(page);
  const link = page.locator('a[href*="/verifier?token="]');
  await expect(link).toBeVisible();
  const href = await link.getAttribute("href");
  if (href === null) {
    throw new Error("The registration success link has no href");
  }
  expect(href).toContain("/verifier?token=");
  return href;
}

function verificationToken(href: string): string {
  const token = new URL(href, E2E_BASE_URL).searchParams.get("token");
  if (token === null || token === "") {
    throw new Error(`The verification link has no token: ${href}`);
  }
  return token;
}

/**
 * Open the demo verification link, submit its confirmation form, and assert the
 * success copy including the 1,000 fake MAD welcome bonus.
 */
export async function verifyEmail(page: Page, verificationHref: string): Promise<void> {
  const token = verificationToken(verificationHref);

  await page.goto(verificationHref);
  await expectPageShell(page);
  await expect(page.locator('input[type="hidden"][name="token"]')).toHaveValue(token);
  await page.getByRole("button", { name: "Vérifier mon adresse" }).click();

  await expectPageShell(page);
  // Scope to <main>: with the mobile header nav closed by default, its hidden
  // "Vérification d'identité" link precedes the success copy in the DOM and an
  // unscoped .first() would match that hidden link instead of the message.
  const main = page.locator("main");
  await expect(main.getByText(/vérifi|confirm/i).first()).toBeVisible();
  await expect(main.getByText(/1[.\s\u00a0\u202f,]?000\s*(?:MAD|AM)/i).first()).toBeVisible();
}

export async function registerAndVerify(page: Page, registration: Registration): Promise<void> {
  const verificationHref = await register(page, registration);
  await verifyEmail(page, verificationHref);
}

/**
 * Submit a KYC document through the real multipart form and assert the pending
 * status is visible.
 */
export async function submitKyc(
  page: Page,
  input: { fullName: string; idNumber: string },
): Promise<void> {
  await page.goto("/kyc");
  await expectPageShell(page);
  await expect(page.getByLabel("Nom complet")).toBeVisible();
  await page.getByLabel("Nom complet").fill(input.fullName);
  await page.getByLabel("Type de pièce").selectOption("CIN");
  await page.getByLabel("Numéro de la pièce").fill(input.idNumber);
  await page.getByLabel("Document").setInputFiles(KYC_DOCUMENT_PATH);
  await page.getByRole("button", { name: "Envoyer ma vérification" }).click();

  await expectPageShell(page);
  await expect(page.getByText(/en attente/i).first()).toBeVisible();
}

/**
 * Sign in through the server-rendered login form and wait for the role-specific
 * post-login destination to settle. Without this wait a caller could navigate
 * while the login redirect is still in flight, aborting the destination request.
 */
export async function login(page: Page, email: string, password: string): Promise<void> {
  await page.goto("/connexion");
  await expectPageShell(page);
  await page.getByLabel("Adresse e-mail").fill(email);
  await page.getByLabel("Mot de passe").fill(password);
  await page.getByRole("button", { name: "Se connecter" }).click();

  const destination = email === E2E_ADMIN_EMAIL ? /\/admin\/kyc(?:[?#]|$)/ : /\/kyc(?:[?#]|$)/;
  await expect(page).toHaveURL(destination);
  await expectPageShell(page);
}
