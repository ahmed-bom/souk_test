import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AppError } from "../../src/domain/errors.js";
import {
  applyPaidOfferPriceDrop,
  canAdminRemove,
  canCounter,
  canEdit,
  canPause,
  canReceiveOffers,
  canResume,
  canSellerRemove,
  isMaterialEdit,
  LISTING_CITIES,
  LISTING_CONDITIONS,
  LISTING_DESCRIPTION_MAX,
  LISTING_DESCRIPTION_MIN,
  LISTING_DURATIONS,
  LISTING_IMAGE_MAX,
  LISTING_IMAGE_MIN,
  LISTING_STATUSES,
  LISTING_TITLE_MAX,
  LISTING_TITLE_MIN,
  type ListingDraft,
  listingExpiresAt,
  minimumOfferFloor,
  priceDropFloor,
  validateListingDraft,
  validateMinimumOffer,
} from "../../src/domain/listing.js";

// M4-02 listing domain contract (manager-defined, PLAN §5.2, §8.1, §8.3, docs/TESTING §7.3):
// - All money values are integer minor units; 1 AM = 100 minor.
// - Ask is 10..500,000 AM; minimum offer is ceil(ask / 2) rounded up to a whole AM .. ask;
//   shipping is 0..500 AM; duration is 7, 14, or 30 days; 1..3 images.
// - Price drop is opt-in: one AM per paid offer, never below the public minimum and never
//   below 50% of the initial ask rounded up to a whole AM.
// - Free edits are title, description, and city; the rest are material.
// - State guards follow PLAN §6.2.
//
// These tests are pure domain tests: no database, no HTTP, no service or domain mocks.

const DAY_MS = 86_400_000;
const AM_MINOR = 100;
const ALL_STATUSES = ["ACTIVE", "PAUSED", "SOLD", "EXPIRED", "REMOVED"] as const;

const validDraft = (overrides: Partial<ListingDraft> = {}): ListingDraft => ({
  title: "Vélo de ville",
  description: "Vélo de ville révisé, pneus neufs et freins vérifiés.",
  categoryId: "cat_sport",
  condition: "BON_ETAT",
  city: "Casablanca",
  askAm: 50_000,
  minOfferAm: 25_000,
  shippingAm: 3_000,
  priceDropEnabled: false,
  durationDays: 7,
  imageCount: 1,
  ...overrides,
});

function expectValidationError(run: () => unknown): void {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }

  expect(thrown, "expected an AppError with code VALIDATION_ERROR").toBeInstanceOf(AppError);
  expect((thrown as AppError).code).toBe("VALIDATION_ERROR");
}

describe("listing constants", () => {
  it("exports the binding condition, duration, status, and limit constants", () => {
    expect(LISTING_CONDITIONS).toEqual(["NEUF", "COMME_NEUF", "BON_ETAT", "USAGE"]);
    expect(LISTING_DURATIONS).toEqual([7, 14, 30]);
    expect(LISTING_STATUSES).toEqual(["ACTIVE", "PAUSED", "SOLD", "EXPIRED", "REMOVED"]);

    expect(LISTING_TITLE_MIN).toBe(5);
    expect(LISTING_TITLE_MAX).toBe(120);
    expect(LISTING_DESCRIPTION_MIN).toBe(20);
    expect(LISTING_DESCRIPTION_MAX).toBe(5_000);
    expect(LISTING_IMAGE_MIN).toBe(1);
    expect(LISTING_IMAGE_MAX).toBe(3);
  });

  it("exports a fixed Moroccan city list including the required cities", () => {
    expect(new Set(LISTING_CITIES).size).toBe(LISTING_CITIES.length);

    for (const city of ["Casablanca", "Rabat", "Marrakech", "Fès", "Tanger", "Agadir"]) {
      expect(LISTING_CITIES).toContain(city);
    }
  });
});

