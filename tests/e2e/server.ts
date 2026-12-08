import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { serve } from "@hono/node-server";
import { createApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { closeDatabase, openDatabase } from "../../src/db/client.js";
import { migrateDatabase } from "../../src/db/migrate.js";
import { categories, kycSubmissions, listingImages, users } from "../../src/db/schema.js";
import { seedDatabase } from "../../src/db/seed.js";
import { createCrypto } from "../../src/lib/crypto.js";
import type { RateLimiter } from "../../src/lib/rate-limit.js";
import { assertOutsideRepositoryData } from "../helpers/db.js";
import { createListing, createOffer } from "../helpers/factories.js";
import { postBuyAmSetup, postOfferHold, postWelcomeBonus } from "../helpers/wallet.js";
import {
  E2E_ADMIN_EMAIL,
  E2E_ADMIN_PASSWORD,
  E2E_DIR,
  E2E_LISTING_HOME_ID,
  E2E_LISTING_HOME_TITLE,
  E2E_LISTING_INSUFFICIENT_EMAIL,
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
  E2E_PUBLIC_BUYER_EMAIL,
  E2E_PUBLIC_SELLER_EMAIL,
  E2E_PUBLIC_SELLER_NAME,
  E2E_WALLET_EMPTY_EMAIL,
  E2E_WALLET_FLOW_CHROMIUM_EMAIL,
  E2E_WALLET_FLOW_MOBILE_EMAIL,
  E2E_WALLET_NON_KYC_EMAIL,
  E2E_WALLET_PASSWORD,
  type E2EOfferScenario,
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
    { email: E2E_WALLET_NON_KYC_EMAIL, name: "Portefeuille Sans KYC", kycStatus: "NOT_SUBMITTED" },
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

function seedAdmin(client: ReturnType<typeof openDatabase>): void {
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
}

function writeListingImageFixtures(uploadDir: string): void {
  const jpeg = readFileSync(KYC_DOCUMENT_PATH);
  const bytesByKey: Record<ListingImageKey, Buffer> = {
    jpegA: jpeg,
    jpegB: jpeg,
    jpegC: jpeg,
    png: PNG_FIXTURE,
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

    // Buyers used by happy-path and read-only auth flows.
    seedBuyer("happy", project);
    seedBuyer("validation", project);
    seedBuyer("buy-now", project);
    seedBuyer("no-js", project);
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
seedAdmin(client);
seedWalletUsers(client);
seedListingFixtures(client);
seedOfferFixtures(client);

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
