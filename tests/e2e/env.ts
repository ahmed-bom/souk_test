import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Constants shared by the Playwright runner, the web server process, and every
 * spec worker. They are derived from the environment when it is set and have
 * deterministic per-user/per-port fallbacks so every process agrees on the same
 * paths. The server deletes and recreates the directory at startup, so each run
 * still starts from a fresh database.
 */
const DEFAULT_PORT = 4311;

function portFromEnv(): number {
  const raw = process.env.SOUK_E2E_PORT ?? String(DEFAULT_PORT);
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error(
      `SOUK_E2E_PORT must be an integer between 1 and 65535, got ${JSON.stringify(raw)}.`,
    );
  }
  return port;
}

export const E2E_PORT = portFromEnv();

export const E2E_BASE_URL = process.env.SOUK_E2E_BASE_URL ?? `http://127.0.0.1:${E2E_PORT}`;

const runId = typeof process.getuid === "function" ? String(process.getuid()) : "0";

export const E2E_DIR =
  process.env.SOUK_E2E_DIR ?? path.join(tmpdir(), `souk-e2e-${runId}-${E2E_PORT}`);

export const E2E_DB_PATH = process.env.SOUK_E2E_DB_PATH ?? path.join(E2E_DIR, "souk.db");

export const E2E_UPLOAD_DIR = process.env.SOUK_E2E_UPLOAD_DIR ?? path.join(E2E_DIR, "uploads");

export const E2E_ADMIN_EMAIL = "admin-e2e@souk.test";
export const E2E_ADMIN_PASSWORD = "Demo1234!";

// M7-08 demo panel fixture: the single seeded demo-dataset account the panel
// success flow clicks. The other seven demo accounts stay absent from the E2E
// seed on purpose (the absent-account error path clicks one of them).
export const E2E_DEMO_KARIM_EMAIL = "karim@souk.ma";
export const E2E_DEMO_KARIM_NAME = "Karim Haddad";
export const E2E_DEMO_KARIM_PASSWORD = "Demo1234!";
export const E2E_USER_PASSWORD = "MotDePasse1";

export const E2E_WALLET_PASSWORD = "Demo1234!";
// The mutating wallet flow runs once per Playwright project; use one wallet per
// project so chromium and mobile cannot race on the same balances.
export const E2E_WALLET_FLOW_CHROMIUM_EMAIL = "wallet-flow-chromium@souk.test";
export const E2E_WALLET_FLOW_MOBILE_EMAIL = "wallet-flow-mobile@souk.test";
export const E2E_WALLET_EMPTY_EMAIL = "wallet-empty@souk.test";
export const E2E_WALLET_NON_KYC_EMAIL = "wallet-non-kyc@souk.test";
export const E2E_WALLET_NON_KYC_NAME = "Portefeuille Sans KYC";
// UX-02 header/compte fixtures: a read-only approved user with a known,
// non-zero AM balance (1 234,00 AM = 123400 minor units) so the header pill
// can be pinned against the exact /portefeuille available AM, including
// fr-MA thousands grouping and the no-count-up behaviour (a zero balance
// could not distinguish a from-zero animation). Both projects share it
// read-only; no UX-02 test mutates its balance.
export const E2E_UX02_APPROVED_EMAIL = "ux02-compte@souk.test";
export const E2E_UX02_APPROVED_NAME = "UX Compte Approuvé";
export const E2E_UX02_APPROVED_PASSWORD = "Demo1234!";
export const E2E_UX02_APPROVED_AM_MINOR = 123_400;
// M9-01 dedicated accounts: a successful history/no-JS flow cannot reuse the
// flow accounts (already mutated by the wallet + client-JS specs running in
// parallel files) or the empty account (shared by both projects and asserted
// at zero by the insufficient-funds specs). One account per Playwright
// project and per scenario keeps those specs race-free.
export const E2E_WALLET_HISTORY_CHROMIUM_EMAIL = "wallet-history-chromium@souk.test";
export const E2E_WALLET_HISTORY_MOBILE_EMAIL = "wallet-history-mobile@souk.test";
export const E2E_WALLET_NOJS_CHROMIUM_EMAIL = "wallet-nojs-chromium@souk.test";
export const E2E_WALLET_NOJS_MOBILE_EMAIL = "wallet-nojs-mobile@souk.test";

export const KYC_DOCUMENT_PATH = fileURLToPath(
  new URL("../fixtures/kyc-document.jpg", import.meta.url),
);