describe("validateListingDraft", () => {
  it("accepts a complete valid draft", () => {
    expect(() => validateListingDraft(validDraft())).not.toThrow();
  });

  it.each([
    [4, false],
    [5, true],
    [120, true],
    [121, false],
  ] as const)("validates a title of %i characters (valid: %s)", (length, valid) => {
    const draft = validDraft({ title: "a".repeat(length) });
    if (valid) {
      expect(() => validateListingDraft(draft)).not.toThrow();
    } else {
      expectValidationError(() => validateListingDraft(draft));
    }
  });

  it.each([
    [19, false],
    [20, true],
    [5_000, true],
    [5_001, false],
  ] as const)("validates a description of %i characters (valid: %s)", (length, valid) => {
    const draft = validDraft({ description: "a".repeat(length) });
    if (valid) {
      expect(() => validateListingDraft(draft)).not.toThrow();
    } else {
      expectValidationError(() => validateListingDraft(draft));
    }
  });

  it.each(["", "   "])("rejects a blank categoryId %j", (categoryId) => {
    expectValidationError(() => validateListingDraft(validDraft({ categoryId })));
  });

  it("accepts every documented condition", () => {
    for (const condition of LISTING_CONDITIONS) {
      expect(() => validateListingDraft(validDraft({ condition }))).not.toThrow();
    }
  });

  it.each(["neuf", "EXCELLENT", "BON ETAT", ""])("rejects unknown condition %j", (condition) => {
    expectValidationError(() => validateListingDraft(validDraft({ condition })));
  });

  it("accepts every fixed city", () => {
    for (const city of LISTING_CITIES) {
      expect(() => validateListingDraft(validDraft({ city }))).not.toThrow();
    }
  });

  it.each(["Paris", "casablanca", "Fes", ""])("rejects unknown city %j", (city) => {
    expectValidationError(() => validateListingDraft(validDraft({ city })));
  });

  it.each([
    [999, false],
    [1_000, true],
    [50_000_000, true],
    [50_000_001, false],
    [1_000.5, false],
  ] as const)("validates the ask %i minor units (valid: %s)", (askAm, valid) => {
    const minOfferAm = askAm >= 1_000 ? minimumOfferFloor(askAm) : 500;
    const draft = validDraft({ askAm, minOfferAm });
    if (valid) {
      expect(() => validateListingDraft(draft)).not.toThrow();
    } else {
      expectValidationError(() => validateListingDraft(draft));
    }
  });

  it.each([
    [25_000, true],
    [30_000, true],
    [50_000, true],
    [24_999, false],
    [50_001, false],
    [25_000.5, false],
  ] as const)("validates the minimum offer %i minor units (valid: %s)", (minOfferAm, valid) => {
    const draft = validDraft({ minOfferAm });
    if (valid) {
      expect(() => validateListingDraft(draft)).not.toThrow();
    } else {
      expectValidationError(() => validateListingDraft(draft));
    }
  });

  it.each([
    [0, true],
    [50_000, true],
    [50_001, false],
    [-1, false],
    [10.5, false],
  ] as const)("validates the shipping %i minor units (valid: %s)", (shippingAm, valid) => {
    const draft = validDraft({ shippingAm });
    if (valid) {
      expect(() => validateListingDraft(draft)).not.toThrow();
    } else {
      expectValidationError(() => validateListingDraft(draft));
    }
  });

  it.each([
    [7, true],
    [14, true],
    [30, true],
    [1, false],
    [8, false],
    [0, false],
    [30.5, false],
  ] as const)("validates the duration %i days (valid: %s)", (durationDays, valid) => {
    const draft = validDraft({ durationDays });
    if (valid) {
      expect(() => validateListingDraft(draft)).not.toThrow();
    } else {
      expectValidationError(() => validateListingDraft(draft));
    }
  });

  it.each([
    [0, false],
    [1, true],
    [3, true],
    [4, false],
    [1.5, false],
  ] as const)("validates %i images (valid: %s)", (imageCount, valid) => {
    const draft = validDraft({ imageCount });
    if (valid) {
      expect(() => validateListingDraft(draft)).not.toThrow();
    } else {
      expectValidationError(() => validateListingDraft(draft));
    }
  });

  it("accepts both priceDropEnabled booleans", () => {
    expect(() => validateListingDraft(validDraft({ priceDropEnabled: true }))).not.toThrow();
    expect(() => validateListingDraft(validDraft({ priceDropEnabled: false }))).not.toThrow();
  });

  it.each(["true", 0, 1, null])("rejects non-boolean priceDropEnabled %j", (value) => {
    expectValidationError(() =>
      validateListingDraft(validDraft({ priceDropEnabled: value as unknown as boolean })),
    );
  });
});

