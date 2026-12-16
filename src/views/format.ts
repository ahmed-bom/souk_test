import type { KycIdType, UserKycStatus } from "../services/kyc.service.js";

const DATE_TIME_FORMAT = new Intl.DateTimeFormat("fr-MA", {
  dateStyle: "long",
  timeStyle: "short",
});

const DATE_FORMAT = new Intl.DateTimeFormat("fr-MA", {
  dateStyle: "long",
});

const LISTING_CONDITION_LABELS: Record<string, string> = {
  NEUF: "Neuf",
  COMME_NEUF: "Comme neuf",
  BON_ETAT: "Bon état",
  USAGE: "Usagé",
};

const LISTING_STATUS_LABELS: Record<string, string> = {
  ACTIVE: "Active",
  PAUSED: "En pause",
  SOLD: "Vendue",
  EXPIRED: "Expirée",
  REMOVED: "Retirée",
};

const KYC_STATUS_LABELS: Record<UserKycStatus, string> = {
  NOT_SUBMITTED: "Non soumise",
  PENDING: "En attente",
  APPROVED: "Approuvée",
  REJECTED: "Refusée",
};

const MINOR_FORMAT = new Intl.NumberFormat("fr-MA", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** Signed minor-unit formatting for admin balances, which may be negative. */
export function formatMinorAmount(value: number, currency: "MAD" | "AM"): string {
  return `${MINOR_FORMAT.format(value / 100)} ${currency}`;
}

/** Unsigned minor-unit number without a currency suffix (header wallet pill). */
export function formatMinorNumber(value: number): string {
  return MINOR_FORMAT.format(value / 100);
}

const WHOLE_FORMAT = new Intl.NumberFormat("fr-MA", { maximumFractionDigits: 0 });

/** Header wallet pill amount: grouped whole AM when exact, else two decimals. */
export function formatWalletPillAm(amMinor: number): string {
  // fr-MA grouping separator varies by ICU build (dot/space/NBSP); normalize
  // to a narrow no-break space so the pill text is deterministic.
  const grouped = (formatted: string) => formatted.replace(/\./g, " ");
  return amMinor % 100 === 0
    ? `${grouped(WHOLE_FORMAT.format(amMinor / 100))} AM`
    : `${grouped(MINOR_FORMAT.format(amMinor / 100))} AM`;
}

export function formatDateTime(timestamp: number): string {
  return DATE_TIME_FORMAT.format(new Date(timestamp));
}

export function formatDate(timestamp: number): string {
  return DATE_FORMAT.format(new Date(timestamp));
}

export function listingConditionLabel(condition: string): string {
  return LISTING_CONDITION_LABELS[condition] ?? condition;
}

export function listingStatusLabel(status: string): string {
  return LISTING_STATUS_LABELS[status] ?? status;
}

export function listingDurationLabel(days: number): string {
  return `${days} jours`;
}

export function kycStatusLabel(status: UserKycStatus): string {
  return KYC_STATUS_LABELS[status];
}

export function kycStatusClass(status: UserKycStatus): string {
  switch (status) {
    case "NOT_SUBMITTED":
      return "badge-neutral";
    case "PENDING":
      return "badge-pending";
    case "APPROVED":
      return "badge-approved";
    case "REJECTED":
      return "badge-rejected";
  }
}

export function kycIdTypeLabel(idType: KycIdType): string {
  return idType === "PASSPORT" ? "Passeport" : "CIN";
}
