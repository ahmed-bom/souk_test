import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { serve } from "@hono/node-server";
import { createApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { closeDatabase, openDatabase } from "../../src/db/client.js";
import { migrateDatabase } from "../../src/db/migrate.js";
import { auditLog, categories, kycSubmissions, listingImages, users } from "../../src/db/schema.js";
import { seedDatabase } from "../../src/db/seed.js";
import { createCrypto } from "../../src/lib/crypto.js";
import type { RateLimiter } from "../../src/lib/rate-limit.js";
import { assertOutsideRepositoryData } from "../helpers/db.js";
import {
  createDispute,
  createListing,
  createOffer,
  createOrder,
  createReview,
  type OrderStatus,
} from "../helpers/factories.js";
import { postBuyAmSetup, postOfferHold, postWelcomeBonus } from "../helpers/wallet.js";
import {
  disputeFixtureId,
  E2E_ADMIN_EMAIL,
  E2E_ADMIN_PASSWORD,
  E2E_DEMO_KARIM_EMAIL,
  E2E_DEMO_KARIM_NAME,
  E2E_DEMO_KARIM_PASSWORD,
  E2E_DIR,
  E2E_FULL_LOOP_PASSWORD,
  E2E_FULL_LOOP_PROJECTS,
  E2E_LISTING_DASHBOARD_SELLER_EMAIL,
  E2E_LISTING_EMPTY_SELLER_EMAIL,
  E2E_LISTING_HOME_ID,
  E2E_LISTING_HOME_TITLE,
  E2E_LISTING_INSUFFICIENT_EMAIL,
  E2E_LISTING_KYC_PENDING_EMAIL,
  E2E_LISTING_KYC_REJECTED_EMAIL,
  E2E_LISTING_MIN_EQUALS_ASK_ID,
  E2E_LISTING_MIN_EQUALS_ASK_TITLE,
  E2E_LISTING_NON_KYC_EMAIL,
  E2E_LISTING_PASSWORD,
  E2E_LISTING_PRICE_DROP_ID,
  E2E_LISTING_PRICE_DROP_TITLE,
  E2E_LISTING_PROJECTS,
  E2E_LISTING_SELLER_EMAILS,
  E2E_LISTING_SELLER_NAMES,
  E2E_LISTING_XSS_DESCRIPTION,
  E2E_LISTING_XSS_ID,
  E2E_LISTING_XSS_TITLE,
  E2E_OFFERS_NON_KYC_EMAIL,
  E2E_OFFERS_PASSWORD,
  E2E_OFFERS_PROJECTS,
  E2E_ORDERS_PASSWORD,
  E2E_ORDERS_PROJECTS,
  E2E_PUBLIC_BUYER_EMAIL,
  E2E_PUBLIC_SELLER_EMAIL,
  E2E_PUBLIC_SELLER_NAME,
  E2E_UX02_APPROVED_AM_MINOR,
  E2E_UX02_APPROVED_EMAIL,
  E2E_UX02_APPROVED_NAME,
  E2E_UX02_APPROVED_PASSWORD,
  E2E_WALLET_EMPTY_EMAIL,
  E2E_WALLET_FLOW_CHROMIUM_EMAIL,
  E2E_WALLET_FLOW_MOBILE_EMAIL,
  E2E_WALLET_HISTORY_CHROMIUM_EMAIL,
  E2E_WALLET_HISTORY_MOBILE_EMAIL,
  E2E_WALLET_NOJS_CHROMIUM_EMAIL,
  E2E_WALLET_NOJS_MOBILE_EMAIL,
  E2E_WALLET_NON_KYC_EMAIL,
  E2E_WALLET_NON_KYC_NAME,
  E2E_WALLET_PASSWORD,
  type E2EFullLoopScenario,
  type E2EOfferScenario,
  type E2EOrderScenario,
  type E2EOrdersProject,
  fullLoopBuyerEmail,
  fullLoopBuyerName,
  fullLoopListingId,
  fullLoopListingTitle,
  fullLoopOrderId,
  fullLoopSellerEmail,
  fullLoopSellerName,
  KYC_DOCUMENT_PATH,
  listingFixtureId,
  listingFixtureTitle,
  offerCounterRowId,
  offerListingId,
  offerListingTitle,
  offerRowId,
  offerSellerEmail,
  offerSellerName,
  offerUserEmail,
  offerUserName,
  orderBuyerEmail,
  orderBuyerName,
  orderEmptyBuyerEmail,
  orderEmptySellerEmail,
  orderFixtureId,
  orderIntruderEmail,
  orderListingId,
  orderListingTitle,
  orderReviewDisplaySellerEmail,
  orderReviewDisplaySellerName,
  orderReviewNojsSellerEmail,
  orderReviewNojsSellerName,
  orderReviewSellerEmail,
  orderReviewSellerName,
  orderReviewSplitSellerEmail,
  orderReviewSplitSellerName,
  orderSellerEmail,
  orderSellerName,
} from "./env.js";

const ADMIN_KYC_DOCUMENT_PATH = "kyc/admin-e2e.jpg";
const DAY_MS = 24 * 60 * 60 * 1000;
const PAGINATION_FILLER_COUNT = 30;

// A large, ledger-backed AM balance keeps every mutating seller flow safe when
// Playwright runs chromium and mobile in parallel, including CI retries.
const FIXTURE_FUNDING_MAD = 50_000_000;

const LISTING_IMAGE_FILES = {
  jpegA: {
    path: "listings/11111111-1111-4111-8111-111111111111.jpg",
    mime: "image/jpeg",
  },
  jpegB: {
    path: "listings/22222222-2222-4222-8222-222222222222.jpg",
    mime: "image/jpeg",
  },
  jpegC: {
    path: "listings/33333333-3333-4333-8333-333333333333.jpg",
    mime: "image/jpeg",
  },
  png: {
    path: "listings/44444444-4444-4444-8444-444444444444.png",
    mime: "image/png",
  },
  // Unique per-project paths for the M9-06 delete-image fixture: removeImage
  // unlinks the stored file, so a shared fixture path would break every
  // other listing (including the other project's copy) using the same file.
  jpegDeleteChromiumA: {
    path: "listings/55555555-5555-4555-8555-555555555555.jpg",
    mime: "image/jpeg",
  },
  jpegDeleteChromiumB: {
    path: "listings/66666666-6666-4666-8666-666666666666.jpg",
    mime: "image/jpeg",
  },
  jpegDeleteMobileA: {
    path: "listings/77777777-7777-4777-8777-777777777777.jpg",
    mime: "image/jpeg",
  },
  jpegDeleteMobileB: {
    path: "listings/88888888-8888-4888-8888-888888888888.jpg",
    mime: "image/jpeg",
  },
} as const;

type ListingImageKey = keyof typeof LISTING_IMAGE_FILES;

const PNG_FIXTURE = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=",
  "base64",
);

/**
 * E2E specs exercise page behavior, not throttling. Rate-limit behavior is
 * covered by the unit, integration, and security suites, so the E2E server
 * injects a permissive limiter and repeated form submissions stay deterministic.
 */
const permissiveRateLimiter: RateLimiter = {
  check() {
    return { allowed: true, retryAfterMs: 0, remaining: Number.MAX_SAFE_INTEGER };
  },
  reset() {},
};

type WalletSeed = {
  email: string;
  name: string;
  kycStatus: "APPROVED" | "NOT_SUBMITTED";
};

type FixtureUserSeed = WalletSeed & {
  password: string;
};

/**
 * Wallet tests must not depend on the registration/verification/KYC UI. These
 * users are verified and (except the non-KYC case) KYC-approved, with no ledger
 * postings, so their wallet starts at zero.
 */
