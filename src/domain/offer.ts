import { Schema } from "effect";
import { appError } from "./errors.js";

export const OFFER_TTL_MS = 48 * 60 * 60 * 1000;
export const COUNTER_TTL_MS = 24 * 60 * 60 * 1000;
export const LISTING_GRACE_MS = 24 * 60 * 60 * 1000;

export const OFFER_STATUS_LABELS = [
  "pending",
  "withdrawn",
  "rejected",
  "countered",
  "accepted",
  "expired",
  "cancelled",
] as const;

export type OfferStatusLabel = (typeof OFFER_STATUS_LABELS)[number];

const STORED_OFFER_STATUS = {
  pending: "PENDING",
  withdrawn: "WITHDRAWN",
  rejected: "REJECTED",
  countered: "COUNTERED",
  accepted: "ACCEPTED",
  expired: "EXPIRED",
  cancelled: "CANCELLED",
} as const satisfies Record<OfferStatusLabel, string>;

export const OFFER_KIND_LABELS = {
  BUYER_OFFER: "buyer_offer",
  SELLER_COUNTER: "seller_counter",
} as const;

export type OfferKindLabel = (typeof OFFER_KIND_LABELS)[keyof typeof OFFER_KIND_LABELS];

/** The stored status is uppercase; the API and all query filters are lowercase. */
export function storedOfferStatus(label: OfferStatusLabel): string {
  return STORED_OFFER_STATUS[label];
}

export function offerStatusLabel(status: string): OfferStatusLabel {
  return status.toLowerCase() as OfferStatusLabel;
}

export function offerKindLabel(kind: string): OfferKindLabel {
  return kind.toLowerCase() as OfferKindLabel;
}

function canSellerSettleBuyerOffer(
  listing: { status: string; expiresAt: number },
  now: number,
): boolean {
  return (
    listing.status === "ACTIVE" ||
    listing.status === "PAUSED" ||
    (listing.status === "EXPIRED" && now <= listing.expiresAt + LISTING_GRACE_MS)
  );
}

/**
 * A seller may reject a pending buyer offer while the listing is live, or after
 * it expires but still inside the 24-hour grace window.
 */
export function canRejectBuyerOffer(
  listing: { status: string; expiresAt: number },
  now: number,
): boolean {
  return canSellerSettleBuyerOffer(listing, now);
}

/**
 * A seller may accept a pending buyer offer while the listing is live, or after
 * it expires but still inside the 24-hour grace window.
 */
export function canAcceptBuyerOffer(
  listing: { status: string; expiresAt: number },
  now: number,
): boolean {
  return canSellerSettleBuyerOffer(listing, now);
}

export type OfferAmountInput = {
  amountAm: number;
  askAm: number;
  minOfferAm: number;
};

/**
 * An offer must be an integer amount between the public minimum and the
 * current ask, exclusive of the ask: at or above the ask the buyer uses Buy Now.
 */
export function validateOfferAmount(input: OfferAmountInput): void {
  if (
    !Number.isSafeInteger(input.amountAm) ||
    input.amountAm < input.minOfferAm ||
    input.amountAm >= input.askAm
  ) {
    throw appError("VALIDATION_ERROR");
  }
}

export type CounterAmountInput = {
  amountAm: number;
  originalAmountAm: number;
  askAm: number;
};

/**
 * A seller counter must be an integer strictly above the original offer and at
 * most the current ask. The buyer never pays more than the current ask.
 */
export function validateCounterAmount(input: CounterAmountInput): void {
  if (
    !Number.isSafeInteger(input.amountAm) ||
    input.amountAm <= input.originalAmountAm ||
    input.amountAm > input.askAm
  ) {
    throw appError("VALIDATION_ERROR");
  }
}

/**
 * A seller may counter a pending buyer offer only while the listing is live and
 * has not passed its expiry. Expired listings keep their counters, but no new
 * counter may be created.
 */
export function canCounterOnListing(
  listing: { status: string; expiresAt: number },
  now: number,
): boolean {
  return (listing.status === "ACTIVE" || listing.status === "PAUSED") && listing.expiresAt > now;
}

/**
 * A counter survives the listing expiry, so the buyer may accept it while the
 * listing is still live or already expired. A sold or removed listing is final.
 */
export function canAcceptCounterOnListing(status: string): boolean {
  return status === "ACTIVE" || status === "PAUSED" || status === "EXPIRED";
}

/**
 * Immutable listing snapshot stored on every offer. The ask is captured before
 * this offer applies its price drop.
 */
export const OfferListingSnapshotSchema = Schema.Struct({
  listing_id: Schema.String,
  seller_id: Schema.String,
  category_id: Schema.String,
  title: Schema.String,
  description: Schema.String,
  condition: Schema.String,
  city: Schema.String,
  ask_am: Schema.Number,
  min_offer_am: Schema.Number,
  shipping_am: Schema.Number,
  initial_ask_am: Schema.Number,
  status: Schema.Literals(["ACTIVE"]),
  expires_at: Schema.Number,
});

export type OfferListingSnapshot = typeof OfferListingSnapshotSchema.Type;

export function encodeListingSnapshot(snapshot: OfferListingSnapshot): string {
  return JSON.stringify(Schema.encodeSync(OfferListingSnapshotSchema)(snapshot));
}

export function decodeListingSnapshot(json: string): OfferListingSnapshot {
  return Schema.decodeUnknownSync(OfferListingSnapshotSchema)(JSON.parse(json));
}