export const LISTING_IMAGE_PATH = fileURLToPath(
  new URL("../fixtures/listing-image.jpg", import.meta.url),
);

// M4-08/M4-09 listing fixtures. Read-only public fixtures are shared; every
// mutating seller flow gets one seller and one listing set per Playwright
// project so chromium and mobile cannot race on the same rows or balances.
export const E2E_LISTING_PASSWORD = "Demo1234!";
export const E2E_LISTING_NON_KYC_EMAIL = "vendeur-non-kyc@souk.test";
export const E2E_LISTING_INSUFFICIENT_EMAIL = "vendeur-sans-am@souk.test";
// M9-06 dedicated seller fixtures: an empty approved seller, pending and
// rejected KYC sellers for the seller gate, and one read-only dashboard
// seller whose fixed listing set pins the dashboard stat values. All four
// are only ever read by the specs, so both projects can share them safely.
export const E2E_LISTING_EMPTY_SELLER_EMAIL = "vendeur-vide@souk.test";
export const E2E_LISTING_KYC_PENDING_EMAIL = "vendeur-kyc-en-attente@souk.test";
export const E2E_LISTING_KYC_REJECTED_EMAIL = "vendeur-kyc-refuse@souk.test";
export const E2E_LISTING_DASHBOARD_SELLER_EMAIL = "vendeur-tableau-de-bord@souk.test";

export const E2E_LISTING_PROJECTS = ["chromium", "mobile"] as const;
export type E2EListingProject = (typeof E2E_LISTING_PROJECTS)[number];

export const E2E_LISTING_SELLER_EMAILS = {
  chromium: "vendeur-annonces-chromium@souk.test",
  mobile: "vendeur-annonces-mobile@souk.test",
} as const;

export const E2E_LISTING_SELLER_NAMES = {
  chromium: "Vendeur Chromium",
  mobile: "Vendeur Mobile",
} as const;

export function e2eListingProject(projectName: string): E2EListingProject {
  if (projectName === "chromium" || projectName === "mobile") {
    return projectName;
  }
  throw new Error(`Unknown Playwright project for listing fixtures: ${projectName}`);
}

export function listingSellerEmail(projectName: string): string {
  return E2E_LISTING_SELLER_EMAILS[e2eListingProject(projectName)];
}

export function listingSellerName(projectName: string): string {
  return E2E_LISTING_SELLER_NAMES[e2eListingProject(projectName)];
}

export function listingFixtureId(slug: string, projectName: string): string {
  return `e2e-${slug}-${e2eListingProject(projectName)}`;
}

export function listingFixtureTitle(label: string, projectName: string): string {
  return `${label} — ${listingSellerName(projectName)}`;
}

// Public, read-only fixtures.
export const E2E_PUBLIC_SELLER_EMAIL = "vendeur-public@souk.test";
export const E2E_PUBLIC_SELLER_NAME = "Amina Vendeuse";
export const E2E_PUBLIC_BUYER_EMAIL = "acheteur-public@souk.test";

export const E2E_LISTING_HOME_ID = "e2e-public-home";
export const E2E_LISTING_HOME_TITLE = "Tapis berbère ancien";

export const E2E_LISTING_PRICE_DROP_ID = "e2e-public-price-drop";
export const E2E_LISTING_PRICE_DROP_TITLE = "Sac en cuir de Fès";

export const E2E_LISTING_MIN_EQUALS_ASK_ID = "e2e-public-min-equals-ask";
export const E2E_LISTING_MIN_EQUALS_ASK_TITLE = "Lampe artisanale en laiton";

export const E2E_LISTING_XSS_ID = "e2e-public-xss";
export const E2E_LISTING_XSS_TITLE = "Chaise <script>alert(1)</script> ancienne";
export const E2E_LISTING_XSS_DESCRIPTION =
  "Belle chaise <script>alert(1)</script> à restaurer, bois massif.";

// M5-07 offer/counter/Buy Now fixtures. Every mutating flow gets its own
// project-specific buyer, listing, and (where needed) offer so chromium and
// mobile cannot race on the same rows or balances.
export const E2E_OFFERS_PASSWORD = "Demo1234!";
export const E2E_OFFERS_NON_KYC_EMAIL = "offres-non-kyc@souk.test";
export const E2E_OFFERS_PROJECTS = ["chromium", "mobile"] as const;
export type E2EOffersProject = (typeof E2E_OFFERS_PROJECTS)[number];

