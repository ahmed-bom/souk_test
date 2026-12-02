import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  check,
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

const nowMs = sql`(cast((julianday('now') - 2440587.5) * 86400000 as integer))`;

function createdAt() {
  return integer("created_at").notNull().default(nowMs);
}

function updatedAt() {
  return integer("updated_at").notNull().default(nowMs);
}

export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey().notNull(),
    email: text("email").notNull(),
    passwordHash: text("password_hash").notNull(),
    name: text("name").notNull(),
    role: text("role").notNull().default("USER"),
    status: text("status").notNull().default("ACTIVE"),
    emailVerifiedAt: integer("email_verified_at"),
    kycStatus: text("kyc_status").notNull().default("NOT_SUBMITTED"),
    defaultAddressJson: text("default_address_json"),
    welcomeBonusGrantedAt: integer("welcome_bonus_granted_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("users_email_unique").on(t.email),
    check("users_role_check", sql`${t.role} in ('USER', 'ADMIN')`),
    check("users_status_check", sql`${t.status} in ('ACTIVE', 'SUSPENDED')`),
    check(
      "users_kyc_status_check",
      sql`${t.kycStatus} in ('NOT_SUBMITTED', 'PENDING', 'APPROVED', 'REJECTED')`,
    ),
  ],
);

export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey().notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    tokenHash: text("token_hash").notNull(),
    csrfToken: text("csrf_token").notNull(),
    expiresAt: integer("expires_at").notNull(),
    ip: text("ip"),
    userAgent: text("user_agent"),
  },
  (t) => [
    uniqueIndex("sessions_token_hash_unique").on(t.tokenHash),
    index("sessions_user_id_idx").on(t.userId),
  ],
);

export const emailTokens = sqliteTable(
  "email_tokens",
  {
    id: text("id").primaryKey().notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    type: text("type").notNull(),
    tokenHash: text("token_hash").notNull(),
    expiresAt: integer("expires_at").notNull(),
    usedAt: integer("used_at"),
  },
  (t) => [
    uniqueIndex("email_tokens_token_hash_unique").on(t.tokenHash),
    check("email_tokens_type_check", sql`${t.type} in ('EMAIL_VERIFICATION', 'PASSWORD_RESET')`),
  ],
);

export const kycSubmissions = sqliteTable(
  "kyc_submissions",
  {
    id: text("id").primaryKey().notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    fullName: text("full_name").notNull(),
    idType: text("id_type").notNull(),
    idNumber: text("id_number").notNull(),
    documentPath: text("document_path").notNull(),
    documentMime: text("document_mime").notNull(),
    status: text("status").notNull().default("PENDING"),
    rejectionReason: text("rejection_reason"),
    reviewedBy: text("reviewed_by").references(() => users.id),
    reviewedAt: integer("reviewed_at"),
    createdAt: createdAt(),
  },
  (t) => [
    check("kyc_submissions_id_type_check", sql`${t.idType} in ('CIN', 'PASSPORT')`),
    check("kyc_submissions_status_check", sql`${t.status} in ('PENDING', 'APPROVED', 'REJECTED')`),
  ],
);

export const categories = sqliteTable(
  "categories",
  {
    id: text("id").primaryKey().notNull(),
    slug: text("slug").notNull(),
    nameFr: text("name_fr").notNull(),
    sortOrder: integer("sort_order").notNull().default(0),
  },
  (t) => [uniqueIndex("categories_slug_unique").on(t.slug)],
);

