import { createHash, randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { type DbClient, withTransaction } from "../../src/db/client.js";
import * as schema from "../../src/db/schema.js";
import { addBusinessDays } from "../../src/domain/business-days.js";
import { am, MINOR_PER_AM } from "../../src/domain/money.js";
import { createLedgerService, type UserBalances } from "../../src/services/ledger.service.js";

export type UserRow = typeof schema.users.$inferSelect;
export type NewUser = typeof schema.users.$inferInsert;
export type SessionRow = typeof schema.sessions.$inferSelect;
export type CategoryRow = typeof schema.categories.$inferSelect;
export type NewCategory = typeof schema.categories.$inferInsert;
export type ListingRow = typeof schema.listings.$inferSelect;
export type NewListing = typeof schema.listings.$inferInsert;
export type ListingImageRow = typeof schema.listingImages.$inferSelect;
export type OfferRow = typeof schema.offers.$inferSelect;
export type OfferStatus = OfferRow["status"];
export type OrderRow = typeof schema.orders.$inferSelect;
export type OrderStatus = OrderRow["status"];
export type DisputeRow = typeof schema.disputes.$inferSelect;
export type DisputeStatus = DisputeRow["status"];
export type EmailOutboxRow = typeof schema.emailOutbox.$inferSelect;

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SESSION_TTL_MS = 7 * DAY_MS;
const OFFER_TTL_MS = 48 * 60 * 60 * 1000;
const COUNTER_TTL_MS = 24 * 60 * 60 * 1000;
const TEST_PASSWORD_HASH = "test-password-hash";

type Ref<Row extends { id: string }> = Row | string;

let sequence = 0;

function nextSequence(): number {
  sequence += 1;
  return sequence;
}

function nextId(prefix: string, value = nextSequence()): string {
  return `${prefix}_${String(value).padStart(4, "0")}`;
}

function refId<Row extends { id: string }>(ref: Ref<Row>): string {
  return typeof ref === "string" ? ref : ref.id;
}

function requireRow<T>(row: T | undefined, label: string): T {
  if (row === undefined) {
    throw new Error(`Factory could not insert or find ${label}`);
  }
  return row;
}

function assertSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${label} must be a safe integer`);
  }
}

// ---------------------------------------------------------------------------
// Users and sessions
// ---------------------------------------------------------------------------

export function createUser(client: DbClient, overrides: Partial<NewUser> = {}): UserRow {
  const id = overrides.id ?? nextId("user");
  const now = Date.now();

  return requireRow(
    client.db
      .insert(schema.users)
      .values({
        id,
        email: `${id}@example.com`,
        name: `Utilisateur ${id}`,
        passwordHash: TEST_PASSWORD_HASH,
        role: "USER",
        status: "ACTIVE",
        emailVerifiedAt: now,
        kycStatus: "NOT_SUBMITTED",
        ...overrides,
      })
      .returning()
      .get(),
    "user",
  );
}

export function createUnverifiedUser(client: DbClient, overrides: Partial<NewUser> = {}): UserRow {
  return createUser(client, { ...overrides, emailVerifiedAt: null });
}

export function createSuspendedUser(client: DbClient, overrides: Partial<NewUser> = {}): UserRow {
  return createUser(client, { ...overrides, status: "SUSPENDED" });
}

export function createAdmin(client: DbClient, overrides: Partial<NewUser> = {}): UserRow {
  return createUser(client, { ...overrides, role: "ADMIN" });
}

export function createKycUser(client: DbClient, overrides: Partial<NewUser> = {}): UserRow {
  const user = createUser(client, { ...overrides, kycStatus: "APPROVED" });
  const now = Date.now();

  client.db
    .insert(schema.kycSubmissions)
    .values({
      id: nextId("kyc"),
      userId: user.id,
      fullName: user.name,
      idType: "CIN",
      idNumber: `CIN-${user.id}`,
      documentPath: `kyc/${user.id}/document.jpg`,
      documentMime: "image/jpeg",
      status: "APPROVED",
      reviewedAt: now,
    })
    .run();

  return user;
}

export type KycSubmissionRow = typeof schema.kycSubmissions.$inferSelect;
export type KycSubmissionStatus = KycSubmissionRow["status"];

export type CreateKycSubmissionOptions = {
  user: Ref<UserRow>;
  fullName?: string;
  idType?: "CIN" | "PASSPORT";
  idNumber?: string;
  documentPath?: string;
  documentMime?: string;
  status?: KycSubmissionStatus;
  rejectionReason?: string | null;
  reviewedBy?: string | null;
  reviewedAt?: number | null;
  createdAt?: number;
};

/**
 * Insert a KYC submission precondition directly. Used for admin list/detail tests where
 * the submission flow itself is not the subject. File bytes, when needed, are submitted
 * through the real service or HTTP route.
 */
export function createKycSubmission(
  client: DbClient,
  options: CreateKycSubmissionOptions,
): KycSubmissionRow {
  const value = nextSequence();
  const user = typeof options.user === "string" ? options.user : options.user.id;
  const createdAt = options.createdAt ?? Date.now();

  return requireRow(
    client.db
      .insert(schema.kycSubmissions)
      .values({
        id: nextId("kyc", value),
        userId: user,
        fullName: options.fullName ?? `Titulaire ${value}`,
        idType: options.idType ?? "CIN",
        idNumber: options.idNumber ?? `CIN-${String(value).padStart(6, "0")}`,
        documentPath: options.documentPath ?? `kyc/precondition-${value}.jpg`,
        documentMime: options.documentMime ?? "image/jpeg",
        status: options.status ?? "PENDING",
        rejectionReason: options.rejectionReason ?? null,
        reviewedBy: options.reviewedBy ?? null,
        reviewedAt: options.reviewedAt ?? null,
        createdAt,
      })
      .returning()
      .get(),
    "kyc submission",
  );
}

export type CreatedSession = SessionRow & { token: string };

export type CreateSessionOptions = {
  id?: string;
  token?: string;
  csrfToken?: string;
  expiresAt?: number;
  now?: number;
  ip?: string | null;
  userAgent?: string | null;
};

export function createSession(
  client: DbClient,
  user: Ref<UserRow>,
  options: CreateSessionOptions = {},
): CreatedSession {
  const token = options.token ?? randomBytes(32).toString("base64url");
  const now = options.now ?? Date.now();

  const row = requireRow(
    client.db
      .insert(schema.sessions)
      .values({
        id: options.id ?? nextId("session"),
        userId: refId(user),
        tokenHash: createHash("sha256").update(token).digest("hex"),
        csrfToken: options.csrfToken ?? randomBytes(32).toString("base64url"),
        expiresAt: options.expiresAt ?? now + DEFAULT_SESSION_TTL_MS,
        ip: options.ip ?? null,
        userAgent: options.userAgent ?? null,
      })
      .returning()
      .get(),
    "session",
  );

  return { ...row, token };
}

// ---------------------------------------------------------------------------
// Categories and listings
// ---------------------------------------------------------------------------

export function createCategory(
  client: DbClient,
  overrides: Partial<NewCategory> = {},
): CategoryRow {
  const value = nextSequence();
  const id = overrides.id ?? nextId("category", value);

  return requireRow(
    client.db
      .insert(schema.categories)
      .values({
        id,
        slug: `categorie-${value}`,
        nameFr: `Catégorie ${value}`,
        sortOrder: value,
        ...overrides,
      })
      .returning()
      .get(),
    "category",
  );
}

function requireCategory(client: DbClient, ref: Ref<CategoryRow>): CategoryRow {
  if (typeof ref !== "string") {
    return ref;
  }
  const row = client.db.select().from(schema.categories).where(eq(schema.categories.id, ref)).get();
  return requireRow(row, `category ${ref}`);
}

function requireListing(client: DbClient, ref: Ref<ListingRow>): ListingRow {
  if (typeof ref !== "string") {
    return ref;
  }
  const row = client.db.select().from(schema.listings).where(eq(schema.listings.id, ref)).get();
  return requireRow(row, `listing ${ref}`);
}

function requireOffer(client: DbClient, ref: Ref<OfferRow>): OfferRow {
  if (typeof ref !== "string") {
    return ref;
  }
  const row = client.db.select().from(schema.offers).where(eq(schema.offers.id, ref)).get();
  return requireRow(row, `offer ${ref}`);
}

function requireOrder(client: DbClient, ref: Ref<OrderRow>): OrderRow {
  if (typeof ref !== "string") {
    return ref;
  }
  const row = client.db.select().from(schema.orders).where(eq(schema.orders.id, ref)).get();
  return requireRow(row, `order ${ref}`);
}

export type CreateListingOptions = Partial<Omit<NewListing, "sellerId" | "categoryId">> & {
  seller: Ref<UserRow>;
  category?: Ref<CategoryRow>;
  durationDays?: 7 | 14 | 30;
  now?: number;
};

export function createListing(client: DbClient, options: CreateListingOptions): ListingRow {
  const { seller, category, durationDays = 7, now = Date.now(), ...overrides } = options;
  if (durationDays !== 7 && durationDays !== 14 && durationDays !== 30) {
    throw new RangeError("durationDays must be 7, 14, or 30");
  }

  const value = nextSequence();
  const askAm = overrides.askAm ?? am(500);
  const categoryRow =
    category === undefined ? createCategory(client) : requireCategory(client, category);

  return requireRow(
    client.db
      .insert(schema.listings)
      .values({
        id: nextId("listing", value),
        sellerId: refId(seller),
        categoryId: categoryRow.id,
        title: `Article ${value}`,
        description: `Description de test pour l'article ${value}, en bon état.`,
        condition: "BON_ETAT",
        city: "Casablanca",
        askAm,
        minOfferAm: Math.ceil(askAm / (2 * MINOR_PER_AM)) * MINOR_PER_AM,
        shippingAm: am(30),
        initialAskAm: askAm,
        offerCount: 0,
        priceDropEnabled: 0,
        status: "ACTIVE",
        expiresAt: now + durationDays * DAY_MS,
        ...overrides,
      })
      .returning()
      .get(),
    "listing",
  );
}