const OFFERS_PROJECT_LABELS: Record<E2EOffersProject, string> = {
  chromium: "Chromium",
  mobile: "Mobile",
};

const OFFER_SCENARIO_TITLES = {
  happy: "Objet pour offre directe",
  validation: "Objet pour validation d'offre",
  withdraw: "Objet pour retrait d'offre",
  "buy-now": "Objet pour achat immédiat",
  "sell-counter": "Objet pour contre-offre vendeur",
  "sell-accept": "Objet pour acceptation vendeur",
  "sell-reject": "Objet pour refus vendeur",
  "counter-reject": "Objet pour refus de contre-offre",
  "counter-accept": "Objet pour acceptation de contre-offre",
  "no-js": "Objet sans JavaScript",
  mobile: "Objet pour vérification mobile",
  statuses: "Objet avec statuts terminaux",
  // M9-02 gap fixtures: read-only detail/counter pages, the status-filter
  // pair, and the no-JS chains each get their own listing so a mutating
  // test can never race another project's (or test's) rows.
  "countered-detail": "Objet pour détail de contre-offre",
  "counter-expired": "Objet pour contre-offre expirée",
  "nojs-counter": "Objet pour contre-offre sans JavaScript",
  "nojs-withdraw": "Objet pour retrait sans JavaScript",
  "nojs-buy-now": "Objet pour achat immédiat sans JavaScript",
  filters: "Objet pour filtres de statut",
} as const;

export type E2EOfferScenario = keyof typeof OFFER_SCENARIO_TITLES;

export function e2eOffersProject(projectName: string): E2EOffersProject {
  if (projectName === "chromium" || projectName === "mobile") {
    return projectName;
  }
  throw new Error(`Unknown Playwright project for offer fixtures: ${projectName}`);
}

export function offerListingId(scenario: E2EOfferScenario, projectName: string): string {
  return `e2e-offer-listing-${scenario}-${e2eOffersProject(projectName)}`;
}

export function offerListingTitle(scenario: E2EOfferScenario, projectName: string): string {
  const project = e2eOffersProject(projectName);
  return `${OFFER_SCENARIO_TITLES[scenario]} — ${OFFERS_PROJECT_LABELS[project]}`;
}

export function offerRowId(scenario: string, projectName: string): string {
  return `e2e-offer-row-${scenario}-${e2eOffersProject(projectName)}`;
}

export function offerCounterRowId(scenario: string, projectName: string): string {
  return `e2e-counter-row-${scenario}-${e2eOffersProject(projectName)}`;
}

export function offerSellerEmail(projectName: string): string {
  return `offres-vendeur-${e2eOffersProject(projectName)}@souk.test`;
}

export function offerSellerName(projectName: string): string {
  return `Vendeur Offres ${OFFERS_PROJECT_LABELS[e2eOffersProject(projectName)]}`;
}

export function offerUserEmail(role: string, slug: string, projectName: string): string {
  return `offres-${role}-${slug}-${e2eOffersProject(projectName)}@souk.test`;
}

export function offerUserName(role: string, slug: string, projectName: string): string {
  return `Offres ${role} ${slug} ${OFFERS_PROJECT_LABELS[e2eOffersProject(projectName)]}`;
}

// M6-07/M6-08 order, dispute, and review fixtures. Every test starts from a
// fully seeded database, so each mutating flow gets its own project-specific
// order and accounts. Chromium and mobile can then run in parallel without
// racing on the same rows.
export const E2E_ORDERS_PASSWORD = "Demo1234!";
export const E2E_ORDERS_PROJECTS = ["chromium", "mobile"] as const;
export type E2EOrdersProject = (typeof E2E_ORDERS_PROJECTS)[number];

const ORDERS_PROJECT_LABELS: Record<E2EOrdersProject, string> = {
  chromium: "Chromium",
  mobile: "Mobile",
};