export const listings = sqliteTable(
  "listings",
  {
    id: text("id").primaryKey().notNull(),
    sellerId: text("seller_id")
      .notNull()
      .references(() => users.id),
    categoryId: text("category_id")
      .notNull()
      .references(() => categories.id),
    title: text("title").notNull(),
    description: text("description").notNull(),
    condition: text("condition").notNull(),
    city: text("city").notNull(),
    askAm: integer("ask_am").notNull(),
    minOfferAm: integer("min_offer_am").notNull(),
    shippingAm: integer("shipping_am").notNull(),
    initialAskAm: integer("initial_ask_am").notNull(),
    offerCount: integer("offer_count").notNull().default(0),
    priceDropEnabled: integer("price_drop_enabled").notNull().default(0),
    status: text("status").notNull().default("ACTIVE"),
    expiresAt: integer("expires_at").notNull(),
    soldAt: integer("sold_at"),
    removedAt: integer("removed_at"),
    removalReason: text("removal_reason"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("listings_status_expires_at_idx").on(t.status, t.expiresAt),
    index("listings_category_id_status_idx").on(t.categoryId, t.status),
    index("listings_seller_id_idx").on(t.sellerId),
    check(
      "listings_condition_check",
      sql`${t.condition} in ('NEUF', 'COMME_NEUF', 'BON_ETAT', 'USAGE')`,
    ),
    check(
      "listings_status_check",
      sql`${t.status} in ('ACTIVE', 'PAUSED', 'SOLD', 'EXPIRED', 'REMOVED')`,
    ),
    check("listings_ask_am_check", sql`${t.askAm} > 0`),
    check("listings_min_offer_am_check", sql`${t.minOfferAm} > 0`),
    check("listings_shipping_am_check", sql`${t.shippingAm} >= 0`),
    check("listings_initial_ask_am_check", sql`${t.initialAskAm} > 0`),
    check("listings_min_offer_lte_ask_check", sql`${t.minOfferAm} <= ${t.askAm}`),
    check("listings_offer_count_check", sql`${t.offerCount} >= 0`),
    check("listings_price_drop_enabled_check", sql`${t.priceDropEnabled} in (0, 1)`),
  ],
);

export const listingImages = sqliteTable("listing_images", {
  id: text("id").primaryKey().notNull(),
  listingId: text("listing_id")
    .notNull()
    .references(() => listings.id),
  path: text("path").notNull(),
  mime: text("mime").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  sortOrder: integer("sort_order").notNull().default(0),
});

export const offers = sqliteTable(
  "offers",
  {
    id: text("id").primaryKey().notNull(),
    listingId: text("listing_id")
      .notNull()
      .references(() => listings.id),
    buyerId: text("buyer_id")
      .notNull()
      .references(() => users.id),
    sellerId: text("seller_id")
      .notNull()
      .references(() => users.id),
    amountAm: integer("amount_am").notNull(),
    shippingAm: integer("shipping_am").notNull(),
    feeAm: integer("fee_am").notNull(),
    kind: text("kind").notNull().default("BUYER_OFFER"),
    parentOfferId: text("parent_offer_id").references((): AnySQLiteColumn => offers.id),
    status: text("status").notNull().default("PENDING"),
    expiresAt: integer("expires_at").notNull(),
    respondedAt: integer("responded_at"),
    listingSnapshotJson: text("listing_snapshot_json").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("offers_listing_id_status_idx").on(t.listingId, t.status),
    index("offers_buyer_id_status_idx").on(t.buyerId, t.status),
    index("offers_seller_id_status_idx").on(t.sellerId, t.status),
    index("offers_expires_at_idx").on(t.expiresAt),
    check("offers_amount_am_check", sql`${t.amountAm} > 0`),
    check("offers_shipping_am_check", sql`${t.shippingAm} >= 0`),
    check("offers_fee_am_check", sql`${t.feeAm} >= 0`),
    check("offers_kind_check", sql`${t.kind} in ('BUYER_OFFER', 'SELLER_COUNTER')`),
    check(
      "offers_status_check",
      sql`${t.status} in ('PENDING', 'WITHDRAWN', 'REJECTED', 'COUNTERED', 'ACCEPTED', 'EXPIRED', 'CANCELLED')`,
    ),
    check(
      "offers_parent_check",
      sql`((${t.kind} = 'BUYER_OFFER' and ${t.parentOfferId} is null) or (${t.kind} = 'SELLER_COUNTER' and ${t.parentOfferId} is not null and ${t.parentOfferId} <> ${t.id}))`,
    ),
  ],
);

export const orders = sqliteTable(
  "orders",
  {
    id: text("id").primaryKey().notNull(),
    listingId: text("listing_id")
      .notNull()
      .references(() => listings.id),
    offerId: text("offer_id").references(() => offers.id),
    buyerId: text("buyer_id")
      .notNull()
      .references(() => users.id),
    sellerId: text("seller_id")
      .notNull()
      .references(() => users.id),
    itemPriceAm: integer("item_price_am").notNull(),
    shippingAm: integer("shipping_am").notNull(),
    totalAm: integer("total_am").notNull(),
    feeAm: integer("fee_am").notNull(),
    status: text("status").notNull().default("FUNDED"),
    shippingAddressJson: text("shipping_address_json").notNull(),
    carrier: text("carrier"),
    trackingNumber: text("tracking_number"),
    shipByAt: integer("ship_by_at").notNull(),
    shippedAt: integer("shipped_at"),
    deliveredAt: integer("delivered_at"),
    autoConfirmAt: integer("auto_confirm_at"),
    disputeWindowEndsAt: integer("dispute_window_ends_at"),
    completedAt: integer("completed_at"),
    cancelledAt: integer("cancelled_at"),
    cancelReason: text("cancel_reason"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("orders_offer_id_unique").on(t.offerId),
    index("orders_buyer_id_status_idx").on(t.buyerId, t.status),
    index("orders_seller_id_status_idx").on(t.sellerId, t.status),
    index("orders_ship_by_at_idx").on(t.shipByAt),
    index("orders_dispute_window_ends_at_idx").on(t.disputeWindowEndsAt),
    check("orders_item_price_am_check", sql`${t.itemPriceAm} > 0`),
    check("orders_shipping_am_check", sql`${t.shippingAm} >= 0`),
    check("orders_total_am_check", sql`${t.totalAm} > 0`),
    check("orders_fee_am_check", sql`${t.feeAm} >= 0`),
    check("orders_total_am_sum_check", sql`${t.totalAm} = ${t.itemPriceAm} + ${t.shippingAm}`),
    check(
      "orders_status_check",
      sql`${t.status} in ('FUNDED', 'SHIPPED', 'DELIVERED', 'DISPUTED', 'REFUNDED', 'COMPLETED', 'SPLIT', 'CANCELLED')`,
    ),
  ],
);

export const disputes = sqliteTable(
  "disputes",
  {
    id: text("id").primaryKey().notNull(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id),
    openedBy: text("opened_by")
      .notNull()
      .references(() => users.id),
    reason: text("reason").notNull(),
    description: text("description").notNull(),
    status: text("status").notNull().default("OPEN"),
    resolution: text("resolution"),
    resolutionNote: text("resolution_note"),
    resolvedBy: text("resolved_by").references(() => users.id),
    resolvedAt: integer("resolved_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("disputes_order_id_unique").on(t.orderId),
    check(
      "disputes_reason_check",
      sql`${t.reason} in ('NOT_AS_DESCRIBED', 'DAMAGED', 'NOT_RECEIVED', 'OTHER')`,
    ),
    check(
      "disputes_status_check",
      sql`${t.status} in ('OPEN', 'RESOLVED_REFUND', 'RESOLVED_RELEASE', 'RESOLVED_SPLIT')`,
    ),
    check(
      "disputes_resolution_check",
      sql`${t.resolution} is null or ${t.resolution} in ('REFUND', 'RELEASE', 'SPLIT')`,
    ),
  ],
);

export const reviews = sqliteTable(
  "reviews",
  {
    id: text("id").primaryKey().notNull(),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id),
    buyerId: text("buyer_id")
      .notNull()
      .references(() => users.id),
    sellerId: text("seller_id")
      .notNull()
      .references(() => users.id),
    rating: integer("rating").notNull(),
    comment: text("comment"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("reviews_order_id_unique").on(t.orderId),
    check("reviews_rating_check", sql`${t.rating} between 1 and 5`),
  ],
);

export const notifications = sqliteTable(
  "notifications",
  {
    id: text("id").primaryKey().notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    type: text("type").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    link: text("link"),
    readAt: integer("read_at"),
    createdAt: createdAt(),
  },
  (t) => [
    index("notifications_user_id_read_at_idx").on(t.userId, t.readAt),
    check(
      "notifications_type_check",
      sql`${t.type} in ('EMAIL_VERIFICATION', 'PASSWORD_RESET', 'KYC_SUBMITTED', 'KYC_APPROVED', 'KYC_REJECTED', 'WALLET_TOPUP', 'AM_PURCHASE', 'AM_REDEMPTION', 'LISTING_PUBLISHED', 'LISTING_PAUSED', 'LISTING_RESUMED', 'LISTING_REMOVED', 'LISTING_EXPIRED', 'LISTING_SOLD', 'OFFER_RECEIVED', 'OFFER_ACCEPTED', 'OFFER_REJECTED', 'OFFER_COUNTERED', 'OFFER_WITHDRAWN', 'OFFER_EXPIRED', 'ORDER_FUNDED', 'ORDER_SHIPPED', 'ORDER_DELIVERED', 'ORDER_COMPLETED', 'ORDER_CANCELLED', 'ORDER_DISPUTED', 'DISPUTE_RESOLVED', 'REVIEW_RECEIVED')`,
    ),
  ],
);

export const emailOutbox = sqliteTable("email_outbox", {
  id: text("id").primaryKey().notNull(),
  toEmail: text("to_email").notNull(),
  subject: text("subject").notNull(),
  body: text("body").notNull(),
  tokenLink: text("token_link"),
  readAt: integer("read_at"),
  createdAt: createdAt(),
});

export const ledgerAccounts = sqliteTable(
  "ledger_accounts",
  {
    id: text("id").primaryKey().notNull(),
    ownerType: text("owner_type").notNull(),
    ownerId: text("owner_id").notNull(),
    kind: text("kind").notNull(),
    currency: text("currency").notNull(),
  },
  (t) => [
    uniqueIndex("ledger_accounts_owner_kind_currency_unique").on(
      t.ownerType,
      t.ownerId,
      t.kind,
      t.currency,
    ),
    check(
      "ledger_accounts_owner_type_check",
      sql`${t.ownerType} in ('USER', 'SYSTEM', 'PLATFORM')`,
    ),
    check(
      "ledger_accounts_owner_id_check",
      sql`(${t.ownerType} = 'USER') or (${t.ownerType} = 'SYSTEM' and ${t.ownerId} = 'SYSTEM') or (${t.ownerType} = 'PLATFORM' and ${t.ownerId} = 'PLATFORM')`,
    ),
    check(
      "ledger_accounts_kind_check",
      sql`${t.kind} in ('USER_MAD', 'USER_AM_AVAILABLE', 'USER_AM_HELD', 'PLATFORM_AM_ESCROW', 'PLATFORM_AM_REVENUE', 'SYSTEM_MAD', 'SYSTEM_AM')`,
    ),
    check("ledger_accounts_currency_check", sql`${t.currency} in ('MAD', 'AM')`),
  ],
);

export const ledgerTransactions = sqliteTable(
  "ledger_transactions",
  {
    id: text("id").primaryKey().notNull(),
    type: text("type").notNull(),
    referenceType: text("reference_type").notNull(),
    referenceId: text("reference_id").notNull(),
    description: text("description"),
    createdBy: text("created_by").references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "ledger_transactions_type_check",
      sql`${t.type} in ('WELCOME_BONUS_MAD', 'DEMO_TOPUP_MAD', 'BUY_AM', 'SELL_AM', 'LISTING_FEE', 'EDIT_FEE', 'REMOVAL_FEE', 'OFFER_FEE', 'OFFER_HOLD', 'OFFER_HOLD_RELEASE', 'OFFER_HOLD_DIFFERENCE', 'OFFER_HOLD_TO_ESCROW', 'BUY_NOW_ESCROW', 'ESCROW_RELEASE', 'ESCROW_REFUND', 'ESCROW_SPLIT', 'FEE_CREDIT')`,
    ),
  ],
);

export const ledgerEntries = sqliteTable(
  "ledger_entries",
  {
    id: text("id").primaryKey().notNull(),
    transactionId: text("transaction_id")
      .notNull()
      .references(() => ledgerTransactions.id),
    accountId: text("account_id")
      .notNull()
      .references(() => ledgerAccounts.id),
    amount: integer("amount").notNull(),
  },
  (t) => [
    index("ledger_entries_account_id_idx").on(t.accountId),
    index("ledger_entries_transaction_id_idx").on(t.transactionId),
    check("ledger_entries_amount_check", sql`${t.amount} <> 0`),
  ],
);

export const auditLog = sqliteTable(
  "audit_log",
  {
    id: text("id").primaryKey().notNull(),
    actorId: text("actor_id").references(() => users.id),
    action: text("action").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    metadataJson: text("metadata_json"),
    ip: text("ip"),
    createdAt: createdAt(),
  },
  (t) => [index("audit_log_entity_type_entity_id_idx").on(t.entityType, t.entityId)],
);

export const idempotencyKeys = sqliteTable(
  "idempotency_keys",
  {
    id: text("id").primaryKey().notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    key: text("key").notNull(),
    endpoint: text("endpoint").notNull(),
    requestHash: text("request_hash").notNull(),
    statusCode: integer("status_code").notNull(),
    responseJson: text("response_json"),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [
    uniqueIndex("idempotency_keys_user_id_key_endpoint_unique").on(t.userId, t.key, t.endpoint),
  ],
);

export const appSettings = sqliteTable("app_settings", {
  key: text("key").primaryKey().notNull(),
  valueJson: text("value_json").notNull(),
  updatedAt: updatedAt(),
});