// ---------------------------------------------------------------------------
// Offers and counters
// ---------------------------------------------------------------------------

export type CreateListingImageOptions = {
  id?: string;
  listing: Ref<ListingRow>;
  path?: string;
  mime?: string;
  sizeBytes?: number;
  sortOrder?: number;
};

export function createListingImage(
  client: DbClient,
  options: CreateListingImageOptions,
): ListingImageRow {
  const value = nextSequence();
  const listing = requireListing(client, options.listing);

  return requireRow(
    client.db
      .insert(schema.listingImages)
      .values({
        id: options.id ?? nextId("image", value),
        listingId: listing.id,
        path: options.path ?? `listings/test-${value}.webp`,
        mime: options.mime ?? "image/webp",
        sizeBytes: options.sizeBytes ?? 1024,
        sortOrder: options.sortOrder ?? 0,
      })
      .returning()
      .get(),
    "listing image",
  );
}

function listingSnapshot(listing: ListingRow): string {
  return JSON.stringify({
    listing_id: listing.id,
    seller_id: listing.sellerId,
    category_id: listing.categoryId,
    title: listing.title,
    description: listing.description,
    condition: listing.condition,
    city: listing.city,
    ask_am: listing.askAm,
    min_offer_am: listing.minOfferAm,
    shipping_am: listing.shippingAm,
    initial_ask_am: listing.initialAskAm,
    status: listing.status,
    expires_at: listing.expiresAt,
  });
}