const ORDER_SCENARIO_TITLES = {
  "badge-funded": "Commande sous séquestre",
  "badge-shipped": "Commande expédiée",
  "badge-delivered": "Commande livrée",
  "badge-disputed": "Commande en litige",
  "badge-completed": "Commande terminée et évaluée",
  "badge-refunded": "Commande remboursée",
  "badge-split": "Commande partagée",
  "badge-cancelled": "Commande annulée",
  "resolved-release": "Commande versée au vendeur",
  ship: "Commande à expédier",
  "nojs-ship": "Commande à expédier sans JavaScript",
  confirm: "Commande à réceptionner",
  cancel: "Commande à annuler",
  dispute: "Commande pour litige",
  "nojs-dispute": "Commande pour litige sans JavaScript",
  review: "Commande à évaluer",
  rated: "Commande déjà évaluée",
  "admin-refund": "Commande pour remboursement",
  "admin-release": "Commande pour versement au vendeur",
  "admin-split": "Commande pour partage",
  "review-forbidden": "Commande terminée sans avis",
  // M9-03 dedicated fixtures: free-shipping wording, ship validation
  // failures, and the ship-details / no-JS confirm / no-JS cancel flows each
  // get their own per-project order so a mutating test never races another
  // scenario's rows on the shared buyer/seller accounts.
  "free-shipping": "Commande livraison gratuite incluse",
  "ship-validation": "Commande à valider avant l'expédition",
  "ship-details": "Commande expédiée avec suivi détaillé",
  "nojs-confirm": "Commande à réceptionner sans JavaScript",
  "nojs-cancel": "Commande à annuler sans JavaScript",
  // M9-04 dedicated fixtures: a delivered order whose dispute window has
  // already passed (seeded in the past, never reached by time travel on the
  // shared clock) and a fresh open dispute for the no-JS resolution flow.
  "window-passed": "Commande livrée, délai de litige dépassé",
  "nojs-resolve": "Commande pour résolution sans JavaScript",
  // M9-05 dedicated fixtures: one seller per mutating review flow (display
  // before/after, SPLIT submit, no-JS submit) so parallel tests can never
  // race another scenario's aggregate. The display seller also owns a
  // seeded already-rated order for the before-submit display.
  "review-display-seed": "Commande déjà évaluée du vendeur affiché",
  "review-display": "Commande à évaluer pour l'affichage",
  "review-split": "Commande partagée à évaluer",
  "review-nojs": "Commande à évaluer sans JavaScript",
} as const;

export type E2EOrderScenario = keyof typeof ORDER_SCENARIO_TITLES;

export function e2eOrdersProject(projectName: string): E2EOrdersProject {
  if (projectName === "chromium" || projectName === "mobile") {
    return projectName;
  }
  throw new Error(`Unknown Playwright project for order fixtures: ${projectName}`);
}

export function orderFixtureId(slug: E2EOrderScenario, projectName: string): string {
  return `e2e-order-${slug}-${e2eOrdersProject(projectName)}`;
}

export function orderListingId(slug: E2EOrderScenario, projectName: string): string {
  return `e2e-order-listing-${slug}-${e2eOrdersProject(projectName)}`;
}

export function orderListingTitle(slug: E2EOrderScenario, projectName: string): string {
  const project = e2eOrdersProject(projectName);
  return `${ORDER_SCENARIO_TITLES[slug]} — ${ORDERS_PROJECT_LABELS[project]}`;
}

export function disputeFixtureId(slug: E2EOrderScenario, projectName: string): string {
  return `e2e-dispute-${slug}-${e2eOrdersProject(projectName)}`;
}

export function orderSellerEmail(projectName: string): string {
  return `commandes-vendeur-${e2eOrdersProject(projectName)}@souk.test`;
}

export function orderSellerName(projectName: string): string {
  return `Vendeur Commandes ${ORDERS_PROJECT_LABELS[e2eOrdersProject(projectName)]}`;
}

export function orderBuyerEmail(projectName: string): string {
  return `commandes-acheteur-${e2eOrdersProject(projectName)}@souk.test`;
}

export function orderBuyerName(projectName: string): string {
  return `Acheteur Commandes ${ORDERS_PROJECT_LABELS[e2eOrdersProject(projectName)]}`;
}

export function orderReviewSellerEmail(projectName: string): string {
  return `commandes-vendeur-avis-${e2eOrdersProject(projectName)}@souk.test`;
}

export function orderReviewSellerName(projectName: string): string {
  return `Vendeur Avis ${ORDERS_PROJECT_LABELS[e2eOrdersProject(projectName)]}`;
}

export function orderReviewDisplaySellerEmail(projectName: string): string {
  return `commandes-vendeur-avis-affiche-${e2eOrdersProject(projectName)}@souk.test`;
}

export function orderReviewDisplaySellerName(projectName: string): string {
  return `Vendeur Avis Affiché ${ORDERS_PROJECT_LABELS[e2eOrdersProject(projectName)]}`;
}

