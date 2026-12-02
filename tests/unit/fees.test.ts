import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { FEE_AM, type FeeCreditReason, feeCreditAm, removalFeeAm } from "../../src/domain/fees.js";
import { am, type MinorUnits } from "../../src/domain/money.js";

const FEE_CASES: ReadonlyArray<readonly [keyof typeof FEE_AM, MinorUnits]> = [
  ["listing", am(2)],
  ["materialEdit", am(2)],
  ["removalNoOffers", am(2)],
  ["removalWithPendingOffers", am(10)],
  ["offer", am(2)],
  ["buyNow", am(1)],
  ["topUp", am(1)],
  ["redemption", am(1)],
];

const CREDIT_CASES = {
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
} as const satisfies Record<FeeCreditReason, MinorUnits>;

const REASONS = Object.keys(CREDIT_CASES) as FeeCreditReason[];

describe("FEE_AM", () => {
  it("matches the PLAN §4.2 flat fee table exactly", () => {
    expect(FEE_AM).toEqual({
      listing: am(2),
      materialEdit: am(2),
      removalNoOffers: am(2),
      removalWithPendingOffers: am(10),
      offer: am(2),
      buyNow: am(1),
      topUp: am(1),
      redemption: am(1),
    });
  });

  it.each(FEE_CASES)("charges the %s fee at %i minor units", (key, expected) => {
    expect(FEE_AM[key]).toBe(expected);
  });
});

describe("removalFeeAm", () => {
  it("charges 2 AM when there are no pending offers", () => {
    expect(removalFeeAm(false)).toBe(am(2));
    expect(removalFeeAm(false)).toBe(FEE_AM.removalNoOffers);
  });

  it("charges 10 AM when there are pending offers", () => {
    expect(removalFeeAm(true)).toBe(am(10));
    expect(removalFeeAm(true)).toBe(FEE_AM.removalWithPendingOffers);
  });
});

describe("feeCreditAm", () => {
  it.each(Object.entries(CREDIT_CASES))(
    "credits %s with %i minor units per D-11",
    (reason, expected) => {
      expect(feeCreditAm(reason as FeeCreditReason)).toBe(expected);
    },
  );

  it("keeps every D-11 credit non-negative and at most the 2 AM offer fee", () => {
    fc.assert(
      fc.property(fc.constantFrom(...REASONS), (reason) => {
        const credit = feeCreditAm(reason);

        expect(credit).toBeGreaterThanOrEqual(0);
        expect(credit).toBeLessThanOrEqual(FEE_AM.offer);
        expect(Number.isSafeInteger(credit)).toBe(true);
      }),
    );
  });
});

describe("fee properties", () => {
  it("keeps every table fee non-negative and a safe integer", () => {
    fc.assert(
      fc.property(fc.constantFrom(...Object.values(FEE_AM)), (fee) => {
        expect(fee).toBeGreaterThanOrEqual(0);
        expect(Number.isSafeInteger(fee)).toBe(true);
      }),
    );
  });
});