function defaultBuyerOfferAmount(listing: ListingRow): number {
  if (listing.minOfferAm >= listing.askAm) {
    throw new Error(`Listing ${listing.id} does not accept offers: minimum equals ask`);
  }
  const midpoint = Math.floor((listing.minOfferAm + listing.askAm) / 2);
  return Math.max(listing.minOfferAm, Math.min(listing.askAm - 1, midpoint));
}

function defaultCounterAmount(parent: OfferRow, listing: ListingRow): number {
  const amount = Math.min(listing.askAm, parent.amountAm + am(1));
  if (amount <= parent.amountAm) {
    throw new Error(`Cannot counter offer ${parent.id}: current ask is not above the offer`);
  }
  return amount;
}

export type CreateOfferOptions = {
  /** Explicit id for deterministic E2E fixtures. */
  id?: string;
  listing: Ref<ListingRow>;
  buyer?: Ref<UserRow>;
  kind?: OfferRow["kind"];
  parentOffer?: Ref<OfferRow>;
  /** Minor units. Defaults to a valid amount computed from the listing. */
  amount?: number;
  status?: OfferStatus;
  feeAm?: number;
  expiresAt?: number;
  createdAt?: number;
  now?: number;
};

export function createOffer(client: DbClient, options: CreateOfferOptions): OfferRow {
  const listing = requireListing(client, options.listing);
  const kind =
    options.kind ?? (options.parentOffer === undefined ? "BUYER_OFFER" : "SELLER_COUNTER");
  const now = options.now ?? Date.now();
  const status = options.status ?? "PENDING";

  if (kind === "SELLER_COUNTER") {
    if (options.parentOffer === undefined) {
      throw new Error("A seller counter requires a parent offer");
    }
    const parent = requireOffer(client, options.parentOffer);
    if (parent.listingId !== listing.id) {
      throw new Error("Counter parent must belong to the same listing");
    }
    if (parent.kind !== "BUYER_OFFER") {
      throw new Error("Counter parent must be a buyer offer");
    }
    if (parent.status !== "PENDING") {
      throw new Error("Counter parent must be pending");
    }

    const amount = options.amount ?? defaultCounterAmount(parent, listing);
    assertSafeInteger(amount, "amount");
    if (amount <= parent.amountAm) {
      throw new RangeError("Counter amount must be greater than the original offer");
    }

    const counterId = options.id ?? nextId("offer");
    return withTransaction(client, (db) => {
      db.update(schema.offers)
        .set({ status: "COUNTERED", respondedAt: now, updatedAt: now })
        .where(eq(schema.offers.id, parent.id))
        .run();

      return requireRow(
        db
          .insert(schema.offers)
          .values({
            id: counterId,
            listingId: listing.id,
            buyerId: parent.buyerId,
            sellerId: listing.sellerId,
            amountAm: amount,
            shippingAm: parent.shippingAm,
            feeAm: options.feeAm ?? parent.feeAm,
            kind: "SELLER_COUNTER",
            parentOfferId: parent.id,
            status,
            expiresAt: options.expiresAt ?? now + COUNTER_TTL_MS,
            listingSnapshotJson: listingSnapshot(listing),
            ...(options.createdAt === undefined ? {} : { createdAt: options.createdAt }),
          })
          .returning()
          .get(),
        "seller counter",
      );
    });
  }

  if (options.parentOffer !== undefined) {
    throw new Error("A buyer offer cannot have a parent offer");
  }

  const buyer = options.buyer === undefined ? createKycUser(client) : options.buyer;
  const amount = options.amount ?? defaultBuyerOfferAmount(listing);
  assertSafeInteger(amount, "amount");

  return requireRow(
    client.db
      .insert(schema.offers)
      .values({
        id: options.id ?? nextId("offer"),
        listingId: listing.id,
        buyerId: refId(buyer),
        sellerId: listing.sellerId,
        amountAm: amount,
        shippingAm: listing.shippingAm,
        feeAm: options.feeAm ?? am(2),
        kind: "BUYER_OFFER",
        parentOfferId: null,
        status,
        expiresAt: options.expiresAt ?? now + OFFER_TTL_MS,
        listingSnapshotJson: listingSnapshot(listing),
        ...(options.createdAt === undefined ? {} : { createdAt: options.createdAt }),
      })
      .returning()
      .get(),
    "offer",
  );
}

