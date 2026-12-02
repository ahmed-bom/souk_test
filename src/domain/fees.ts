import { am, type MinorUnits } from "./money.js";

export const FEE_AM = {
  listing: am(2),
  materialEdit: am(2),
  removalNoOffers: am(2),
  removalWithPendingOffers: am(10),
  offer: am(2),
  buyNow: am(1),
  topUp: am(1),
  redemption: am(1),
} as const satisfies Record<string, MinorUnits>;

const FEE_CREDIT_AM = {
  SELLER_REJECT_OFFER: am(1),
  OFFER_EXPIRED: am(2),
  LISTING_EXPIRED_GRACE: am(2),
  BUYER_WITHDRAW_OFFER: am(1),
  BUYER_REJECT_COUNTER: am(1),
  OFFER_CANCELLED_BY_SALE: am(1),
  OFFER_CANCELLED_BY_REMOVAL: am(1),
  BUYER_CANCEL_BEFORE_SHIPMENT: am(0),
  SELLER_FAIL_TO_SHIP: am(0),
  DISPUTE_REFUND: am(0),
  DISPUTE_SPLIT: am(0),
  DISPUTE_RELEASE: am(0),
} as const satisfies Record<string, MinorUnits>;

export type FeeCreditReason = keyof typeof FEE_CREDIT_AM;

export function removalFeeAm(hasPendingOffers: boolean): MinorUnits {
  return hasPendingOffers ? FEE_AM.removalWithPendingOffers : FEE_AM.removalNoOffers;
}

export function feeCreditAm(reason: FeeCreditReason): MinorUnits {
  return FEE_CREDIT_AM[reason];
}
