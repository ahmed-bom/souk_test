import { Schema } from "effect";
import { appError } from "./errors.js";

export const OFFER_TTL_MS = 48 * 60 * 60 * 1000;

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