// ---------------------------------------------------------------------------
// Orders and read helpers
// ---------------------------------------------------------------------------

export type CreateOrderOptions = {
  id?: string;
  listing: Ref<ListingRow>;
  offer?: Ref<OfferRow>;
  buyer?: Ref<UserRow>;
  status?: OrderStatus;
  now?: number;
  createdAt?: number;
  shipByAt?: number;
  carrier?: string | null;
  trackingNumber?: string | null;
  shippedAt?: number | null;
  deliveredAt?: number | null;
  autoConfirmAt?: number | null;
  disputeWindowEndsAt?: number | null;
  completedAt?: number | null;
  cancelledAt?: number | null;
  cancelReason?: string | null;
};

export function createOrder(client: DbClient, options: CreateOrderOptions): OrderRow {
  const listing = requireListing(client, options.listing);
  const offer = options.offer === undefined ? undefined : requireOffer(client, options.offer);
  const now = options.now ?? Date.now();
  const createdAt = options.createdAt;

  const buyerId =
    options.buyer !== undefined
      ? refId(options.buyer)
      : (offer?.buyerId ?? createKycUser(client).id);
  const itemPriceAm = offer === undefined ? listing.askAm : Math.min(offer.amountAm, listing.askAm);
  const shippingAm = offer?.shippingAm ?? listing.shippingAm;

  return withTransaction(client, (db) => {
    if (offer !== undefined) {
      db.update(schema.offers)
        .set({ status: "ACCEPTED", respondedAt: now, updatedAt: now })
        .where(eq(schema.offers.id, offer.id))
        .run();
    }

    db.update(schema.listings)
      .set({ status: "SOLD", soldAt: now, updatedAt: now })
      .where(eq(schema.listings.id, listing.id))
      .run();

    return requireRow(
      db
        .insert(schema.orders)
        .values({
          id: options.id ?? nextId("order"),
          listingId: listing.id,
          offerId: offer?.id ?? null,
          buyerId,
          sellerId: listing.sellerId,
          itemPriceAm,
          shippingAm,
          totalAm: itemPriceAm + shippingAm,
          feeAm: offer?.feeAm ?? am(1),
          status: options.status ?? "FUNDED",
          shipByAt: options.shipByAt ?? addBusinessDays(now, 3),
          carrier: options.carrier ?? null,
          trackingNumber: options.trackingNumber ?? null,
          shippedAt: options.shippedAt ?? null,
          deliveredAt: options.deliveredAt ?? null,
          autoConfirmAt: options.autoConfirmAt ?? null,
          disputeWindowEndsAt: options.disputeWindowEndsAt ?? null,
          completedAt: options.completedAt ?? null,
          cancelledAt: options.cancelledAt ?? null,
          cancelReason: options.cancelReason ?? null,
          ...(createdAt === undefined ? {} : { createdAt, updatedAt: createdAt }),
        })
        .returning()
        .get(),
      "order",
    );
  });
}

