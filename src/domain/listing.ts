import { appError } from "./errors.js";
import { MAX_ASK_AM, MAX_SHIPPING_AM, MIN_ASK_AM, MINOR_PER_AM } from "./money.js";

export const LISTING_CONDITIONS = ["NEUF", "COMME_NEUF", "BON_ETAT", "USAGE"] as const;
export const LISTING_DURATIONS = [7, 14, 30] as const;
export const LISTING_STATUSES = ["ACTIVE", "PAUSED", "SOLD", "EXPIRED", "REMOVED"] as const;

export const LISTING_CITIES = [
  "Casablanca",
  "Rabat",
  "Marrakech",
  "Fès",
  "Tanger",
  "Agadir",
  "Meknès",
  "Oujda",
  "Kénitra",
  "Tétouan",
  "Salé",
  "Essaouira",
] as const;

export const LISTING_TITLE_MIN = 5;
export const LISTING_TITLE_MAX = 120;
export const LISTING_DESCRIPTION_MIN = 20;
export const LISTING_DESCRIPTION_MAX = 5_000;
export const LISTING_IMAGE_MIN = 1;
export const LISTING_IMAGE_MAX = 3;

const DAY_MS = 86_400_000;
const HALF_AM_MINOR = 2 * MINOR_PER_AM;

export type ListingCondition = (typeof LISTING_CONDITIONS)[number];
export type ListingDuration = (typeof LISTING_DURATIONS)[number];
export type ListingStatus = (typeof LISTING_STATUSES)[number];
export type ListingCity = (typeof LISTING_CITIES)[number];

export type ListingDraft = {
  title: string;
  description: string;
  categoryId: string;
  condition: string;
  city: string;
  askAm: number;
  minOfferAm: number;
  shippingAm: number;
  priceDropEnabled: boolean;
  durationDays: number;
  imageCount: number;
};

export type ListingMaterialFields = {
  askAm: number;
  minOfferAm: number;
  shippingAm: number;
  categoryId: string;
  condition: string;
  priceDropEnabled: boolean;
};

export type PriceDropInput = {
  askAm: number;
  minOfferAm: number;
  initialAskAm: number;
  priceDropEnabled: boolean;
  offerCount: number;
};

export type PriceDropResult = {
  askAm: number;
  offerCount: number;
};

function invalid(): never {
  throw appError("VALIDATION_ERROR");
}

function isWholeAm(value: number): boolean {
  return Number.isInteger(value) && value % MINOR_PER_AM === 0;
}

/**
 * Lowest allowed minimum offer: half the ask, rounded up to a whole AM.
 * `askAm` may be a non-whole AM value expressed in integer minor units.
 */
export function minimumOfferFloor(askAm: number): number {
  const remainder = askAm % HALF_AM_MINOR;
  const halfUnits = (askAm - remainder) / HALF_AM_MINOR;
  return (remainder === 0 ? halfUnits : halfUnits + 1) * MINOR_PER_AM;
}

export function validateMinimumOffer(askAm: number, minOfferAm: number): void {
  if (!isWholeAm(minOfferAm) || minOfferAm < minimumOfferFloor(askAm) || minOfferAm > askAm) {
    invalid();
  }
}

export type ListingEditDraft = Omit<ListingDraft, "durationDays">;

function validateEditableFields(draft: ListingEditDraft): void {
  const title = typeof draft.title === "string" ? draft.title.trim() : "";
  if (title.length < LISTING_TITLE_MIN || title.length > LISTING_TITLE_MAX) {
    invalid();
  }

  const description = typeof draft.description === "string" ? draft.description.trim() : "";
  if (
    description.length < LISTING_DESCRIPTION_MIN ||
    description.length > LISTING_DESCRIPTION_MAX
  ) {
    invalid();
  }

  if (typeof draft.categoryId !== "string" || draft.categoryId.trim() === "") {
    invalid();
  }

  if (!(LISTING_CONDITIONS as readonly string[]).includes(draft.condition)) {
    invalid();
  }

  if (!(LISTING_CITIES as readonly string[]).includes(draft.city)) {
    invalid();
  }

  if (!Number.isInteger(draft.askAm) || draft.askAm < MIN_ASK_AM || draft.askAm > MAX_ASK_AM) {
    invalid();
  }

  validateMinimumOffer(draft.askAm, draft.minOfferAm);

  if (
    !Number.isInteger(draft.shippingAm) ||
    draft.shippingAm < 0 ||
    draft.shippingAm > MAX_SHIPPING_AM
  ) {
    invalid();
  }

  if (typeof draft.priceDropEnabled !== "boolean") {
    invalid();
  }
}