describe("minimumOfferFloor", () => {
  it.each([
    [1_000, 500],
    [10_000, 5_000],
    [10_100, 5_100],
    [1_050, 600],
    [50_000_000, 25_000_000],
  ])("floors %i minor units to %i minor units", (askAm, expected) => {
    expect(minimumOfferFloor(askAm)).toBe(expected);
  });

  it("returns a whole-AM value between half the ask and the ask", () => {
    for (const askAm of [1_000, 1_001, 1_050, 10_100, 50_000_000]) {
      const floor = minimumOfferFloor(askAm);
      expect(Number.isInteger(floor)).toBe(true);
      expect(floor % AM_MINOR).toBe(0);
      expect(floor).toBeGreaterThanOrEqual(askAm / 2);
      expect(floor).toBeLessThanOrEqual(askAm);
    }
  });
});

describe("validateMinimumOffer", () => {
  it.each([
    [50_000, 25_000],
    [50_000, 30_000],
    [50_000, 50_000],
    [10_100, 5_100],
  ])("accepts minimum %i for ask %i", (askAm, minOfferAm) => {
    expect(() => validateMinimumOffer(askAm, minOfferAm)).not.toThrow();
  });

  it.each([
    [50_000, 24_999],
    [50_000, 50_001],
    [50_000, 25_000.5],
    [10_100, 5_099],
  ])("rejects minimum %i for ask %i", (askAm, minOfferAm) => {
    expectValidationError(() => validateMinimumOffer(askAm, minOfferAm));
  });
});

describe("priceDropFloor", () => {
  it.each([
    [50_000, 25_000, 25_000],
    [50_000, 30_000, 30_000],
    [10_100, 5_100, 5_100],
    [10_100, 4_000, 5_100],
    [1_050, 600, 600],
    [1_050, 500, 600],
  ])("floors initial ask %i and minimum %i at %i", (initialAskAm, minOfferAm, expected) => {
    expect(priceDropFloor(initialAskAm, minOfferAm)).toBe(expected);
  });

  it("never floors below half of the initial ask rounded up to a whole AM", () => {
    for (const initialAskAm of [1_000, 1_050, 10_100, 50_000]) {
      const floor = priceDropFloor(initialAskAm, 0);
      expect(floor).toBe(minimumOfferFloor(initialAskAm));
      expect(floor % AM_MINOR).toBe(0);
    }
  });
});

describe("applyPaidOfferPriceDrop", () => {
  it("keeps the ask and increments the offer count when price drop is disabled", () => {
    expect(
      applyPaidOfferPriceDrop({
        askAm: 50_000,
        minOfferAm: 25_000,
        initialAskAm: 50_000,
        priceDropEnabled: false,
        offerCount: 3,
      }),
    ).toEqual({ askAm: 50_000, offerCount: 4 });
  });

  it("drops the ask by exactly one AM when price drop is enabled", () => {
    expect(
      applyPaidOfferPriceDrop({
        askAm: 50_000,
        minOfferAm: 25_000,
        initialAskAm: 50_000,
        priceDropEnabled: true,
        offerCount: 0,
      }),
    ).toEqual({ askAm: 49_900, offerCount: 1 });
  });

  it("never drops the ask below the public minimum offer", () => {
    expect(
      applyPaidOfferPriceDrop({
        askAm: 25_100,
        minOfferAm: 25_000,
        initialAskAm: 50_000,
        priceDropEnabled: true,
        offerCount: 0,
      }),
    ).toEqual({ askAm: 25_000, offerCount: 1 });

    expect(
      applyPaidOfferPriceDrop({
        askAm: 25_000,
        minOfferAm: 25_000,
        initialAskAm: 50_000,
        priceDropEnabled: true,
        offerCount: 9,
      }),
    ).toEqual({ askAm: 25_000, offerCount: 10 });
  });

  it("walks the ask down one AM per paid offer and clamps at the floor", () => {
    let listing = {
      askAm: 50_000,
      minOfferAm: 25_000,
      initialAskAm: 50_000,
      priceDropEnabled: true,
      offerCount: 0,
    };

    for (let expectedAsk = 49_900; expectedAsk >= 25_000; expectedAsk -= AM_MINOR) {
      listing = { ...listing, ...applyPaidOfferPriceDrop(listing) };
      expect(listing.askAm).toBe(expectedAsk);
    }

    expect(listing.offerCount).toBe(250);
    expect(applyPaidOfferPriceDrop(listing)).toEqual({ askAm: 25_000, offerCount: 251 });
  });

  it("never drops below half of the initial ask when the minimum is lower", () => {
    expect(
      applyPaidOfferPriceDrop({
        askAm: 25_000,
        minOfferAm: 10_000,
        initialAskAm: 50_000,
        priceDropEnabled: true,
        offerCount: 0,
      }),
    ).toEqual({ askAm: 25_000, offerCount: 1 });

    expect(
      applyPaidOfferPriceDrop({
        askAm: 25_100,
        minOfferAm: 10_000,
        initialAskAm: 50_000,
        priceDropEnabled: true,
        offerCount: 0,
      }),
    ).toEqual({ askAm: 25_000, offerCount: 1 });

    expect(
      applyPaidOfferPriceDrop({
        askAm: 26_000,
        minOfferAm: 10_000,
        initialAskAm: 50_000,
        priceDropEnabled: true,
        offerCount: 0,
      }),
    ).toEqual({ askAm: 25_900, offerCount: 1 });
  });

  it("keeps counting previously paid offers and never decrements the count", () => {
    expect(
      applyPaidOfferPriceDrop({
        askAm: 48_000,
        minOfferAm: 25_000,
        initialAskAm: 50_000,
        priceDropEnabled: true,
        offerCount: 20,
      }),
    ).toEqual({ askAm: 47_900, offerCount: 21 });
  });

  it("returns integer values", () => {
    const result = applyPaidOfferPriceDrop({
      askAm: 10_050,
      minOfferAm: 6_000,
      initialAskAm: 10_050,
      priceDropEnabled: true,
      offerCount: 7,
    });

    expect(result).toEqual({ askAm: 9_950, offerCount: 8 });
    expect(Number.isInteger(result.askAm)).toBe(true);
    expect(Number.isInteger(result.offerCount)).toBe(true);
  });
});

