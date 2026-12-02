import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { LedgerRepo } from "../../src/db/repositories/ledger.repo.js";
import { addBusinessDays } from "../../src/domain/business-days.js";
import { am } from "../../src/domain/money.js";
import { createEmail } from "../../src/lib/email.js";
import { ClockService, ConfigService, DatabaseService } from "../../src/services/layers.js";
import { createLedgerService } from "../../src/services/ledger.service.js";
import {
  assertOutsideRepositoryData,
  countRows,
  createAdmin,
  createKycUser,
  createListing,
  createOffer,
  createOrder,
  createSession,
  createSuspendedUser,
  createTestApp,
  createTestConfig,
  createTestDb,
  createUnverifiedUser,
  createUser,
  getBalances,
  getOutbox,
  REPOSITORY_DATA_DIR,
  withTestDb,
} from "../helpers/index.js";

// M1-09 fixed contract (tester-owned):
// - createTestDb() migrates a real file-backed SQLite database in a unique temp dir and
//   cleanup() closes it and removes the dir plus -wal/-shm siblings.
// - withTestDb(fn) always cleans up, including when the callback throws.
// - createTestConfig() and createTestDb() never resolve inside the repository data/ dir.
// - createTestApp() wires the real Effect layer with a controllable real clock.
// - Factories insert rows that satisfy every schema check and foreign key.
//
// Tests only use temporary databases outside data/. No mocks of the domain, services, or DB.

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

const USER_MAD = {
  ownerType: "USER",
  ownerId: "placeholder",
  kind: "USER_MAD",
  currency: "MAD",
} as const;

const SYSTEM_MAD = {
  ownerType: "SYSTEM",
  ownerId: "SYSTEM",
  kind: "SYSTEM_MAD",
  currency: "MAD",
} as const;

const disposables: Array<{ cleanup(): void }> = [];

function track<T extends { cleanup(): void }>(value: T): T {
  disposables.push(value);
  return value;
}

function makeDb() {
  return track(createTestDb());
}