export type CreateDisputeOptions = {
  id?: string;
  order: Ref<OrderRow>;
  openedBy: Ref<UserRow>;
  reason?: DisputeRow["reason"];
  description?: string;
  status?: DisputeStatus;
  resolution?: DisputeRow["resolution"];
  resolutionNote?: string | null;
  resolvedBy?: Ref<UserRow> | null;
  resolvedAt?: number | null;
  createdAt?: number;
};

/**
 * Insert a dispute precondition directly. The dispute flow (M6-05) is not part of the
 * behavior under test here; the release sweep only needs to observe the row.
 */
export function createDispute(client: DbClient, options: CreateDisputeOptions): DisputeRow {
  const order = requireOrder(client, options.order);
  const value = nextSequence();

  return requireRow(
    client.db
      .insert(schema.disputes)
      .values({
        id: options.id ?? nextId("dispute", value),
        orderId: order.id,
        openedBy: refId(options.openedBy),
        reason: options.reason ?? "NOT_AS_DESCRIBED",
        description: options.description ?? `Litige de test ${value}`,
        status: options.status ?? "OPEN",
        resolution: options.resolution ?? null,
        resolutionNote: options.resolutionNote ?? null,
        resolvedBy:
          options.resolvedBy === undefined || options.resolvedBy === null
            ? null
            : refId(options.resolvedBy),
        resolvedAt: options.resolvedAt ?? null,
        ...(options.createdAt === undefined ? {} : { createdAt: options.createdAt }),
      })
      .returning()
      .get(),
    "dispute",
  );
}

export type CreateReviewOptions = {
  id?: string;
  order: Ref<OrderRow>;
  rating: number;
  comment?: string | null;
  createdAt?: number;
};

/**
 * Insert a review precondition directly. The review flow (M6-06) is not part of
 * the behavior under test when a page only needs the seller's current rating.
 */
export function createReview(
  client: DbClient,
  options: CreateReviewOptions,
): typeof schema.reviews.$inferSelect {
  const order = requireOrder(client, options.order);
  assertSafeInteger(options.rating, "rating");
  if (options.rating < 1 || options.rating > 5) {
    throw new RangeError("rating must be between 1 and 5");
  }
  const value = nextSequence();

  return requireRow(
    client.db
      .insert(schema.reviews)
      .values({
        id: options.id ?? nextId("review", value),
        orderId: order.id,
        buyerId: order.buyerId,
        sellerId: order.sellerId,
        rating: options.rating,
        comment: options.comment ?? null,
        ...(options.createdAt === undefined ? {} : { createdAt: options.createdAt }),
      })
      .returning()
      .get(),
    "review",
  );
}

export function getOutbox(client: DbClient): EmailOutboxRow[] {
  return client.db.select().from(schema.emailOutbox).orderBy(sql`rowid asc`).all();
}

export function getBalances(client: DbClient, userId: string): UserBalances {
  return createLedgerService(client).getBalancesForUser(userId);
}

export function countRows(client: DbClient, table: string): number {
  if (!/^[a-z_]+$/.test(table)) {
    throw new Error(`Invalid table name: ${table}`);
  }
  const row = client.sqlite.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get() as {
    count: number;
  };
  return row.count;
}