describe("listingExpiresAt", () => {
  const now = Date.UTC(2026, 0, 15, 12, 0, 0, 0) + 123;

  it.each([7, 14, 30] as const)("adds exactly %i days in milliseconds", (durationDays) => {
    expect(listingExpiresAt(now, durationDays)).toBe(now + durationDays * DAY_MS);
  });
});

describe("isMaterialEdit", () => {
  const current = {
    askAm: 50_000,
    minOfferAm: 25_000,
    shippingAm: 3_000,
    categoryId: "cat_sport",
    condition: "BON_ETAT",
    priceDropEnabled: false,
  };
  type MaterialFields = Parameters<typeof isMaterialEdit>[1];

  const edit = (next: Record<string, unknown>): boolean =>
    isMaterialEdit(current, next as unknown as MaterialFields);

  it("returns false for no fields or unchanged material fields", () => {
    expect(edit({})).toBe(false);
    expect(edit({ ...current })).toBe(false);
  });

  it.each([
    { askAm: current.askAm + 100 },
    { minOfferAm: current.minOfferAm + 1_000 },
    { shippingAm: current.shippingAm + 100 },
    { categoryId: "cat_mode" },
    { condition: "NEUF" },
    { priceDropEnabled: true },
  ])("returns true for a material change: %o", (next) => {
    expect(edit(next)).toBe(true);
  });

  it.each([
    { title: "Nouveau titre" },
    { description: "Nouvelle description" },
    { city: "Rabat" },
    { title: "Nouveau titre", description: "Nouvelle description", city: "Rabat" },
  ])("returns false for a free-only change: %o", (next) => {
    expect(edit(next)).toBe(false);
  });
});

describe("listing state guards", () => {
  it.each(ALL_STATUSES)("canPause(%s) is true only for ACTIVE", (status) => {
    expect(canPause(status)).toBe(status === "ACTIVE");
  });

  it("allows resume only from PAUSED and before expiry", () => {
    const now = 1_000;
    expect(canResume("PAUSED", 2_000, now)).toBe(true);
    expect(canResume("PAUSED", 1_000, now)).toBe(false);
    expect(canResume("PAUSED", 999, now)).toBe(false);
  });

  it.each(["ACTIVE", "SOLD", "EXPIRED", "REMOVED"] as const)(
    "rejects resume from %s even when not expired",
    (status) => {
      expect(canResume(status, 2_000, 1_000)).toBe(false);
    },
  );

  it.each(ALL_STATUSES)("canEdit(%s) is true for ACTIVE and PAUSED", (status) => {
    expect(canEdit(status)).toBe(status === "ACTIVE" || status === "PAUSED");
  });

  it.each(ALL_STATUSES)("canSellerRemove(%s) depends on status and funded orders", (status) => {
    const removable = status === "ACTIVE" || status === "PAUSED";
    expect(canSellerRemove(status, false)).toBe(removable);
    expect(canSellerRemove(status, true)).toBe(false);
  });

  it.each(ALL_STATUSES)("canAdminRemove(%s) depends on status and funded orders", (status) => {
    const removable = status === "ACTIVE" || status === "PAUSED" || status === "EXPIRED";
    expect(canAdminRemove(status, false)).toBe(removable);
    expect(canAdminRemove(status, true)).toBe(false);
  });

  it.each(ALL_STATUSES)("canReceiveOffers(%s) is true only for ACTIVE", (status) => {
    expect(canReceiveOffers(status)).toBe(status === "ACTIVE");
  });
});