function makeApp(options: Parameters<typeof createTestApp>[0] = {}) {
  return track(createTestApp(options));
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function tableNames(client: ReturnType<typeof createTestDb>["client"]): string[] {
  const rows = client.sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

type DirEntrySnapshot = { name: string; size: number; mtimeMs: number };

function snapshotDirectory(dir: string): DirEntrySnapshot[] {
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir)
    .sort()
    .map((name) => {
      const stats = statSync(path.join(dir, name));
      return { name, size: stats.size, mtimeMs: stats.mtimeMs };
    });
}

afterEach(() => {
  while (disposables.length > 0) {
    disposables.pop()?.cleanup();
  }
});

describe("createTestDb", () => {
  it("creates a migrated temp database outside data/ and removes it on cleanup", () => {
    const db = makeDb();

    expect(isInside(tmpdir(), db.dir)).toBe(true);
    expect(isInside(REPOSITORY_DATA_DIR, db.dbPath)).toBe(false);
    expect(existsSync(db.dbPath)).toBe(true);
    expect(tableNames(db.client)).toContain("users");
    expect(tableNames(db.client)).toContain("ledger_entries");
    expect(tableNames(db.client)).toContain("__drizzle_migrations");
    expect(countRows(db.client, "categories")).toBe(0);

    db.cleanup();

    expect(db.client.sqlite.open).toBe(false);
    expect(existsSync(db.dir)).toBe(false);
    for (const suffix of ["", "-wal", "-shm"]) {
      expect(existsSync(`${db.dbPath}${suffix}`), `${suffix || "main"} file must be removed`).toBe(
        false,
      );
    }

    expect(() => db.cleanup()).not.toThrow();
  });

  it("cleans up through withTestDb even when the callback throws", async () => {
    let dir = "";

    await expect(
      withTestDb((context) => {
        dir = context.dir;
        throw new Error("callback boom");
      }),
    ).rejects.toThrow("callback boom");

    expect(dir).not.toBe("");
    expect(existsSync(dir)).toBe(false);
  });

  it("refuses repository data paths and builds a valid test config", () => {
    expect(() => assertOutsideRepositoryData(REPOSITORY_DATA_DIR)).toThrow(/repository data/i);
    expect(() => assertOutsideRepositoryData(path.join(REPOSITORY_DATA_DIR, "souk.db"))).toThrow(
      /repository data/i,
    );
    expect(() =>
      createTestConfig(
        path.join(REPOSITORY_DATA_DIR, "souk.db"),
        path.join(tmpdir(), "souk-unused-uploads"),
      ),
    ).toThrow(/repository data/i);

    const db = makeDb();
    const uploadDir = path.join(db.dir, "uploads");
    const config = createTestConfig(db.dbPath, uploadDir);

    expect(config.nodeEnv).toBe("test");
    expect(config.logLevel).toBe("error");
    expect(config.databasePath).toBe(db.dbPath);
    expect(config.uploadDir).toBe(uploadDir);
    expect(isInside(REPOSITORY_DATA_DIR, config.databasePath)).toBe(false);
  });

  it("does not touch the repository data directory", () => {
    const before = snapshotDirectory(REPOSITORY_DATA_DIR);
    const db = makeDb();
    const seller = createKycUser(db.client);
    createListing(db.client, { seller });
    createUser(db.client);
    const after = snapshotDirectory(REPOSITORY_DATA_DIR);

    expect(after).toEqual(before);
  });
});

describe("factories", () => {
  it("creates every user variant with unique defaults", () => {
    const db = makeDb();
    const first = createUser(db.client);
    const second = createUser(db.client);

    expect(first.id).not.toBe(second.id);
    expect(first.email).not.toBe(second.email);
    expect(first.email).toMatch(/@example\.com$/);
    expect(first.role).toBe("USER");
    expect(first.status).toBe("ACTIVE");
    expect(first.kycStatus).toBe("NOT_SUBMITTED");
    expect(first.emailVerifiedAt).toBeTypeOf("number");

    const unverified = createUnverifiedUser(db.client);
    expect(unverified.emailVerifiedAt).toBeNull();

    const suspended = createSuspendedUser(db.client);
    expect(suspended.status).toBe("SUSPENDED");

    const admin = createAdmin(db.client);
    expect(admin.role).toBe("ADMIN");

    const kycUser = createKycUser(db.client);
    expect(kycUser.kycStatus).toBe("APPROVED");
    const kycRow = db.client.sqlite
      .prepare("SELECT user_id, status, document_mime FROM kyc_submissions WHERE user_id = ?")
      .get(kycUser.id) as { user_id: string; status: string; document_mime: string } | undefined;
    expect(kycRow).toEqual({
      user_id: kycUser.id,
      status: "APPROVED",
      document_mime: "image/jpeg",
    });

    expect(countRows(db.client, "users")).toBe(6);
    expect(countRows(db.client, "kyc_submissions")).toBe(1);
  });

  it("creates a real opaque session with a hashed token", () => {
    const db = makeDb();
    const user = createKycUser(db.client);
    const before = Date.now();

    const session = createSession(db.client, user);

    expect(session.userId).toBe(user.id);
    expect(session.token).not.toBe(session.tokenHash);
    expect(session.tokenHash).toBe(createHash("sha256").update(session.token).digest("hex"));
    expect(session.csrfToken.length).toBeGreaterThan(0);
    expect(session.expiresAt).toBeGreaterThan(before);

    const stored = db.client.sqlite
      .prepare("SELECT user_id, token_hash, csrf_token, expires_at FROM sessions WHERE id = ?")
      .get(session.id) as
      | { user_id: string; token_hash: string; csrf_token: string; expires_at: number }
      | undefined;
    expect(stored).toEqual({
      user_id: user.id,
      token_hash: session.tokenHash,
      csrf_token: session.csrfToken,
      expires_at: session.expiresAt,
    });
  });

  it("creates a valid listing and its category", () => {
    const db = makeDb();
    const seller = createKycUser(db.client);
    const now = Date.UTC(2026, 4, 1, 10, 0, 0, 0);

    const listing = createListing(db.client, { seller, now });

    expect(listing.sellerId).toBe(seller.id);
    expect(listing.status).toBe("ACTIVE");
    expect(listing.condition).toBe("BON_ETAT");
    expect(listing.city).toBe("Casablanca");
    expect(listing.askAm).toBe(am(500));
    expect(listing.minOfferAm).toBe(am(250));
    expect(listing.minOfferAm).toBeLessThanOrEqual(listing.askAm);
    expect(listing.shippingAm).toBe(am(30));
    expect(listing.initialAskAm).toBe(listing.askAm);
    expect(listing.offerCount).toBe(0);
    expect(listing.expiresAt).toBe(now + 7 * DAY_MS);
    expect(listing.title.length).toBeGreaterThanOrEqual(5);
    expect(listing.title.length).toBeLessThanOrEqual(120);
    expect(listing.description.length).toBeGreaterThanOrEqual(20);

    const category = db.client.sqlite
      .prepare("SELECT id, slug, name_fr FROM categories WHERE id = ?")
      .get(listing.categoryId) as { id: string; slug: string; name_fr: string } | undefined;
    expect(category).toBeDefined();
    expect(category?.slug.length).toBeGreaterThan(0);

    const oddAsk = createListing(db.client, {
      seller,
      now,
      askAm: am(101),
      durationDays: 30,
      status: "PAUSED",
    });
    expect(oddAsk.minOfferAm).toBe(am(51));
    expect(oddAsk.expiresAt).toBe(now + 30 * DAY_MS);
    expect(countRows(db.client, "categories")).toBe(2);
  });

  it("creates a valid offer and a valid seller counter", () => {
    const db = makeDb();
    const seller = createKycUser(db.client);
    const buyer = createKycUser(db.client);
    const now = Date.UTC(2026, 4, 2, 10, 0, 0, 0);
    const listing = createListing(db.client, { seller, now });

    const offer = createOffer(db.client, { listing, buyer, now });

    expect(offer.kind).toBe("BUYER_OFFER");
    expect(offer.listingId).toBe(listing.id);
    expect(offer.buyerId).toBe(buyer.id);
    expect(offer.sellerId).toBe(seller.id);
    expect(offer.status).toBe("PENDING");
    expect(offer.feeAm).toBe(am(2));
    expect(offer.shippingAm).toBe(listing.shippingAm);
    expect(offer.amountAm).toBeGreaterThanOrEqual(listing.minOfferAm);
    expect(offer.amountAm).toBeLessThan(listing.askAm);
    expect(offer.expiresAt).toBe(now + 48 * HOUR_MS);
    expect(JSON.parse(offer.listingSnapshotJson)).toMatchObject({ listing_id: listing.id });

    const counterNow = now + HOUR_MS;
    const counter = createOffer(db.client, { listing, parentOffer: offer, now: counterNow });

    expect(counter.kind).toBe("SELLER_COUNTER");
    expect(counter.parentOfferId).toBe(offer.id);
    expect(counter.buyerId).toBe(buyer.id);
    expect(counter.sellerId).toBe(seller.id);
    expect(counter.status).toBe("PENDING");
    expect(counter.amountAm).toBeGreaterThan(offer.amountAm);
    expect(counter.amountAm).toBeLessThanOrEqual(listing.askAm);
    expect(counter.feeAm).toBe(offer.feeAm);
    expect(counter.expiresAt).toBe(counterNow + 24 * HOUR_MS);

    const parent = db.client.sqlite
      .prepare("SELECT status, responded_at FROM offers WHERE id = ?")
      .get(offer.id) as { status: string; responded_at: number | null } | undefined;
    expect(parent).toEqual({ status: "COUNTERED", responded_at: counterNow });
  });

  it("creates orders whose totals check and addresses parse", () => {
    const db = makeDb();
    const seller = createKycUser(db.client);
    const buyer = createKycUser(db.client);
    const now = Date.UTC(2026, 4, 3, 10, 0, 0, 0);
    const listing = createListing(db.client, { seller, now });
    const offer = createOffer(db.client, { listing, buyer, now });
    const counter = createOffer(db.client, { listing, parentOffer: offer, now: now + HOUR_MS });

    const orderNow = now + 2 * HOUR_MS;
    const order = createOrder(db.client, { listing, offer: counter, now: orderNow });

    expect(order.status).toBe("FUNDED");
    expect(order.offerId).toBe(counter.id);
    expect(order.buyerId).toBe(buyer.id);
    expect(order.sellerId).toBe(seller.id);
    expect(order.itemPriceAm).toBe(Math.min(counter.amountAm, listing.askAm));
    expect(order.shippingAm).toBe(counter.shippingAm);
    expect(order.totalAm).toBe(order.itemPriceAm + order.shippingAm);
    expect(order.feeAm).toBe(counter.feeAm);
    expect(order.shipByAt).toBe(addBusinessDays(orderNow, 3));
    expect(JSON.parse(order.shippingAddressJson)).toMatchObject({
      full_name: "Karim Haddad",
      city: "Casablanca",
      country: "MA",
    });

    const acceptedOffer = db.client.sqlite
      .prepare("SELECT status FROM offers WHERE id = ?")
      .get(counter.id) as { status: string } | undefined;
    expect(acceptedOffer?.status).toBe("ACCEPTED");
    const soldListing = db.client.sqlite
      .prepare("SELECT status, sold_at FROM listings WHERE id = ?")
      .get(listing.id) as { status: string; sold_at: number | null } | undefined;
    expect(soldListing).toEqual({ status: "SOLD", sold_at: orderNow });

    const buyNowListing = createListing(db.client, { seller, now });
    const buyNowOrder = createOrder(db.client, { listing: buyNowListing, now: orderNow });
    expect(buyNowOrder.offerId).toBeNull();
    expect(buyNowOrder.totalAm).toBe(buyNowListing.askAm + buyNowListing.shippingAm);
    expect(buyNowOrder.feeAm).toBe(am(1));
  });

  it("reads the outbox, balances through the real ledger, and row counts", () => {
    const db = makeDb();
    const user = createKycUser(db.client);
    const email = createEmail(db.client);

    const emailId = email.send({
      to: user.email,
      subject: "Bienvenue sur Souk",
      body: "Bienvenue sur Souk.",
    });
    const outbox = getOutbox(db.client);
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({
      id: emailId,
      toEmail: user.email,
      subject: "Bienvenue sur Souk",
      body: "Bienvenue sur Souk.",
      tokenLink: null,
    });

    const ledger = createLedgerService(db.client);
    ledger.post({
      type: "DEMO_TOPUP_MAD",
      referenceType: "harness",
      referenceId: "harness-topup-1",
      lines: [
        { account: { ...USER_MAD, ownerId: user.id }, amount: am(1_000) },
        { account: SYSTEM_MAD, amount: -am(1_000) },
      ],
    });

    expect(getBalances(db.client, user.id)).toEqual({ mad: am(1_000), amAvailable: 0, amHeld: 0 });
    expect(getBalances(db.client, "missing-user")).toEqual({ mad: 0, amAvailable: 0, amHeld: 0 });
    expect(countRows(db.client, "users")).toBe(1);
    expect(countRows(db.client, "email_outbox")).toBe(1);
    expect(countRows(db.client, "ledger_transactions")).toBe(1);
  });
});

describe("database isolation", () => {
  it("creates two databases concurrently with the same logical identity", async () => {
    const results = await Promise.all([
      withTestDb(async ({ client, dbPath }) => {
        const user = createUser(client, {
          id: "parallel-file-user",
          email: "parallel-file@example.com",
        });
        createListing(client, { seller: user });
        return { dbPath, userId: user.id, users: countRows(client, "users") };
      }),
      withTestDb(async ({ client, dbPath }) => {
        const user = createUser(client, {
          id: "parallel-file-user",
          email: "parallel-file@example.com",
        });
        createListing(client, { seller: user });
        return { dbPath, userId: user.id, users: countRows(client, "users") };
      }),
    ]);

    expect(results[0]?.dbPath).not.toBe(results[1]?.dbPath);
    expect(results[0]?.userId).toBe("parallel-file-user");
    expect(results[1]?.userId).toBe("parallel-file-user");
    expect(results[0]?.users).toBe(1);
    expect(results[1]?.users).toBe(1);
  });

  it("keeps two live databases fully separate", () => {
    const first = makeDb();
    const second = makeDb();

    expect(path.resolve(first.dbPath)).not.toBe(path.resolve(second.dbPath));

    const firstUser = createUser(first.client, {
      id: "parallel-file-user",
      email: "parallel-file@example.com",
    });
    const secondUser = createUser(second.client, {
      id: "parallel-file-user",
      email: "parallel-file@example.com",
    });
    expect(firstUser.id).toBe(secondUser.id);
    expect(firstUser.email).toBe(secondUser.email);

    first.client.sqlite
      .prepare("INSERT INTO app_settings (key, value_json) VALUES (?, ?)")
      .run("marker", '"first"');
    second.client.sqlite
      .prepare("INSERT INTO app_settings (key, value_json) VALUES (?, ?)")
      .run("marker", '"second"');

    const firstMarker = first.client.sqlite
      .prepare("SELECT value_json FROM app_settings WHERE key = ?")
      .get("marker") as { value_json: string } | undefined;
    const secondMarker = second.client.sqlite
      .prepare("SELECT value_json FROM app_settings WHERE key = ?")
      .get("marker") as { value_json: string } | undefined;

    expect(firstMarker?.value_json).toBe('"first"');
    expect(secondMarker?.value_json).toBe('"second"');
    expect(countRows(first.client, "users")).toBe(1);
    expect(countRows(second.client, "users")).toBe(1);
  });
});

describe("createTestApp", () => {
  it("resolves Config, Database, Clock, and LedgerRepo with a controllable clock", async () => {
    const realNow = Date.UTC(2026, 2, 3, 9, 30, 0, 0);
    const app = makeApp({ realNow });
    const user = createKycUser(app.client);

    const observed = await app.run(
      Effect.gen(function* () {
        const config = yield* ConfigService;
        const database = yield* DatabaseService;
        const clock = yield* ClockService;
        const ledger = yield* LedgerRepo;
        const clockNow = clock.now();

        ledger.post({
          type: "DEMO_TOPUP_MAD",
          referenceType: "harness",
          referenceId: "harness-app-topup-1",
          lines: [
            { account: { ...USER_MAD, ownerId: user.id }, amount: am(500) },
            { account: SYSTEM_MAD, amount: -am(500) },
          ],
        });

        return {
          config,
          database,
          clockNow,
          balances: ledger.getBalancesForUser(user.id),
        };
      }),
    );

    expect(observed.config).toBe(app.config);
    expect(observed.config.databasePath).toBe(app.dbPath);
    expect(observed.config.uploadDir).toBe(app.uploadDir);
    expect(observed.database).toBe(app.client);
    expect(observed.clockNow).toBe(realNow);
    expect(observed.balances).toEqual({ mad: am(500), amAvailable: 0, amHeld: 0 });
    expect(app.clock.now()).toBe(realNow);

    app.setRealNow(realNow + 1_000);
    expect(app.clock.now()).toBe(realNow + 1_000);
    expect(
      await app.run(
        Effect.gen(function* () {
          return (yield* ClockService).now();
        }),
      ),
    ).toBe(realNow + 1_000);

    app.advanceClockMs(5_000);
    expect(app.clock.now()).toBe(realNow + 6_000);
    expect(
      await app.run(
        Effect.gen(function* () {
          return (yield* ClockService).now();
        }),
      ),
    ).toBe(realNow + 6_000);
  });

  it("cleans up the app database and upload directory", () => {
    const app = makeApp();
    expect(existsSync(app.uploadDir)).toBe(true);
    expect(existsSync(app.dbPath)).toBe(true);

    app.cleanup();

    expect(app.client.sqlite.open).toBe(false);
    expect(existsSync(app.dir)).toBe(false);
    expect(() => app.cleanup()).not.toThrow();
  });
});
