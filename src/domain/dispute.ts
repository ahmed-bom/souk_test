import { appError } from "./errors.js";

export const DISPUTE_REASONS = ["NOT_AS_DESCRIBED", "DAMAGED", "NOT_RECEIVED", "OTHER"] as const;

export type DisputeReason = (typeof DISPUTE_REASONS)[number];

export const DISPUTE_RESOLUTIONS = ["refund", "release", "split"] as const;

export type DisputeResolution = (typeof DISPUTE_RESOLUTIONS)[number];

export const DISPUTE_STATUS_LABELS = [
  "open",
  "resolved_refund",
  "resolved_release",
  "resolved_split",
] as const;

export type DisputeStatusLabel = (typeof DISPUTE_STATUS_LABELS)[number];

export const DISPUTE_DESCRIPTION_MIN = 10;
export const DISPUTE_DESCRIPTION_MAX = 2_000;
export const DISPUTE_NOTE_MIN = 1;
export const DISPUTE_NOTE_MAX = 500;

const STORED_DISPUTE_STATUS = {
  open: "OPEN",
  resolved_refund: "RESOLVED_REFUND",
  resolved_release: "RESOLVED_RELEASE",
  resolved_split: "RESOLVED_SPLIT",
} as const satisfies Record<DisputeStatusLabel, string>;

const STORED_DISPUTE_RESOLUTION = {
  refund: "REFUND",
  release: "RELEASE",
  split: "SPLIT",
} as const satisfies Record<DisputeResolution, string>;

const RESOLVED_DISPUTE_STATUS = {
  refund: "resolved_refund",
  release: "resolved_release",
  split: "resolved_split",
} as const satisfies Record<DisputeResolution, DisputeStatusLabel>;

/** The stored status is uppercase; the API and all query filters are lowercase. */
export function storedDisputeStatus(label: DisputeStatusLabel): string {
  return STORED_DISPUTE_STATUS[label];
}

export function storedDisputeResolution(resolution: DisputeResolution): string {
  return STORED_DISPUTE_RESOLUTION[resolution];
}

export function disputeResolutionLabel(resolution: string | null): DisputeResolution | null {
  return resolution === null ? null : (resolution.toLowerCase() as DisputeResolution);
}

export function resolvedDisputeStatus(resolution: DisputeResolution): DisputeStatusLabel {
  return RESOLVED_DISPUTE_STATUS[resolution];
}

export function normalizeDisputeDescription(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length < DISPUTE_DESCRIPTION_MIN || trimmed.length > DISPUTE_DESCRIPTION_MAX) {
    throw appError("VALIDATION_ERROR");
  }
  return trimmed;
}

export function normalizeResolutionNote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length < DISPUTE_NOTE_MIN || trimmed.length > DISPUTE_NOTE_MAX) {
    throw appError("VALIDATION_ERROR");
  }
  return trimmed;
}

/** The buyer gets the floor half; the seller gets the remainder. */
export function splitEscrowAm(totalAm: number): { buyerAm: number; sellerAm: number } {
  if (!Number.isSafeInteger(totalAm) || totalAm <= 0) {
    throw appError("VALIDATION_ERROR");
  }
  const buyerAm = Math.floor(totalAm / 2);
  return { buyerAm, sellerAm: totalAm - buyerAm };
}