describe("canCounter", () => {
  it.each(ALL_STATUSES)("canCounter(%s) is true only for ACTIVE and PAUSED", (status) => {
    expect(canCounter(status)).toBe(status === "ACTIVE" || status === "PAUSED");
  });
});

describe("listing domain properties", () => {
  it("keeps the minimum-offer and paid price-drop invariants for whole-AM asks", () => {
    const askAndMinimum = fc.integer({ min: 10, max: 500_000 }).chain((askUnits) =>
      fc.record({
        askUnits: fc.constant(askUnits),
        minUnits: fc.integer({ min: Math.ceil(askUnits / 2), max: askUnits }),
        offerCount: fc.integer({ min: 0, max: 2_000 }),
      }),
    );

    fc.assert(
      fc.property(askAndMinimum, ({ askUnits, minUnits, offerCount }) => {
        const askAm = askUnits * AM_MINOR;
        const minOfferAm = minUnits * AM_MINOR;
        const floor = minimumOfferFloor(askAm);

        expect(floor).toBeLessThanOrEqual(minOfferAm);
        expect(minOfferAm).toBeLessThanOrEqual(askAm);
        expect(floor % AM_MINOR).toBe(0);

        const enabled = applyPaidOfferPriceDrop({
          askAm,
          minOfferAm,
          initialAskAm: askAm,
          priceDropEnabled: true,
          offerCount,
        });

        expect(enabled.offerCount).toBe(offerCount + 1);
        expect(enabled.askAm).toBeGreaterThanOrEqual(minOfferAm);
        expect(enabled.askAm).toBeGreaterThanOrEqual(minimumOfferFloor(askAm));
        expect(enabled.askAm).toBeLessThanOrEqual(askAm);
        expect(Number.isInteger(enabled.askAm)).toBe(true);
        expect(Number.isInteger(enabled.offerCount)).toBe(true);

        const disabled = applyPaidOfferPriceDrop({
          askAm,
          minOfferAm,
          initialAskAm: askAm,
          priceDropEnabled: false,
          offerCount,
        });

        expect(disabled.askAm).toBe(askAm);
        expect(disabled.offerCount).toBe(offerCount + 1);
      }),
    );
  });

  const invalidMoneyDrafts = fc.oneof(
    fc
      .integer({ min: -1_000_000, max: 999 })
      .map((askAm) => validDraft({ askAm, minOfferAm: 500 })),
    fc
      .integer({ min: 50_000_001, max: 100_000_000 })
      .map((askAm) => validDraft({ askAm, minOfferAm: 25_000_100 })),
    fc
      .integer({ min: 1_001, max: 49_999_999 })
      .map((askAm) => validDraft({ askAm: askAm + 0.5, minOfferAm: 25_000 })),
    fc.integer({ min: -1_000_000, max: -1 }).map((shippingAm) => validDraft({ shippingAm })),
    fc.integer({ min: 50_001, max: 1_000_000 }).map((shippingAm) => validDraft({ shippingAm })),
    fc.integer({ min: 0, max: 24_999 }).map((minOfferAm) => validDraft({ minOfferAm })),
    fc.integer({ min: 50_001, max: 500_000 }).map((minOfferAm) => validDraft({ minOfferAm })),
    fc
      .integer({ min: 25_000, max: 49_999 })
      .map((minOfferAm) => validDraft({ minOfferAm: minOfferAm + 0.5 })),
  );

  it("rejects random invalid money values with VALIDATION_ERROR", () => {
    fc.assert(
      fc.property(invalidMoneyDrafts, (draft) => {
        expectValidationError(() => validateListingDraft(draft));
      }),
    );
  });
});
