import type { MinorUnits } from "./money.js";

export const ACCOUNT_KINDS = [
  "USER_MAD",
  "USER_AM_AVAILABLE",
  "USER_AM_HELD",
  "PLATFORM_AM_ESCROW",
  "PLATFORM_AM_REVENUE",
  "SYSTEM_MAD",
  "SYSTEM_AM",
] as const;

export type AccountKind = (typeof ACCOUNT_KINDS)[number];

export const TRANSACTION_TYPES = [
  "WELCOME_BONUS_MAD",
  "DEMO_TOPUP_MAD",
  "BUY_AM",
  "SELL_AM",
  "LISTING_FEE",
  "EDIT_FEE",
  "REMOVAL_FEE",
  "OFFER_FEE",
  "OFFER_HOLD",
  "OFFER_HOLD_RELEASE",
  "OFFER_HOLD_DIFFERENCE",
  "OFFER_HOLD_TO_ESCROW",
  "BUY_NOW_ESCROW",
  "ESCROW_RELEASE",
  "ESCROW_REFUND",
  "ESCROW_SPLIT",
  "FEE_CREDIT",
] as const;

export type TransactionType = (typeof TRANSACTION_TYPES)[number];

export type OwnerType = "USER" | "SYSTEM" | "PLATFORM";

export type Currency = "MAD" | "AM";

export type LedgerAccountRef = {
  ownerType: OwnerType;
  ownerId: string;
  kind: AccountKind;
  currency: Currency;
};

export type LedgerLine = {
  account: LedgerAccountRef;
  amount: number;
};

export type LedgerPosting = {
  type: TransactionType;
  referenceType: string;
  referenceId: string;
  description?: string;
  createdBy?: string;
  lines: LedgerLine[];
};

export type LedgerAccountRow = {
  id: string;
  ownerType: OwnerType;
  ownerId: string;
  kind: AccountKind;
  currency: Currency;
};

export type UserBalances = {
  mad: MinorUnits;
  amAvailable: MinorUnits;
  amHeld: MinorUnits;
};

export type LedgerService = {
  post(posting: LedgerPosting): string;
  getAccount(ref: LedgerAccountRef): LedgerAccountRow | null;
  getBalance(ref: LedgerAccountRef): MinorUnits;
  getBalancesForUser(userId: string): UserBalances;
};

const ACCOUNT_KIND_META: Record<AccountKind, { currency: Currency; ownerType: OwnerType }> = {
  USER_MAD: { currency: "MAD", ownerType: "USER" },
  USER_AM_AVAILABLE: { currency: "AM", ownerType: "USER" },
  USER_AM_HELD: { currency: "AM", ownerType: "USER" },
  PLATFORM_AM_ESCROW: { currency: "AM", ownerType: "PLATFORM" },
  PLATFORM_AM_REVENUE: { currency: "AM", ownerType: "PLATFORM" },
  SYSTEM_MAD: { currency: "MAD", ownerType: "SYSTEM" },
  SYSTEM_AM: { currency: "AM", ownerType: "SYSTEM" },
};

const RESERVED_OWNER_IDS = new Set(["SYSTEM", "PLATFORM"]);

export class LedgerValidationError extends Error {
  readonly code = "LEDGER_VALIDATION" as const;

  constructor(message: string) {
    super(message);
    this.name = "LedgerValidationError";
  }
}

export function expectedCurrencyForKind(kind: AccountKind): Currency {
  return ACCOUNT_KIND_META[kind].currency;
}

export function expectedOwnerTypeForKind(kind: AccountKind): OwnerType {
  return ACCOUNT_KIND_META[kind].ownerType;
}

export function isUserAccount(kind: AccountKind): boolean {
  return ACCOUNT_KIND_META[kind].ownerType === "USER";
}

export function accountKey(account: LedgerAccountRef): string {
  return JSON.stringify([account.ownerType, account.ownerId, account.kind, account.currency]);
}

function validateAccount(account: LedgerAccountRef): void {
  if (!ACCOUNT_KINDS.includes(account.kind)) {
    throw new LedgerValidationError(`Unknown account kind: ${account.kind}`);
  }
  if (expectedCurrencyForKind(account.kind) !== account.currency) {
    throw new LedgerValidationError(
      `Account kind ${account.kind} must use currency ${expectedCurrencyForKind(account.kind)}`,
    );
  }
  if (expectedOwnerTypeForKind(account.kind) !== account.ownerType) {
    throw new LedgerValidationError(
      `Account kind ${account.kind} must be owned by ${expectedOwnerTypeForKind(account.kind)}`,
    );
  }
  if (account.ownerId.length === 0) {
    throw new LedgerValidationError("Account owner id must not be empty");
  }
  if (account.ownerType === "USER" && RESERVED_OWNER_IDS.has(account.ownerId)) {
    throw new LedgerValidationError(`User account owner id ${account.ownerId} is reserved`);
  }
  if (account.ownerType !== "USER" && account.ownerId !== account.ownerType) {
    throw new LedgerValidationError(
      `${account.ownerType} account owner id must be ${account.ownerType}`,
    );
  }
}

export function validatePosting(posting: LedgerPosting): void {
  if (!TRANSACTION_TYPES.includes(posting.type)) {
    throw new LedgerValidationError(`Unknown transaction type: ${posting.type}`);
  }
  if (posting.referenceType.length === 0) {
    throw new LedgerValidationError("Posting reference type must not be empty");
  }
  if (posting.referenceId.length === 0) {
    throw new LedgerValidationError("Posting reference id must not be empty");
  }
  if (posting.lines.length < 2) {
    throw new LedgerValidationError("A posting requires at least two lines");
  }

  let total = 0n;
  for (const line of posting.lines) {
    if (!Number.isSafeInteger(line.amount) || line.amount === 0) {
      throw new LedgerValidationError(`Invalid posting amount: ${line.amount}`);
    }
    validateAccount(line.account);
    total += BigInt(line.amount);
  }

  if (total !== 0n) {
    throw new LedgerValidationError("Posting amounts must sum exactly to zero");
  }
}