export function orderReviewSplitSellerEmail(projectName: string): string {
  return `commandes-vendeur-avis-partage-${e2eOrdersProject(projectName)}@souk.test`;
}

export function orderReviewSplitSellerName(projectName: string): string {
  return `Vendeur Avis Partagé ${ORDERS_PROJECT_LABELS[e2eOrdersProject(projectName)]}`;
}

export function orderReviewNojsSellerEmail(projectName: string): string {
  return `commandes-vendeur-avis-nojs-${e2eOrdersProject(projectName)}@souk.test`;
}

export function orderReviewNojsSellerName(projectName: string): string {
  return `Vendeur Avis Sans JS ${ORDERS_PROJECT_LABELS[e2eOrdersProject(projectName)]}`;
}

export function orderIntruderEmail(projectName: string): string {
  return `commandes-intrus-${e2eOrdersProject(projectName)}@souk.test`;
}

export function orderEmptyBuyerEmail(projectName: string): string {
  return `commandes-acheteur-vide-${e2eOrdersProject(projectName)}@souk.test`;
}

export function orderEmptySellerEmail(projectName: string): string {
  return `commandes-vendeur-vide-${e2eOrdersProject(projectName)}@souk.test`;
}

// M9-07 full-loop fixtures. Every loop gets its own per-project buyer, seller,
// and listing(s) so chromium and mobile (and the other specs sharing this
// server) can never race the same rows or balances. Dispute-refund/release/
// split orders are seeded DELIVERED (the loop under test opens and resolves
// the disputes through the UI); every other loop creates its rows through the
// UI exactly as a user would.
export const E2E_FULL_LOOP_PASSWORD = "Demo1234!";
export const E2E_FULL_LOOP_PROJECTS = ["chromium", "mobile"] as const;
export type E2EFullLoopProject = (typeof E2E_FULL_LOOP_PROJECTS)[number];

const FULL_LOOP_PROJECT_LABELS: Record<E2EFullLoopProject, string> = {
  chromium: "Chromium",
  mobile: "Mobile",
};

const FULL_LOOP_TITLES = {
  "offer-counter": "Casque audio boucle complète",
  "buy-now": "Enceinte portable boucle complète",
  "buyer-cancel": "Lampe de bureau boucle complète",
  "no-ship": "Chaise en bois boucle complète",
  "dispute-refund": "Tapis tissé boucle complète",
  "dispute-release": "Sac en cuir boucle complète",
  "dispute-split": "Montre héritée boucle complète",
} as const;

export type E2EFullLoopScenario = keyof typeof FULL_LOOP_TITLES;

export function e2eFullLoopProject(projectName: string): E2EFullLoopProject {
  if (projectName === "chromium" || projectName === "mobile") {
    return projectName;
  }
  throw new Error(`Unknown Playwright project for full-loop fixtures: ${projectName}`);
}

export function fullLoopListingId(scenario: E2EFullLoopScenario, projectName: string): string {
  return `e2e-full-loop-listing-${scenario}-${e2eFullLoopProject(projectName)}`;
}

export function fullLoopListingTitle(scenario: E2EFullLoopScenario, projectName: string): string {
  const project = e2eFullLoopProject(projectName);
  return `${FULL_LOOP_TITLES[scenario]} — ${FULL_LOOP_PROJECT_LABELS[project]}`;
}

export function fullLoopOrderId(scenario: E2EFullLoopScenario, projectName: string): string {
  return `e2e-full-loop-order-${scenario}-${e2eFullLoopProject(projectName)}`;
}

export function fullLoopBuyerEmail(scenario: E2EFullLoopScenario, projectName: string): string {
  return `boucle-acheteur-${scenario}-${e2eFullLoopProject(projectName)}@souk.test`;
}

export function fullLoopSellerEmail(scenario: E2EFullLoopScenario, projectName: string): string {
  return `boucle-vendeur-${scenario}-${e2eFullLoopProject(projectName)}@souk.test`;
}

export function fullLoopBuyerName(scenario: E2EFullLoopScenario, projectName: string): string {
  return `Acheteur Boucle ${scenario} ${FULL_LOOP_PROJECT_LABELS[e2eFullLoopProject(projectName)]}`;
}

export function fullLoopSellerName(scenario: E2EFullLoopScenario, projectName: string): string {
  return `Vendeur Boucle ${scenario} ${FULL_LOOP_PROJECT_LABELS[e2eFullLoopProject(projectName)]}`;
}