function seedWalletUsers(client: ReturnType<typeof openDatabase>): void {
  const crypto = createCrypto();
  const now = Date.now();
  const usersToSeed: WalletSeed[] = [
    { email: E2E_WALLET_FLOW_CHROMIUM_EMAIL, name: "Portefeuille Chromium", kycStatus: "APPROVED" },
    { email: E2E_WALLET_FLOW_MOBILE_EMAIL, name: "Portefeuille Mobile", kycStatus: "APPROVED" },
    { email: E2E_WALLET_EMPTY_EMAIL, name: "Portefeuille Vide", kycStatus: "APPROVED" },
    { email: E2E_WALLET_NON_KYC_EMAIL, name: E2E_WALLET_NON_KYC_NAME, kycStatus: "NOT_SUBMITTED" },
    {
      email: E2E_WALLET_HISTORY_CHROMIUM_EMAIL,
      name: "Portefeuille Historique Chromium",
      kycStatus: "APPROVED",
    },
    {
      email: E2E_WALLET_HISTORY_MOBILE_EMAIL,
      name: "Portefeuille Historique Mobile",
      kycStatus: "APPROVED",
    },
    {
      email: E2E_WALLET_NOJS_CHROMIUM_EMAIL,
      name: "Portefeuille Sans JS Chromium",
      kycStatus: "APPROVED",
    },
    {
      email: E2E_WALLET_NOJS_MOBILE_EMAIL,
      name: "Portefeuille Sans JS Mobile",
      kycStatus: "APPROVED",
    },
  ];

  for (const seed of usersToSeed) {
    client.db
      .insert(users)
      .values({
        id: crypto.randomUuid(),
        email: seed.email,
        passwordHash: crypto.hashPassword(E2E_WALLET_PASSWORD),
        name: seed.name,
        role: "USER",
        status: "ACTIVE",
        emailVerifiedAt: now,
        kycStatus: seed.kycStatus,
        welcomeBonusGrantedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }
}

/**
 * M7-08: seed exactly one demo-dataset account so the one-click panel success
 * flow is deterministic. Seeding the full demo dataset (or calling the demo
 * reset) in E2E is forbidden: the server and database are shared by every
 * spec. The other seven panel accounts stay absent here.
 */
function seedDemoPanelAccount(client: ReturnType<typeof openDatabase>): void {
  const crypto = createCrypto();
  const now = Date.now();
  seedFixtureUser(
    client,
    crypto,
    {
      email: E2E_DEMO_KARIM_EMAIL,
      name: E2E_DEMO_KARIM_NAME,
      kycStatus: "APPROVED",
      password: E2E_DEMO_KARIM_PASSWORD,
    },
    now,
  );
}

function seedAdmin(client: ReturnType<typeof openDatabase>): string {
  const crypto = createCrypto();
  const now = Date.now();
  const adminId = crypto.randomUuid();

  client.db
    .insert(users)
    .values({
      id: adminId,
      email: E2E_ADMIN_EMAIL,
      passwordHash: crypto.hashPassword(E2E_ADMIN_PASSWORD),
      name: "Admin E2E",
      role: "ADMIN",
      status: "ACTIVE",
      emailVerifiedAt: now,
      kycStatus: "APPROVED",
      welcomeBonusGrantedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .run();

  client.db
    .insert(kycSubmissions)
    .values({
      id: crypto.randomUuid(),
      userId: adminId,
      fullName: "Admin E2E",
      idType: "CIN",
      idNumber: "ADMIN-E2E",
      documentPath: ADMIN_KYC_DOCUMENT_PATH,
      documentMime: "image/jpeg",
      status: "APPROVED",
      reviewedBy: adminId,
      reviewedAt: now,
      createdAt: now,
    })
    .run();

  return adminId;
}

function writeListingImageFixtures(uploadDir: string): void {
  const jpeg = readFileSync(KYC_DOCUMENT_PATH);
  const bytesByKey: Record<ListingImageKey, Buffer> = {
    jpegA: jpeg,
    jpegB: jpeg,
    jpegC: jpeg,
    png: PNG_FIXTURE,
    jpegDeleteChromiumA: jpeg,
    jpegDeleteChromiumB: jpeg,
    jpegDeleteMobileA: jpeg,
    jpegDeleteMobileB: jpeg,
  };

  for (const key of Object.keys(LISTING_IMAGE_FILES) as ListingImageKey[]) {
    const file = LISTING_IMAGE_FILES[key];
    const fullPath = path.join(path.resolve(uploadDir), file.path);
    mkdirSync(path.dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, bytesByKey[key]);
  }
}

function seedFixtureUser(
  client: ReturnType<typeof openDatabase>,
  crypto: ReturnType<typeof createCrypto>,
  seed: FixtureUserSeed,
  now: number,
): string {
  const id = crypto.randomUuid();
  client.db
    .insert(users)
    .values({
      id,
      email: seed.email,
      passwordHash: crypto.hashPassword(seed.password),
      name: seed.name,
      role: "USER",
      status: "ACTIVE",
      emailVerifiedAt: now,
      kycStatus: seed.kycStatus,
      welcomeBonusGrantedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return id;
}

function fundFixtureWallet(client: ReturnType<typeof openDatabase>, userId: string): void {
  postWelcomeBonus(client, userId, FIXTURE_FUNDING_MAD);
  postBuyAmSetup(client, userId, FIXTURE_FUNDING_MAD);
}

/**
 * UX-02: one read-only approved user whose available AM is known exactly
 * (E2E_UX02_APPROVED_AM_MINOR minor units). The welcome bonus funds the MAD
 * debit first, then the real BUY_AM setup posting credits
 * amountMad - 1 AM fee, so the AM available balance is the pinned value.
 */
function seedUx02Fixtures(client: ReturnType<typeof openDatabase>): void {
  const crypto = createCrypto();
  const now = Date.now();
  const userId = seedFixtureUser(
    client,
    crypto,
    {
      email: E2E_UX02_APPROVED_EMAIL,
      name: E2E_UX02_APPROVED_NAME,
      kycStatus: "APPROVED",
      password: E2E_UX02_APPROVED_PASSWORD,
    },
    now,
  );
  postWelcomeBonus(client, userId, 200_000);
  postBuyAmSetup(client, userId, E2E_UX02_APPROVED_AM_MINOR + 100);
}

function addListingImage(
  client: ReturnType<typeof openDatabase>,
  listingId: string,
  key: ListingImageKey,
  sortOrder: number,
): void {
  const file = LISTING_IMAGE_FILES[key];
  const bytes = key === "png" ? PNG_FIXTURE : readFileSync(KYC_DOCUMENT_PATH);
  client.db
    .insert(listingImages)
    .values({
      id: randomUUID(),
      listingId,
      path: file.path,
      mime: file.mime,
      sizeBytes: bytes.length,
      sortOrder,
    })
    .run();
}

/**
 * M9-06 seller-gate fixtures: verified users whose KYC is pending or rejected.
 * The seller pages gate on the user KYC status alone, so no submission row is
 * needed to exercise the notice states.
 */
function seedKycGateUser(
  client: ReturnType<typeof openDatabase>,
  crypto: ReturnType<typeof createCrypto>,
  seed: { email: string; name: string; status: "PENDING" | "REJECTED" },
  now: number,
): void {
  client.db
    .insert(users)
    .values({
      id: crypto.randomUuid(),
      email: seed.email,
      passwordHash: crypto.hashPassword(E2E_LISTING_PASSWORD),
      name: seed.name,
      role: "USER",
      status: "ACTIVE",
      emailVerifiedAt: now,
      kycStatus: seed.status,
      welcomeBonusGrantedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

function seedListingFixtures(client: ReturnType<typeof openDatabase>): void {
  const crypto = createCrypto();
  const now = Date.now();
  const categoryRows = client.db.select().from(categories).all();
  const categoryBySlug = new Map(categoryRows.map((row) => [row.slug, row]));

  const category = (slug: string) => {
    const row = categoryBySlug.get(slug);
    if (row === undefined) {
      throw new Error(`Missing seeded category: ${slug}`);
    }
    return row;
  };

  const publicSellerId = seedFixtureUser(
    client,
    crypto,
    {
      email: E2E_PUBLIC_SELLER_EMAIL,
      name: E2E_PUBLIC_SELLER_NAME,
      kycStatus: "APPROVED",
      password: E2E_LISTING_PASSWORD,
    },
    now,
  );
  const publicBuyerId = seedFixtureUser(
    client,
    crypto,
    {
      email: E2E_PUBLIC_BUYER_EMAIL,
      name: "Acheteur Public",
      kycStatus: "APPROVED",
      password: E2E_LISTING_PASSWORD,
    },
    now,
  );
  fundFixtureWallet(client, publicSellerId);
  fundFixtureWallet(client, publicBuyerId);

  const home = createListing(client, {
    id: E2E_LISTING_HOME_ID,
    seller: publicSellerId,
    category: category("maison"),
    title: E2E_LISTING_HOME_TITLE,
    description:
      "Tapis berbère ancien tissé à la main dans le Haut Atlas, laine naturelle et motifs traditionnels.",
    condition: "NEUF",
    city: "Marrakech",
    askAm: 125_000,
    minOfferAm: 62_500,
    shippingAm: 0,
    initialAskAm: 125_000,
    offerCount: 0,
    priceDropEnabled: 0,
    status: "ACTIVE",
    expiresAt: now + 30 * DAY_MS,
    // Stay the newest public listing even while the parallel seller specs create
    // listings, so a home page that shows only recent/featured cards still has it.
    createdAt: now + 60 * 60 * 1000,
    updatedAt: now + 60 * 60 * 1000,
  });
  addListingImage(client, home.id, "jpegA", 0);

  const priceDrop = createListing(client, {
    id: E2E_LISTING_PRICE_DROP_ID,
    seller: publicSellerId,
    category: category("mode"),
    title: E2E_LISTING_PRICE_DROP_TITLE,
    description: "Sac en cuir tanné à la main à Fès, finitions soignées et bandoulière réglable.",
    condition: "BON_ETAT",
    city: "Fès",
    askAm: 48_000,
    minOfferAm: 25_000,
    shippingAm: 3_000,
    initialAskAm: 48_200,
    offerCount: 2,
    priceDropEnabled: 1,
    status: "ACTIVE",
    expiresAt: now + 30 * DAY_MS,
    createdAt: now - 5_000,
    updatedAt: now - 2_000,
  });
  addListingImage(client, priceDrop.id, "jpegA", 0);
  addListingImage(client, priceDrop.id, "jpegB", 1);
  addListingImage(client, priceDrop.id, "jpegC", 2);
  createOffer(client, {
    listing: priceDrop.id,
    buyer: publicBuyerId,
    amount: 30_000,
    status: "REJECTED",
    now: now - 3_000,
  });
  createOffer(client, {
    listing: priceDrop.id,
    buyer: publicBuyerId,
    amount: 32_000,
    status: "REJECTED",
    now: now - 2_500,
  });

  const minEqualsAsk = createListing(client, {
    id: E2E_LISTING_MIN_EQUALS_ASK_ID,
    seller: publicSellerId,
    category: category("maison"),
    title: E2E_LISTING_MIN_EQUALS_ASK_TITLE,
    description: "Lampe artisanale en laiton martelé, lumière chaude et abat-jour en tissu.",
    condition: "COMME_NEUF",
    city: "Casablanca",
    askAm: 30_000,
    minOfferAm: 30_000,
    shippingAm: 0,
    initialAskAm: 30_000,
    offerCount: 0,
    priceDropEnabled: 0,
    status: "ACTIVE",
    expiresAt: now + 30 * DAY_MS,
    createdAt: now - 4_000,
    updatedAt: now - 4_000,
  });
  addListingImage(client, minEqualsAsk.id, "png", 0);

  const xss = createListing(client, {
    id: E2E_LISTING_XSS_ID,
    seller: publicSellerId,
    category: category("collection"),
    title: E2E_LISTING_XSS_TITLE,
    description: E2E_LISTING_XSS_DESCRIPTION,
    condition: "USAGE",
    city: "Tétouan",
    askAm: 9_000,
    minOfferAm: 5_000,
    shippingAm: 1_000,
    initialAskAm: 9_000,
    offerCount: 0,
    priceDropEnabled: 0,
    status: "ACTIVE",
    expiresAt: now + 30 * DAY_MS,
    createdAt: now - 6_000,
    updatedAt: now - 6_000,
  });
  addListingImage(client, xss.id, "jpegB", 0);

  for (let index = 1; index <= PAGINATION_FILLER_COUNT; index += 1) {
    const label = String(index).padStart(2, "0");
    const askAm = 20_000 + index * 1_000;
    const filler = createListing(client, {
      id: `e2e-public-filler-${label}`,
      seller: publicSellerId,
      category: category(index % 2 === 0 ? "sport" : "autres"),
      title: `Annonce de remplissage ${label}`,
      description: `Annonce de remplissage ${label} pour la pagination de la recherche publique.`,
      condition: "BON_ETAT",
      city: "Rabat",
      askAm,
      minOfferAm: Math.ceil(askAm / 2_000) * 1_000,
      shippingAm: 2_000,
      initialAskAm: askAm,
      offerCount: 0,
      priceDropEnabled: 0,
      status: "ACTIVE",
      expiresAt: now + 30 * DAY_MS,
      createdAt: now - 10_000 - index * 1_000,
      updatedAt: now - 10_000 - index * 1_000,
    });
    addListingImage(client, filler.id, "jpegA", 0);
  }

  for (const project of E2E_LISTING_PROJECTS) {
    const sellerId = seedFixtureUser(
      client,
      crypto,
      {
        email: E2E_LISTING_SELLER_EMAILS[project],
        name: E2E_LISTING_SELLER_NAMES[project],
        kycStatus: "APPROVED",
        password: E2E_LISTING_PASSWORD,
      },
      now,
    );
    const buyerId = seedFixtureUser(
      client,
      crypto,
      {
        email: `acheteur-annonces-${project}@souk.test`,
        name: `Acheteur ${E2E_LISTING_SELLER_NAMES[project]}`,
        kycStatus: "APPROVED",
        password: E2E_LISTING_PASSWORD,
      },
      now,
    );
    fundFixtureWallet(client, sellerId);
    fundFixtureWallet(client, buyerId);

    const createSellerListing = (
      slug: string,
      label: string,
      options: {
        askAm: number;
        minOfferAm?: number;
        status: "ACTIVE" | "PAUSED" | "SOLD" | "EXPIRED" | "REMOVED";
        createdAt: number;
        expiresAt: number;
        offerCount?: number;
        categorySlug?: string;
        city?: string;
        condition?: string;
        initialAskAm?: number;
        priceDropEnabled?: number;
      },
    ) =>
      createListing(client, {
        id: listingFixtureId(slug, project),
        seller: sellerId,
        category: category(options.categorySlug ?? "maison"),
        title: listingFixtureTitle(label, project),
        description: `Description de test pour ${label}, annonce du vendeur ${E2E_LISTING_SELLER_NAMES[project]}.`,
        condition: options.condition ?? "BON_ETAT",
        city: options.city ?? "Casablanca",
        askAm: options.askAm,
        minOfferAm: options.minOfferAm ?? Math.ceil(options.askAm / 2_000) * 1_000,
        shippingAm: 3_000,
        initialAskAm: options.initialAskAm ?? options.askAm,
        offerCount: options.offerCount ?? 0,
        priceDropEnabled: options.priceDropEnabled ?? 0,
        status: options.status,
        expiresAt: options.expiresAt,
        createdAt: options.createdAt,
        updatedAt: options.createdAt,
      });

    const activeExpiry = now + 14 * DAY_MS;
    const pausedExpiry = now + 14 * DAY_MS;

    const dashboardActive = createSellerListing("dashboard-active", "Table de salon", {
      askAm: 50_000,
      offerCount: 2,
      status: "ACTIVE",
      createdAt: now - 20_000,
      expiresAt: activeExpiry,
    });
    addListingImage(client, dashboardActive.id, "jpegA", 0);
    createSellerListing("dashboard-paused", "Fauteuil en rotin", {
      askAm: 30_000,
      status: "PAUSED",
      createdAt: now - 21_000,
      expiresAt: pausedExpiry,
    });
    createSellerListing("dashboard-sold", "Vélo de ville", {
      askAm: 70_000,
      status: "SOLD",
      createdAt: now - 22_000,
      expiresAt: now + 7 * DAY_MS,
    });
    createSellerListing("dashboard-expired", "Machine à café", {
      askAm: 22_000,
      status: "EXPIRED",
      createdAt: now - 23_000,
      expiresAt: now - DAY_MS,
    });
    createSellerListing("dashboard-removed", "Livre ancien", {
      askAm: 15_000,
      status: "REMOVED",
      createdAt: now - 24_000,
      expiresAt: now + 7 * DAY_MS,
    });

    for (let index = 1; index <= 3; index += 1) {
      const pause = createSellerListing(`pause-${index}`, `Objet à mettre en pause ${index}`, {
        askAm: 25_000 + index * 1_000,
        status: "ACTIVE",
        createdAt: now - 30_000 - index * 1_000,
        expiresAt: activeExpiry,
      });
      addListingImage(client, pause.id, "jpegA", 0);

      const removeFree = createSellerListing(
        `remove-free-${index}`,
        `Objet à retirer sans offre ${index}`,
        {
          askAm: 27_000 + index * 1_000,
          status: "ACTIVE",
          createdAt: now - 50_000 - index * 1_000,
          expiresAt: activeExpiry,
        },
      );
      addListingImage(client, removeFree.id, "jpegA", 0);

      const removeWithOffer = createSellerListing(
        `remove-offer-${index}`,
        `Objet à retirer avec offre ${index}`,
        {
          askAm: 28_000 + index * 1_000,
          offerCount: 1,
          status: "ACTIVE",
          createdAt: now - 60_000 - index * 1_000,
          expiresAt: activeExpiry,
        },
      );
      addListingImage(client, removeWithOffer.id, "jpegA", 0);
      const offer = createOffer(client, {
        listing: removeWithOffer.id,
        buyer: buyerId,
        amount: 20_000,
        status: "PENDING",
        now: now - 1_000,
        expiresAt: now + 30 * DAY_MS,
      });
      postOfferHold(client, buyerId, offer.amountAm + offer.shippingAm);
    }

    const editMaterial = createSellerListing("edit-material", "Objet à modifier", {
      askAm: 50_000,
      minOfferAm: 30_000,
      status: "ACTIVE",
      createdAt: now - 70_000,
      expiresAt: activeExpiry,
    });
    addListingImage(client, editMaterial.id, "jpegA", 0);
    addListingImage(client, editMaterial.id, "jpegB", 1);

    const editInvalidMin = createSellerListing("edit-invalid-min", "Objet à revalider", {
      askAm: 50_000,
      minOfferAm: 30_000,
      status: "ACTIVE",
      createdAt: now - 70_250,
      expiresAt: activeExpiry,
    });
    addListingImage(client, editInvalidMin.id, "jpegA", 0);

    const removePreview = createSellerListing("remove-preview", "Objet à prévisualiser", {
      askAm: 24_000,
      status: "ACTIVE",
      createdAt: now - 70_500,
      expiresAt: activeExpiry,
    });
    addListingImage(client, removePreview.id, "jpegA", 0);

    const editFree = createSellerListing("edit-free", "Objet à renommer", {
      askAm: 45_000,
      status: "ACTIVE",
      createdAt: now - 71_000,
      expiresAt: activeExpiry,
    });
    addListingImage(client, editFree.id, "jpegA", 0);

    const imageSingle = createSellerListing("image-single", "Objet avec une seule image", {
      askAm: 40_000,
      status: "ACTIVE",
      createdAt: now - 72_000,
      expiresAt: activeExpiry,
    });
    addListingImage(client, imageSingle.id, "jpegB", 0);

    const imageMulti = createSellerListing("image-multi", "Objet avec plusieurs images", {
      askAm: 42_000,
      status: "ACTIVE",
      createdAt: now - 73_000,
      expiresAt: activeExpiry,
    });
    addListingImage(client, imageMulti.id, "jpegA", 0);
    addListingImage(client, imageMulti.id, "png", 1);

    // M9-06 dedicated edit-image and removal-quote fixtures: each mutating
    // image flow gets its own listing so parallel specs cannot race the
    // shared image-multi / remove-preview rows.
    const imageAdd = createSellerListing("image-add", "Objet avec une image à ajouter", {
      askAm: 41_000,
      status: "ACTIVE",
      createdAt: now - 80_000,
      expiresAt: activeExpiry,
    });
    addListingImage(client, imageAdd.id, "jpegA", 0);

    const imageDelete = createSellerListing("image-delete", "Objet avec deux images", {
      askAm: 43_000,
      status: "ACTIVE",
      createdAt: now - 81_000,
      expiresAt: activeExpiry,
    });
    addListingImage(
      client,
      imageDelete.id,
      project === "chromium" ? "jpegDeleteChromiumA" : "jpegDeleteMobileA",
      0,
    );
    addListingImage(
      client,
      imageDelete.id,
      project === "chromium" ? "jpegDeleteChromiumB" : "jpegDeleteMobileB",
      1,
    );

    const imageInvalid = createSellerListing("image-invalid", "Objet avant image invalide", {
      askAm: 44_000,
      status: "ACTIVE",
      createdAt: now - 82_000,
      expiresAt: activeExpiry,
    });
    addListingImage(client, imageInvalid.id, "jpegB", 0);

    const imageFull = createSellerListing("image-full", "Objet avec trois images", {
      askAm: 46_000,
      status: "ACTIVE",
      createdAt: now - 83_000,
      expiresAt: activeExpiry,
    });
    addListingImage(client, imageFull.id, "jpegA", 0);
    addListingImage(client, imageFull.id, "jpegB", 1);
    addListingImage(client, imageFull.id, "jpegC", 2);

    const removeQuote = createSellerListing(
      "remove-quote",
      "Objet avec offre pour aperçu du retrait",
      {
        askAm: 29_000,
        offerCount: 1,
        status: "ACTIVE",
        createdAt: now - 84_000,
        expiresAt: activeExpiry,
      },
    );
    addListingImage(client, removeQuote.id, "jpegA", 0);
    const quoteOffer = createOffer(client, {
      listing: removeQuote.id,
      buyer: buyerId,
      amount: 20_000,
      status: "PENDING",
      now: now - 1_000,
      expiresAt: now + 30 * DAY_MS,
    });
    postOfferHold(client, buyerId, quoteOffer.amountAm + quoteOffer.shippingAm);
  }

  seedFixtureUser(
    client,
    crypto,
    {
      email: E2E_LISTING_NON_KYC_EMAIL,
      name: "Vendeur Sans KYC",
      kycStatus: "NOT_SUBMITTED",
      password: E2E_LISTING_PASSWORD,
    },
    now,
  );
  seedFixtureUser(
    client,
    crypto,
    {
      email: E2E_LISTING_INSUFFICIENT_EMAIL,
      name: "Vendeur Sans AM",
      kycStatus: "APPROVED",
      password: E2E_LISTING_PASSWORD,
    },
    now,
  );

  // M9-06 dedicated sellers. The empty, pending, and rejected accounts are
  // read-only in the specs; the dashboard seller owns a fixed listing set
  // (2 active, 1 paused, 1 sold, 1 expired, 1 removed; 7 paid offers in
  // total across the four non-terminal rows) that pins the stat values.
  seedFixtureUser(
    client,
    crypto,
    {
      email: E2E_LISTING_EMPTY_SELLER_EMAIL,
      name: "Vendeur Vide",
      kycStatus: "APPROVED",
      password: E2E_LISTING_PASSWORD,
    },
    now,
  );
  seedKycGateUser(
    client,
    crypto,
    {
      email: E2E_LISTING_KYC_PENDING_EMAIL,
      name: "Vendeur KYC En Attente",
      status: "PENDING",
    },
    now,
  );
  seedKycGateUser(
    client,
    crypto,
    {
      email: E2E_LISTING_KYC_REJECTED_EMAIL,
      name: "Vendeur KYC Refusé",
      status: "REJECTED",
    },
    now,
  );

  const dashboardSellerId = seedFixtureUser(
    client,
    crypto,
    {
      email: E2E_LISTING_DASHBOARD_SELLER_EMAIL,
      name: "Vendeur Tableau de Bord",
      kycStatus: "APPROVED",
      password: E2E_LISTING_PASSWORD,
    },
    now,
  );
  const dashboardFixtures: {
    id: string;
    title: string;
    askAm: number;
    offerCount: number;
    status: "ACTIVE" | "PAUSED" | "SOLD" | "EXPIRED" | "REMOVED";
    createdAt: number;
    expiresAt: number;
  }[] = [
    {
      id: "e2e-seller-dashboard-active-un",
      title: "Objet du tableau de bord actif un",
      askAm: 50_000,
      offerCount: 2,
      status: "ACTIVE",
      createdAt: now - 90_000,
      expiresAt: now + 14 * DAY_MS,
    },
    {
      id: "e2e-seller-dashboard-active-deux",
      title: "Objet du tableau de bord actif deux",
      askAm: 31_000,
      offerCount: 1,
      status: "ACTIVE",
      createdAt: now - 91_000,
      expiresAt: now + 14 * DAY_MS,
    },
    {
      id: "e2e-seller-dashboard-pause",
      title: "Objet du tableau de bord en pause",
      askAm: 32_000,
      offerCount: 0,
      status: "PAUSED",
      createdAt: now - 92_000,
      expiresAt: now + 14 * DAY_MS,
    },
    {
      id: "e2e-seller-dashboard-vendu",
      title: "Objet du tableau de bord vendu",
      askAm: 71_000,
      offerCount: 4,
      status: "SOLD",
      createdAt: now - 93_000,
      expiresAt: now + 7 * DAY_MS,
    },
    {
      id: "e2e-seller-dashboard-expire",
      title: "Objet du tableau de bord expiré",
      askAm: 22_000,
      offerCount: 0,
      status: "EXPIRED",
      createdAt: now - 94_000,
      expiresAt: now - DAY_MS,
    },
    {
      id: "e2e-seller-dashboard-retire",
      title: "Objet du tableau de bord retiré",
      askAm: 15_000,
      offerCount: 0,
      status: "REMOVED",
      createdAt: now - 95_000,
      expiresAt: now + 7 * DAY_MS,
    },
  ];
  for (const fixture of dashboardFixtures) {
    const listing = createListing(client, {
      id: fixture.id,
      seller: dashboardSellerId,
      category: category("maison"),
      title: fixture.title,
      description: `Description de test pour ${fixture.title}, annonce du vendeur tableau de bord.`,
      condition: "BON_ETAT",
      city: "Casablanca",
      askAm: fixture.askAm,
      minOfferAm: Math.ceil(fixture.askAm / 2_000) * 1_000,
      shippingAm: 3_000,
      initialAskAm: fixture.askAm,
      offerCount: fixture.offerCount,
      priceDropEnabled: 0,
      status: fixture.status,
      expiresAt: fixture.expiresAt,
      createdAt: fixture.createdAt,
      updatedAt: fixture.createdAt,
    });
    addListingImage(client, listing.id, "jpegA", 0);
  }
}

function seedOfferFixtures(client: ReturnType<typeof openDatabase>): void {
  const crypto = createCrypto();
  const now = Date.now();
  const categoryRows = client.db.select().from(categories).all();
  const categoryBySlug = new Map(categoryRows.map((row) => [row.slug, row]));

  const category = (slug: string) => {
    const row = categoryBySlug.get(slug);
    if (row === undefined) {
      throw new Error(`Missing seeded category: ${slug}`);
    }
    return row;
  };

  const seedBuyer = (scenario: string, project: string): string => {
    const id = seedFixtureUser(
      client,
      crypto,
      {
        email: offerUserEmail("buyer", scenario, project),
        name: offerUserName("buyer", scenario, project),
        kycStatus: "APPROVED",
        password: E2E_OFFERS_PASSWORD,
      },
      now,
    );
    fundFixtureWallet(client, id);
    return id;
  };

  const seedObserver = (scenario: string, project: string): string =>
    seedFixtureUser(
      client,
      crypto,
      {
        email: offerUserEmail("observer", scenario, project),
        name: offerUserName("observer", scenario, project),
        kycStatus: "APPROVED",
        password: E2E_OFFERS_PASSWORD,
      },
      now,
    );

  let scenarioIndex = 0;

  for (const project of E2E_OFFERS_PROJECTS) {
    const sellerId = seedFixtureUser(
      client,
      crypto,
      {
        email: offerSellerEmail(project),
        name: offerSellerName(project),
        kycStatus: "APPROVED",
        password: E2E_OFFERS_PASSWORD,
      },
      now,
    );
    fundFixtureWallet(client, sellerId);

    const seedListing = (
      scenario: E2EOfferScenario,
      options: {
        askAm: number;
        minOfferAm: number;
        shippingAm: number;
        offerCount: number;
      },
    ) => {
      scenarioIndex += 1;
      const createdAt = now - 200_000 - scenarioIndex * 1_000;
      const listing = createListing(client, {
        id: offerListingId(scenario, project),
        seller: sellerId,
        category: category("maison"),
        title: offerListingTitle(scenario, project),
        description: `Description de test pour ${offerListingTitle(scenario, project)}, annonce du vendeur ${offerSellerName(project)}.`,
        condition: "BON_ETAT",
        city: "Casablanca",
        askAm: options.askAm,
        minOfferAm: options.minOfferAm,
        shippingAm: options.shippingAm,
        initialAskAm: options.askAm,
        offerCount: options.offerCount,
        priceDropEnabled: 0,
        status: "ACTIVE",
        expiresAt: now + 30 * DAY_MS,
        createdAt,
        updatedAt: createdAt,
      });
      addListingImage(client, listing.id, "jpegA", 0);
      return listing;
    };

    const seedPendingOffer = (scenario: string, buyerId: string, amount: number) => {
      const offer = createOffer(client, {
        id: offerRowId(scenario, project),
        listing: offerListingId(scenario as E2EOfferScenario, project),
        buyer: buyerId,
        amount,
        status: "PENDING",
        // Far-future expiry: the M9-07 full-loop spec advances the shared
        // clock by 7 days, and its sweep must not expire these fixtures.
        expiresAt: now + 30 * DAY_MS,
      });
      postOfferHold(client, buyerId, offer.amountAm + offer.shippingAm);
      return offer;
    };

    const seedCounter = (scenario: string, buyerId: string) => {
      const parent = seedPendingOffer(scenario, buyerId, 60_000);
      createOffer(client, {
        id: offerCounterRowId(scenario, project),
        kind: "SELLER_COUNTER",
        listing: offerListingId(scenario as E2EOfferScenario, project),
        parentOffer: parent,
        amount: 70_000,
        feeAm: 0,
        status: "PENDING",
        expiresAt: now + 30 * DAY_MS,
      });
    };

    seedListing("happy", { askAm: 100_000, minOfferAm: 50_000, shippingAm: 3_000, offerCount: 0 });
    seedListing("validation", {
      askAm: 100_000,
      minOfferAm: 50_000,
      shippingAm: 3_000,
      offerCount: 0,
    });
    seedListing("withdraw", {
      askAm: 90_000,
      minOfferAm: 45_000,
      shippingAm: 2_000,
      offerCount: 1,
    });
    seedListing("buy-now", {
      askAm: 80_000,
      minOfferAm: 40_000,
      shippingAm: 3_000,
      offerCount: 0,
    });
    seedListing("sell-counter", {
      askAm: 100_000,
      minOfferAm: 50_000,
      shippingAm: 3_000,
      offerCount: 1,
    });
    seedListing("sell-accept", {
      askAm: 90_000,
      minOfferAm: 45_000,
      shippingAm: 2_000,
      offerCount: 1,
    });
    seedListing("sell-reject", {
      askAm: 90_000,
      minOfferAm: 45_000,
      shippingAm: 2_000,
      offerCount: 1,
    });
    seedListing("counter-reject", {
      askAm: 100_000,
      minOfferAm: 50_000,
      shippingAm: 3_000,
      offerCount: 1,
    });
    seedListing("counter-accept", {
      askAm: 100_000,
      minOfferAm: 50_000,
      shippingAm: 3_000,
      offerCount: 1,
    });
    seedListing("no-js", { askAm: 80_000, minOfferAm: 40_000, shippingAm: 2_000, offerCount: 0 });
    seedListing("mobile", {
      askAm: 100_000,
      minOfferAm: 50_000,
      shippingAm: 3_000,
      offerCount: 1,
    });
    seedListing("statuses", {
      askAm: 100_000,
      minOfferAm: 50_000,
      shippingAm: 3_000,
      offerCount: 3,
    });
    seedListing("countered-detail", {
      askAm: 100_000,
      minOfferAm: 50_000,
      shippingAm: 3_000,
      offerCount: 1,
    });
    seedListing("counter-expired", {
      askAm: 100_000,
      minOfferAm: 50_000,
      shippingAm: 3_000,
      offerCount: 1,
    });
    seedListing("nojs-counter", {
      askAm: 100_000,
      minOfferAm: 50_000,
      shippingAm: 3_000,
      offerCount: 1,
    });
    seedListing("nojs-withdraw", {
      askAm: 90_000,
      minOfferAm: 45_000,
      shippingAm: 2_000,
      offerCount: 1,
    });
    seedListing("nojs-buy-now", {
      askAm: 80_000,
      minOfferAm: 40_000,
      shippingAm: 3_000,
      offerCount: 0,
    });

    const withdrawBuyerId = seedBuyer("withdraw", project);
    seedPendingOffer("withdraw", withdrawBuyerId, 60_000);

    const sellCounterBuyerId = seedBuyer("sell-counter", project);
    seedPendingOffer("sell-counter", sellCounterBuyerId, 60_000);

    const sellAcceptBuyerId = seedBuyer("sell-accept", project);
    seedPendingOffer("sell-accept", sellAcceptBuyerId, 50_000);

    const sellRejectBuyerId = seedBuyer("sell-reject", project);
    seedPendingOffer("sell-reject", sellRejectBuyerId, 50_000);

    const counterRejectBuyerId = seedBuyer("counter-reject", project);
    seedCounter("counter-reject", counterRejectBuyerId);

    const counterAcceptBuyerId = seedBuyer("counter-accept", project);
    seedCounter("counter-accept", counterAcceptBuyerId);

    const mobileBuyerId = seedBuyer("mobile", project);
    seedPendingOffer("mobile", mobileBuyerId, 60_000);

    const statusesBuyerId = seedBuyer("statuses", project);
    for (const [status, amount] of [
      ["ACCEPTED", 60_000],
      ["EXPIRED", 55_000],
      ["CANCELLED", 58_000],
    ] as const) {
      createOffer(client, {
        id: offerRowId(status.toLowerCase(), project),
        listing: offerListingId("statuses", project),
        buyer: statusesBuyerId,
        amount,
        status,
      });
    }

    // M9-02 read-only fixtures: a countered parent whose counter stays
    // pending, and a counter already expired, neither mutated by any spec.
    const counteredDetailBuyerId = seedBuyer("countered-detail", project);
    seedCounter("countered-detail", counteredDetailBuyerId);

    const counterExpiredBuyerId = seedBuyer("counter-expired", project);
    const expiredParent = seedPendingOffer("counter-expired", counterExpiredBuyerId, 60_000);
    createOffer(client, {
      id: offerCounterRowId("counter-expired", project),
      kind: "SELLER_COUNTER",
      listing: offerListingId("counter-expired", project),
      parentOffer: expiredParent,
      amount: 70_000,
      feeAm: 0,
      status: "EXPIRED",
    });

    // M9-02 no-JS fixtures: one pending offer per chained action.
    const noJsCounterBuyerId = seedBuyer("nojs-counter", project);
    seedPendingOffer("nojs-counter", noJsCounterBuyerId, 60_000);

    const noJsWithdrawBuyerId = seedBuyer("nojs-withdraw", project);
    seedPendingOffer("nojs-withdraw", noJsWithdrawBuyerId, 60_000);

    // M9-02 status-filter pair: a dedicated seller and buyer whose only
    // listing carries one offer per seeded status (no COUNTERED row), so
    // filtering either list can assert exact counts without racing the
    // shared offer seller or the statuses buyer above.
    const filtersSellerId = seedFixtureUser(
      client,
      crypto,
      {
        email: offerUserEmail("seller", "filters", project),
        name: offerUserName("seller", "filters", project),
        kycStatus: "APPROVED",
        password: E2E_OFFERS_PASSWORD,
      },
      now,
    );
    fundFixtureWallet(client, filtersSellerId);
    scenarioIndex += 1;
    const filtersCreatedAt = now - 200_000 - scenarioIndex * 1_000;
    const filtersListing = createListing(client, {
      id: offerListingId("filters", project),
      seller: filtersSellerId,
      category: category("maison"),
      title: offerListingTitle("filters", project),
      description: `Description de test pour ${offerListingTitle("filters", project)}, annonce du vendeur ${offerUserName("seller", "filters", project)}.`,
      condition: "BON_ETAT",
      city: "Casablanca",
      askAm: 100_000,
      minOfferAm: 50_000,
      shippingAm: 3_000,
      initialAskAm: 100_000,
      offerCount: 6,
      priceDropEnabled: 0,
      status: "ACTIVE",
      expiresAt: now + 30 * DAY_MS,
      createdAt: filtersCreatedAt,
      updatedAt: filtersCreatedAt,
    });
    addListingImage(client, filtersListing.id, "jpegA", 0);
    const filtersBuyerId = seedBuyer("filters", project);
    for (const [status, amount] of [
      ["PENDING", 60_000],
      ["WITHDRAWN", 61_000],
      ["REJECTED", 62_000],
      ["ACCEPTED", 55_000],
      ["EXPIRED", 56_000],
      ["CANCELLED", 57_000],
    ] as const) {
      const filterOffer = createOffer(client, {
        id: offerRowId(`filters-${status.toLowerCase()}`, project),
        listing: filtersListing.id,
        buyer: filtersBuyerId,
        amount,
        status,
        ...(status === "PENDING" ? { expiresAt: now + 30 * DAY_MS } : {}),
      });
      if (status === "PENDING") {
        postOfferHold(client, filtersBuyerId, filterOffer.amountAm + filterOffer.shippingAm);
      }
    }

    // Buyers used by happy-path and read-only auth flows.
    seedBuyer("happy", project);
    seedBuyer("validation", project);
    seedBuyer("buy-now", project);
    seedBuyer("no-js", project);
    seedBuyer("nojs-buy-now", project);
    seedObserver("buy-now", project);
    seedObserver("idor", project);

    // Empty lists.
    seedFixtureUser(
      client,
      crypto,
      {
        email: offerUserEmail("buyer", "empty", project),
        name: offerUserName("buyer", "empty", project),
        kycStatus: "APPROVED",
        password: E2E_OFFERS_PASSWORD,
      },
      now,
    );
    seedFixtureUser(
      client,
      crypto,
      {
        email: offerUserEmail("seller", "empty", project),
        name: offerUserName("seller", "empty", project),
        kycStatus: "APPROVED",
        password: E2E_OFFERS_PASSWORD,
      },
      now,
    );
  }

  seedFixtureUser(
    client,
    crypto,
    {
      email: E2E_OFFERS_NON_KYC_EMAIL,
      name: "Offres Sans KYC",
      kycStatus: "NOT_SUBMITTED",
      password: E2E_OFFERS_PASSWORD,
    },
    now,
  );
}

type OrderFixtureOptions = {
  slug: E2EOrderScenario;
  project: E2EOrdersProject;
  status: OrderStatus;
  askAm: number;
  shippingAm?: number;
  createdAt: number;
  seller?: string;
  buyer?: string;
  shipByAt?: number;
  shippedAt?: number | null;
  deliveredAt?: number | null;
  autoConfirmAt?: number | null;
  disputeWindowEndsAt?: number | null;
  completedAt?: number | null;
  cancelledAt?: number | null;
  cancelReason?: string | null;
  dispute?: {
    status?: "OPEN" | "RESOLVED_REFUND" | "RESOLVED_RELEASE" | "RESOLVED_SPLIT";
    reason?: "NOT_AS_DESCRIBED" | "DAMAGED" | "NOT_RECEIVED" | "OTHER";
    description?: string;
    resolution?: "REFUND" | "RELEASE" | "SPLIT" | null;
    resolutionNote?: string | null;
  } | null;
  review?: { rating: number; comment: string | null } | null;
};

/**
 * Order pages need known buyers, sellers, and orders without driving product
 * flows before the test. Rows are inserted directly so the UI spec starts from
 * an exact status. Each mutating flow gets its own project-specific order.
 */
function seedOrderFixtures(client: ReturnType<typeof openDatabase>, adminId: string): void {
  const crypto = createCrypto();
  const now = Date.now();
  const categoryRows = client.db.select().from(categories).all();
  const categoryBySlug = new Map(categoryRows.map((row) => [row.slug, row]));

  const category = (slug: string) => {
    const row = categoryBySlug.get(slug);
    if (row === undefined) {
      throw new Error(`Missing seeded category: ${slug}`);
    }
    return row;
  };

  const seedUser = (email: string, name: string): string =>
    seedFixtureUser(
      client,
      crypto,
      {
        email,
        name,
        kycStatus: "APPROVED",
        password: E2E_ORDERS_PASSWORD,
      },
      now,
    );

  for (const project of E2E_ORDERS_PROJECTS) {
    const sellerId = seedUser(orderSellerEmail(project), orderSellerName(project));
    const buyerId = seedUser(orderBuyerEmail(project), orderBuyerName(project));
    const reviewSellerId = seedUser(
      orderReviewSellerEmail(project),
      orderReviewSellerName(project),
    );
    const reviewDisplaySellerId = seedUser(
      orderReviewDisplaySellerEmail(project),
      orderReviewDisplaySellerName(project),
    );
    const reviewSplitSellerId = seedUser(
      orderReviewSplitSellerEmail(project),
      orderReviewSplitSellerName(project),
    );
    const reviewNojsSellerId = seedUser(
      orderReviewNojsSellerEmail(project),
      orderReviewNojsSellerName(project),
    );
    seedUser(orderIntruderEmail(project), `Intrus Commandes ${project}`);
    seedUser(orderEmptyBuyerEmail(project), `Acheteur Commandes Vide ${project}`);
    seedUser(orderEmptySellerEmail(project), `Vendeur Commandes Vide ${project}`);

    const addAudit = (
      orderId: string,
      action: string,
      actorId: string | null,
      at: number,
      metadata: Record<string, unknown> | null = null,
    ): void => {
      client.db
        .insert(auditLog)
        .values({
          id: randomUUID(),
          actorId,
          action,
          entityType: "ORDER",
          entityId: orderId,
          metadataJson: metadata === null ? null : JSON.stringify(metadata),
          createdAt: at,
        })
        .run();
    };

    const createScenario = (options: OrderFixtureOptions) => {
      const seller = options.seller ?? sellerId;
      const buyer = options.buyer ?? buyerId;
      const shippingAm = options.shippingAm ?? 3_000;
      const title = orderListingTitle(options.slug, project);
      const listing = createListing(client, {
        id: orderListingId(options.slug, project),
        seller,
        category: category("maison"),
        title,
        description: `Description de test pour « ${title} », en bon état.`,
        condition: "BON_ETAT",
        city: "Casablanca",
        askAm: options.askAm,
        minOfferAm: Math.ceil(options.askAm / 2_000) * 1_000,
        shippingAm,
        initialAskAm: options.askAm,
        offerCount: 0,
        priceDropEnabled: 0,
        status: "SOLD",
        expiresAt: now + 30 * DAY_MS,
        createdAt: options.createdAt,
        updatedAt: options.createdAt,
      });

      const order = createOrder(client, {
        id: orderFixtureId(options.slug, project),
        listing,
        buyer,
        status: options.status,
        createdAt: options.createdAt,
        // Far-future defaults: the M9-07 full-loop spec advances the shared
        // clock by 7 days; non-terminal deadlines must survive that sweep.
        shipByAt: options.shipByAt ?? now + 30 * DAY_MS,
        shippedAt: options.shippedAt ?? null,
        deliveredAt: options.deliveredAt ?? null,
        autoConfirmAt: options.autoConfirmAt ?? null,
        disputeWindowEndsAt: options.disputeWindowEndsAt ?? null,
        completedAt: options.completedAt ?? null,
        cancelledAt: options.cancelledAt ?? null,
        cancelReason: options.cancelReason ?? null,
      });

      addAudit(order.id, "ORDER_FUNDED", seller, options.createdAt);
      if (options.shippedAt !== null && options.shippedAt !== undefined) {
        addAudit(order.id, "ORDER_SHIPPED", seller, options.shippedAt);
      }
      if (options.deliveredAt !== null && options.deliveredAt !== undefined) {
        addAudit(order.id, "ORDER_DELIVERED", buyer, options.deliveredAt);
      }
      if (options.status === "COMPLETED") {
        addAudit(order.id, "ORDER_COMPLETED", null, options.completedAt ?? options.createdAt);
      }
      if (options.status === "CANCELLED") {
        addAudit(order.id, "ORDER_CANCELLED", buyer, options.cancelledAt ?? options.createdAt);
      }

      if (options.dispute !== null && options.dispute !== undefined) {
        const dispute = createDispute(client, {
          id: disputeFixtureId(options.slug, project),
          order,
          openedBy: buyer,
          reason: options.dispute.reason ?? "NOT_AS_DESCRIBED",
          description:
            options.dispute.description ??
            `Litige de test pour « ${title} », décrit pour la page de litige.`,
          status: options.dispute.status ?? "OPEN",
          resolution: options.dispute.resolution ?? null,
          resolutionNote: options.dispute.resolutionNote ?? null,
          resolvedBy: (options.dispute.status ?? "OPEN") === "OPEN" ? null : adminId,
          resolvedAt:
            (options.dispute.status ?? "OPEN") === "OPEN"
              ? null
              : (options.completedAt ?? now - DAY_MS),
          createdAt: options.deliveredAt ?? options.createdAt,
        });
        addAudit(order.id, "ORDER_DISPUTED", buyer, dispute.createdAt, {
          reason: dispute.reason,
        });
        if (dispute.status !== "OPEN") {
          addAudit(order.id, "DISPUTE_RESOLVED", adminId, dispute.resolvedAt ?? now, {
            resolution: (dispute.resolution ?? "").toLowerCase(),
          });
        }
      }

      if (options.review !== null && options.review !== undefined) {
        const review = createReview(client, {
          id: `e2e-review-${options.slug}-${project}`,
          order,
          rating: options.review.rating,
          comment: options.review.comment,
          createdAt: options.createdAt + 1_000,
        });
        addAudit(order.id, "REVIEW_RECEIVED", buyer, review.createdAt, {
          rating: review.rating,
        });
      }

      return order;
    };

    const day = DAY_MS;
    const at = (offsetMs: number) => now - offsetMs;

    // Stable rows for status badges and read-only assertions.
    createScenario({
      slug: "badge-funded",
      project,
      status: "FUNDED",
      askAm: 45_000,
      createdAt: at(1_000),
      shipByAt: now + 30 * day,
    });
    createScenario({
      slug: "badge-shipped",
      project,
      status: "SHIPPED",
      askAm: 46_000,
      createdAt: at(2_000),
      shipByAt: at(4 * day),
      shippedAt: at(2 * day),
      autoConfirmAt: now + 30 * day,
    });
    createScenario({
      slug: "badge-delivered",
      project,
      status: "DELIVERED",
      askAm: 47_000,
      createdAt: at(3_000),
      shipByAt: at(5 * day),
      shippedAt: at(3 * day),
      deliveredAt: at(day),
      autoConfirmAt: now + 11 * day,
      disputeWindowEndsAt: now + 30 * day,
    });
    createScenario({
      slug: "badge-disputed",
      project,
      status: "DISPUTED",
      askAm: 48_000,
      createdAt: at(4_000),
      shipByAt: at(6 * day),
      shippedAt: at(4 * day),
      deliveredAt: at(2 * day),
      autoConfirmAt: now + 10 * day,
      disputeWindowEndsAt: now + 30 * day,
      dispute: {
        reason: "DAMAGED",
        description: "Le colis est arrivé endommagé, l'article est fissuré sur le côté.",
      },
    });
    createScenario({
      slug: "badge-completed",
      project,
      status: "COMPLETED",
      askAm: 49_000,
      createdAt: at(5_000),
      shipByAt: at(14 * day),
      shippedAt: at(12 * day),
      deliveredAt: at(10 * day),
      autoConfirmAt: at(1 * day),
      disputeWindowEndsAt: at(3 * day),
      completedAt: at(3 * day),
      review: { rating: 4, comment: "Très bon échange, article conforme." },
    });
    createScenario({
      slug: "badge-refunded",
      project,
      status: "REFUNDED",
      askAm: 50_000,
      createdAt: at(6_000),
      shipByAt: at(13 * day),
      shippedAt: at(11 * day),
      deliveredAt: at(9 * day),
      autoConfirmAt: at(1 * day),
      disputeWindowEndsAt: at(2 * day),
      dispute: {
        reason: "NOT_AS_DESCRIBED",
        description: "L'article reçu ne correspond pas du tout à la description de l'annonce.",
        status: "RESOLVED_REFUND",
        resolution: "REFUND",
        resolutionNote: "Article non conforme, remboursement accepté.",
      },
    });
    createScenario({
      slug: "badge-split",
      project,
      status: "SPLIT",
      askAm: 51_000,
      createdAt: at(7_000),
      shipByAt: at(13 * day),
      shippedAt: at(11 * day),
      deliveredAt: at(9 * day),
      autoConfirmAt: at(1 * day),
      disputeWindowEndsAt: at(2 * day),
      completedAt: at(2 * day),
      dispute: {
        reason: "OTHER",
        description: "Un défaut mineur a été constaté, les deux parties se sont entendues.",
        status: "RESOLVED_SPLIT",
        resolution: "SPLIT",
        resolutionNote: "Partage du séquestre entre l'acheteur et le vendeur.",
      },
    });
    createScenario({
      slug: "badge-cancelled",
      project,
      status: "CANCELLED",
      askAm: 52_000,
      createdAt: at(8_000),
      shipByAt: now + day,
      cancelledAt: at(day),
      cancelReason: "BUYER_CANCELLED",
    });
    createScenario({
      slug: "resolved-release",
      project,
      status: "COMPLETED",
      askAm: 53_000,
      createdAt: at(9_000),
      shipByAt: at(17 * day),
      shippedAt: at(15 * day),
      deliveredAt: at(12 * day),
      autoConfirmAt: at(1 * day),
      disputeWindowEndsAt: at(5 * day),
      completedAt: at(4 * day),
      dispute: {
        reason: "DAMAGED",
        description: "Le vendeur a fourni les photos et le suivi demandés par l'acheteur.",
        status: "RESOLVED_RELEASE",
        resolution: "RELEASE",
        resolutionNote: "Le vendeur a livré conformément.",
      },
    });

    // One dedicated order per mutating flow.
    createScenario({
      slug: "ship",
      project,
      status: "FUNDED",
      askAm: 54_000,
      createdAt: at(10_000),
      shipByAt: now + 30 * day,
    });
    createScenario({
      slug: "nojs-ship",
      project,
      status: "FUNDED",
      askAm: 55_000,
      createdAt: at(11_000),
      shipByAt: now + 30 * day,
    });
    createScenario({
      slug: "confirm",
      project,
      status: "SHIPPED",
      askAm: 56_000,
      createdAt: at(12_000),
      shipByAt: at(4 * day),
      shippedAt: at(day),
      autoConfirmAt: now + 30 * day,
    });
    createScenario({
      slug: "cancel",
      project,
      status: "FUNDED",
      askAm: 57_000,
      createdAt: at(13_000),
      shipByAt: now + 30 * day,
    });
    createScenario({
      slug: "dispute",
      project,
      status: "DELIVERED",
      askAm: 58_000,
      createdAt: at(14_000),
      shipByAt: at(8 * day),
      shippedAt: at(6 * day),
      deliveredAt: at(day),
      autoConfirmAt: now + 11 * day,
      disputeWindowEndsAt: now + 30 * day,
    });
    createScenario({
      slug: "nojs-dispute",
      project,
      status: "DELIVERED",
      askAm: 59_000,
      createdAt: at(15_000),
      shipByAt: at(8 * day),
      shippedAt: at(6 * day),
      deliveredAt: at(day),
      autoConfirmAt: now + 11 * day,
      disputeWindowEndsAt: now + 30 * day,
    });
    createScenario({
      slug: "review",
      project,
      status: "COMPLETED",
      askAm: 60_000,
      createdAt: at(16_000),
      shipByAt: at(13 * day),
      shippedAt: at(11 * day),
      deliveredAt: at(9 * day),
      autoConfirmAt: at(1 * day),
      disputeWindowEndsAt: at(2 * day),
      completedAt: at(2 * day),
      seller: reviewSellerId,
    });
    createScenario({
      slug: "rated",
      project,
      status: "COMPLETED",
      askAm: 61_000,
      createdAt: at(17_000),
      shipByAt: at(19 * day),
      shippedAt: at(17 * day),
      deliveredAt: at(15 * day),
      autoConfirmAt: at(1 * day),
      disputeWindowEndsAt: at(8 * day),
      completedAt: at(8 * day),
      seller: reviewSellerId,
      review: { rating: 4, comment: "Vendeur sérieux et livraison rapide." },
    });
    createScenario({
      slug: "admin-refund",
      project,
      status: "DISPUTED",
      askAm: 62_000,
      createdAt: at(18_000),
      shipByAt: at(8 * day),
      shippedAt: at(6 * day),
      deliveredAt: at(2 * day),
      autoConfirmAt: now + 10 * day,
      disputeWindowEndsAt: now + 30 * day,
      dispute: {
        reason: "NOT_AS_DESCRIBED",
        description: "Le meuble reçu est plus petit que les dimensions annoncées.",
      },
    });
    createScenario({
      slug: "admin-release",
      project,
      status: "DISPUTED",
      askAm: 64_000,
      createdAt: at(19_000),
      shipByAt: at(8 * day),
      shippedAt: at(6 * day),
      deliveredAt: at(2 * day),
      autoConfirmAt: now + 10 * day,
      disputeWindowEndsAt: now + 30 * day,
      dispute: {
        reason: "OTHER",
        description: "Les deux parties ont fourni leurs preuves, le vendeur demande le versement.",
      },
    });
    createScenario({
      slug: "admin-split",
      project,
      status: "DISPUTED",
      askAm: 45_001,
      createdAt: at(20_000),
      shipByAt: at(8 * day),
      shippedAt: at(6 * day),
      deliveredAt: at(2 * day),
      autoConfirmAt: now + 10 * day,
      disputeWindowEndsAt: now + 30 * day,
      dispute: {
        reason: "NOT_RECEIVED",
        description: "Le colis n'est jamais arrivé, le vendeur affirme l'avoir expédié.",
      },
    });
    createScenario({
      slug: "review-forbidden",
      project,
      status: "COMPLETED",
      askAm: 63_000,
      createdAt: at(20_000),
      shipByAt: at(18 * day),
      shippedAt: at(16 * day),
      deliveredAt: at(11 * day),
      autoConfirmAt: at(1 * day),
      disputeWindowEndsAt: at(4 * day),
      completedAt: at(4 * day),
    });
    // M9-03 dedicated fixtures (see env.ts ORDER_SCENARIO_TITLES): the
    // validation order is only ever submitted invalid input, so it stays
    // FUNDED; the other three are the single mutating flow of their test.
    createScenario({
      slug: "free-shipping",
      project,
      status: "FUNDED",
      askAm: 67_000,
      shippingAm: 0,
      createdAt: at(21_000),
      shipByAt: now + 30 * day,
    });
    createScenario({
      slug: "ship-validation",
      project,
      status: "FUNDED",
      askAm: 66_000,
      createdAt: at(22_000),
      shipByAt: now + 30 * day,
    });
    createScenario({
      slug: "ship-details",
      project,
      status: "FUNDED",
      askAm: 68_000,
      createdAt: at(23_000),
      shipByAt: now + 30 * day,
    });
    createScenario({
      slug: "nojs-confirm",
      project,
      status: "SHIPPED",
      askAm: 69_000,
      createdAt: at(24_000),
      shipByAt: at(4 * day),
      shippedAt: at(day),
      autoConfirmAt: now + 30 * day,
    });
    createScenario({
      slug: "nojs-cancel",
      project,
      status: "FUNDED",
      askAm: 70_000,
      createdAt: at(25_000),
      shipByAt: now + 30 * day,
    });
    // M9-04 fixtures: the window-passed order is seeded already delivered
    // with its seven-day window in the past (the request-start sweep will
    // complete it); the no-JS resolution order carries a fresh open dispute
    // that no other scenario resolves.
    createScenario({
      slug: "window-passed",
      project,
      status: "DELIVERED",
      askAm: 71_000,
      createdAt: at(26_000),
      shipByAt: at(10 * day),
      shippedAt: at(10 * day),
      deliveredAt: at(8 * day),
      autoConfirmAt: now + 6 * day,
      disputeWindowEndsAt: at(1 * day),
    });
    createScenario({
      slug: "nojs-resolve",
      project,
      status: "DISPUTED",
      askAm: 72_000,
      createdAt: at(27_000),
      shipByAt: at(8 * day),
      shippedAt: at(6 * day),
      deliveredAt: at(2 * day),
      autoConfirmAt: now + 10 * day,
      disputeWindowEndsAt: now + 30 * day,
      dispute: {
        reason: "OTHER",
        description: "Le colis est arrivé sans les accessoires annoncés avec l'article.",
      },
    });
    // M9-05 fixtures: each seller below is touched by exactly one mutating
    // review test (or only read), so seller aggregates stay deterministic
    // under fullyParallel runs. The display seller owns one already-rated
    // order (rating 4) plus the order its test reviews with a 5.
    createScenario({
      slug: "review-display-seed",
      project,
      status: "COMPLETED",
      askAm: 73_000,
      createdAt: at(28_000),
      shipByAt: at(15 * day),
      shippedAt: at(13 * day),
      deliveredAt: at(11 * day),
      autoConfirmAt: at(1 * day),
      disputeWindowEndsAt: at(4 * day),
      completedAt: at(4 * day),
      seller: reviewDisplaySellerId,
      review: { rating: 4, comment: "Premier achat chez ce vendeur, article conforme." },
    });
    createScenario({
      slug: "review-display",
      project,
      status: "COMPLETED",
      askAm: 74_000,
      createdAt: at(29_000),
      shipByAt: at(16 * day),
      shippedAt: at(14 * day),
      deliveredAt: at(12 * day),
      autoConfirmAt: at(1 * day),
      disputeWindowEndsAt: at(5 * day),
      completedAt: at(5 * day),
      seller: reviewDisplaySellerId,
    });
    createScenario({
      slug: "review-split",
      project,
      status: "SPLIT",
      askAm: 75_000,
      createdAt: at(30_000),
      shipByAt: at(17 * day),
      shippedAt: at(15 * day),
      deliveredAt: at(13 * day),
      autoConfirmAt: at(1 * day),
      disputeWindowEndsAt: at(6 * day),
      completedAt: at(6 * day),
      seller: reviewSplitSellerId,
    });
    createScenario({
      slug: "review-nojs",
      project,
      status: "COMPLETED",
      askAm: 76_000,
      createdAt: at(31_000),
      shipByAt: at(18 * day),
      shippedAt: at(16 * day),
      deliveredAt: at(14 * day),
      autoConfirmAt: at(1 * day),
      disputeWindowEndsAt: at(7 * day),
      completedAt: at(7 * day),
      seller: reviewNojsSellerId,
    });
  }
}

/**
 * M9-07 full-loop fixtures (see env.ts FULL_LOOP_*): zero-balance accounts pin
 * the exact wallet movements of loop 1; exactly funded accounts pin the
 * 1 AM Buy Now fee of loops 2–3; the three dispute orders arrive DELIVERED so
 * the loop itself opens and resolves each dispute through the UI. All
 * deadlines sit 30 days out so the loop's own 7-day clock advances (and the
 * sweep they trigger) cannot expire these rows.
 */
function seedFullLoopFixtures(client: ReturnType<typeof openDatabase>): void {
  const crypto = createCrypto();
  const now = Date.now();
  const categoryRows = client.db.select().from(categories).all();
  const categoryBySlug = new Map(categoryRows.map((row) => [row.slug, row]));
  const maison = categoryBySlug.get("maison");
  if (maison === undefined) {
    throw new Error("Missing seeded category: maison");
  }

  const seedUser = (
    scenario: E2EFullLoopScenario,
    role: "buyer" | "seller",
    funding: "zero" | "mad-1000" | "mad-2000",
    project: string,
  ): string => {
    const id = seedFixtureUser(
      client,
      crypto,
      {
        email:
          role === "buyer"
            ? fullLoopBuyerEmail(scenario, project)
            : fullLoopSellerEmail(scenario, project),
        name:
          role === "buyer"
            ? fullLoopBuyerName(scenario, project)
            : fullLoopSellerName(scenario, project),
        kycStatus: "APPROVED",
        password: E2E_FULL_LOOP_PASSWORD,
      },
      now,
    );
    if (funding === "mad-1000") {
      postWelcomeBonus(client, id, 100_000);
      postBuyAmSetup(client, id, 100_000);
    }
    if (funding === "mad-2000") {
      postWelcomeBonus(client, id, 200_000);
      postBuyAmSetup(client, id, 200_000);
    }
    return id;
  };

  const addAudit = (orderId: string, action: string, actorId: string, at: number): void => {
    client.db
      .insert(auditLog)
      .values({
        id: randomUUID(),
        actorId,
        action,
        entityType: "ORDER",
        entityId: orderId,
        metadataJson: null,
        createdAt: at,
      })
      .run();
  };

  for (const project of E2E_FULL_LOOP_PROJECTS) {
    let listingIndex = 0;
    const nextCreatedAt = (): number => {
      listingIndex += 1;
      return now - 300_000 - listingIndex * 1_000;
    };

    const seedActiveListing = (
      scenario: E2EFullLoopScenario,
      askAm: number,
      minOfferAm: number,
      shippingAm: number,
    ): void => {
      const createdAt = nextCreatedAt();
      const listing = createListing(client, {
        id: fullLoopListingId(scenario, project),
        seller: seedUser(scenario, "seller", "zero", project),
        category: maison,
        title: fullLoopListingTitle(scenario, project),
        description: `Description de test pour « ${fullLoopListingTitle(scenario, project)} », article en bon état.`,
        condition: "BON_ETAT",
        city: "Casablanca",
        askAm,
        minOfferAm,
        shippingAm,
        initialAskAm: askAm,
        offerCount: 0,
        priceDropEnabled: 0,
        status: "ACTIVE",
        expiresAt: now + 30 * DAY_MS,
        createdAt,
        updatedAt: createdAt,
      });
      addListingImage(client, listing.id, "jpegA", 0);
    };

    seedUser("offer-counter", "buyer", "zero", project);
    seedActiveListing("offer-counter", 45_000, 25_000, 3_000);
    seedUser("buy-now", "buyer", "mad-2000", project);
    seedActiveListing("buy-now", 50_000, 25_000, 3_000);
    seedUser("buyer-cancel", "buyer", "mad-1000", project);
    seedActiveListing("buyer-cancel", 40_000, 20_000, 2_000);
    seedUser("no-ship", "buyer", "mad-1000", project);
    seedActiveListing("no-ship", 40_000, 20_000, 2_000);

    const seedDeliveredOrder = (
      scenario: E2EFullLoopScenario,
      askAm: number,
      shippingAm: number,
      createdAgoMs: number,
    ): void => {
      const buyerId = seedUser(scenario, "buyer", "zero", project);
      const sellerId = seedUser(scenario, "seller", "zero", project);
      const createdAt = now - createdAgoMs;
      const shippedAt = createdAt + DAY_MS;
      const deliveredAt = createdAt + 2 * DAY_MS;
      const title = fullLoopListingTitle(scenario, project);
      const listing = createListing(client, {
        id: fullLoopListingId(scenario, project),
        seller: sellerId,
        category: maison,
        title,
        description: `Description de test pour « ${title} », article en bon état.`,
        condition: "BON_ETAT",
        city: "Casablanca",
        askAm,
        minOfferAm: Math.ceil(askAm / 2_000) * 1_000,
        shippingAm,
        initialAskAm: askAm,
        offerCount: 0,
        priceDropEnabled: 0,
        status: "SOLD",
        expiresAt: now + 30 * DAY_MS,
        createdAt,
        updatedAt: createdAt,
      });
      addListingImage(client, listing.id, "jpegA", 0);

      const order = createOrder(client, {
        id: fullLoopOrderId(scenario, project),
        listing,
        buyer: buyerId,
        status: "DELIVERED",
        createdAt,
        shipByAt: createdAt + 3 * DAY_MS,
        shippedAt,
        deliveredAt,
        autoConfirmAt: now + 30 * DAY_MS,
        disputeWindowEndsAt: now + 30 * DAY_MS,
      });
      addAudit(order.id, "ORDER_FUNDED", sellerId, createdAt);
      addAudit(order.id, "ORDER_SHIPPED", sellerId, shippedAt);
      addAudit(order.id, "ORDER_DELIVERED", buyerId, deliveredAt);
    };

    seedDeliveredOrder("dispute-refund", 50_000, 3_000, 3 * DAY_MS);
    seedDeliveredOrder("dispute-release", 60_000, 3_000, 4 * DAY_MS);
    seedDeliveredOrder("dispute-split", 45_001, 3_000, 5 * DAY_MS);
  }
}

// M9-07 clock containment: the full-loop spec advances the shared simulated
// clock by 7 days (twice per project run). With the production 7-day session
// TTL every other spec's session would expire (and be deleted on load) inside
// that window, so the harness uses 30 days. Session expiry itself is covered
// by the Vitest integration suite against the real config.
process.env.SESSION_TTL_DAYS ??= "30";

const config = loadConfig(process.env);

assertOutsideRepositoryData(config.databasePath);
assertOutsideRepositoryData(config.uploadDir);
assertOutsideRepositoryData(E2E_DIR);

// Always start from a fresh migrated and seeded database and upload root.
rmSync(E2E_DIR, { recursive: true, force: true });
mkdirSync(path.dirname(path.resolve(config.databasePath)), { recursive: true });
mkdirSync(path.dirname(path.resolve(config.uploadDir)), { recursive: true });

// The seeded admin's approved submission must have a readable document.
const adminDocumentFile = path.join(path.resolve(config.uploadDir), ADMIN_KYC_DOCUMENT_PATH);
mkdirSync(path.dirname(adminDocumentFile), { recursive: true });
copyFileSync(KYC_DOCUMENT_PATH, adminDocumentFile);
writeListingImageFixtures(config.uploadDir);

const client = openDatabase(config.databasePath);
migrateDatabase(client);
seedDatabase(client);
const adminId = seedAdmin(client);
seedDemoPanelAccount(client);
seedWalletUsers(client);
seedUx02Fixtures(client);
seedListingFixtures(client);
seedOfferFixtures(client);
seedOrderFixtures(client, adminId);
seedFullLoopFixtures(client);

const app = createApp({ config, client, rateLimiter: permissiveRateLimiter });
const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`Souk E2E listening on http://127.0.0.1:${info.port}`);
});

function shutdown(): void {
  server.close(() => {
    closeDatabase(client);
    process.exit(0);
  });
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