/**
 * Edits never touch images; presence is enforced by create and the image endpoints.
 * Here we only reject an impossible over-limit state.
 */
export function validateListingEdit(draft: ListingEditDraft): void {
  validateEditableFields(draft);
  if (
    !Number.isInteger(draft.imageCount) ||
    draft.imageCount < 0 ||
    draft.imageCount > LISTING_IMAGE_MAX
  ) {
    invalid();
  }
}

export function validateListingDraft(draft: ListingDraft): void {
  validateEditableFields(draft);

  if (!LISTING_DURATIONS.some((days) => days === draft.durationDays)) {
    invalid();
  }

  if (
    !Number.isInteger(draft.imageCount) ||
    draft.imageCount < LISTING_IMAGE_MIN ||
    draft.imageCount > LISTING_IMAGE_MAX
  ) {
    invalid();
  }
}

export function priceDropFloor(initialAskAm: number, minOfferAm: number): number {
  return Math.max(minOfferAm, minimumOfferFloor(initialAskAm));
}

/**
 * A paid offer always increments the public offer count. When price drop is
 * enabled, the ask falls by one AM but never below the price-drop floor.
 */
export function applyPaidOfferPriceDrop(input: PriceDropInput): PriceDropResult {
  const offerCount = input.offerCount + 1;
  if (!input.priceDropEnabled) {
    return { askAm: input.askAm, offerCount };
  }

  const floor = priceDropFloor(input.initialAskAm, input.minOfferAm);
  return { askAm: Math.max(floor, input.askAm - MINOR_PER_AM), offerCount };
}

export function listingExpiresAt(now: number, durationDays: ListingDuration): number {
  return now + durationDays * DAY_MS;
}

export function isMaterialEdit(
  current: ListingMaterialFields,
  next: Partial<ListingMaterialFields>,
): boolean {
  return (
    (next.askAm !== undefined && next.askAm !== current.askAm) ||
    (next.minOfferAm !== undefined && next.minOfferAm !== current.minOfferAm) ||
    (next.shippingAm !== undefined && next.shippingAm !== current.shippingAm) ||
    (next.categoryId !== undefined && next.categoryId !== current.categoryId) ||
    (next.condition !== undefined && next.condition !== current.condition) ||
    (next.priceDropEnabled !== undefined && next.priceDropEnabled !== current.priceDropEnabled)
  );
}

export function canPause(status: ListingStatus): boolean {
  return status === "ACTIVE";
}

export function canResume(status: ListingStatus, expiresAt: number, now: number): boolean {
  return status === "PAUSED" && expiresAt > now;
}

export function canEdit(status: ListingStatus): boolean {
  return status === "ACTIVE" || status === "PAUSED";
}

export function canSellerRemove(status: ListingStatus, hasFundedOrder: boolean): boolean {
  return (status === "ACTIVE" || status === "PAUSED") && !hasFundedOrder;
}

export function canAdminRemove(status: ListingStatus, hasFundedOrder: boolean): boolean {
  return (status === "ACTIVE" || status === "PAUSED" || status === "EXPIRED") && !hasFundedOrder;
}

export function canReceiveOffers(status: ListingStatus): boolean {
  return status === "ACTIVE";
}

export function canCounter(status: ListingStatus): boolean {
  return status === "ACTIVE" || status === "PAUSED";
}
