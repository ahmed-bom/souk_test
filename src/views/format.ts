import type { KycIdType, UserKycStatus } from "../services/kyc.service.js";

const DATE_TIME_FORMAT = new Intl.DateTimeFormat("fr-MA", {
  dateStyle: "long",
  timeStyle: "short",
});

const KYC_STATUS_LABELS: Record<UserKycStatus, string> = {
  NOT_SUBMITTED: "Non soumise",
  PENDING: "En attente",
  APPROVED: "Approuvée",
  REJECTED: "Refusée",
};

export function formatDateTime(timestamp: number): string {
  return DATE_TIME_FORMAT.format(new Date(timestamp));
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
