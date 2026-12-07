import { and, eq } from "drizzle-orm";
import type { DbClient } from "../../src/db/client.js";
import { ledgerAccounts, ledgerEntries, ledgerTransactions } from "../../src/db/schema.js";
import type {
  AccountKind,
  Currency,
  LedgerAccountRef,
  OwnerType,
} from "../../src/domain/ledger.js";
import { createLedgerService, type UserBalances } from "../../src/services/ledger.service.js";

/**
 * Test-only wallet setup helpers. Every posting goes through the real ledger service;
 * these helpers only build the exact postings the API contract describes for already
 * implemented money actions (welcome bonus, conversions, offer holds, escrow).
 */

export const SYSTEM_MAD: LedgerAccountRef = {
  ownerType: "SYSTEM",
  ownerId: "SYSTEM",
  kind: "SYSTEM_MAD",
  currency: "MAD",
};

export const SYSTEM_AM: LedgerAccountRef = {
  ownerType: "SYSTEM",
  ownerId: "SYSTEM",
  kind: "SYSTEM_AM",
  currency: "AM",
};

export const PLATFORM_AM_REVENUE: LedgerAccountRef = {
  ownerType: "PLATFORM",
  ownerId: "PLATFORM",
  kind: "PLATFORM_AM_REVENUE",
  currency: "AM",
};

export const PLATFORM_AM_ESCROW: LedgerAccountRef = {
  ownerType: "PLATFORM",
  ownerId: "PLATFORM",
  kind: "PLATFORM_AM_ESCROW",
  currency: "AM",
};

export type UserAccountKind = "USER_MAD" | "USER_AM_AVAILABLE" | "USER_AM_HELD";

export function userAccount(userId: string, kind: UserAccountKind): LedgerAccountRef {
  return {
    ownerType: "USER",
    ownerId: userId,
    kind,
    currency: kind === "USER_MAD" ? "MAD" : "AM",
  };
}

export function getWalletBalances(client: DbClient, userId: string): UserBalances {
  return createLedgerService(client).getBalancesForUser(userId);
}

export function postWelcomeBonus(client: DbClient, userId: string, amount = 100_000): string {
  return createLedgerService(client).post({
    type: "WELCOME_BONUS_MAD",
    referenceType: "USER",
    referenceId: userId,
    description: "Bonus de bienvenue",
    lines: [
      { account: userAccount(userId, "USER_MAD"), amount },
      { account: SYSTEM_MAD, amount: -amount },
    ],
  });
}

export function postBuyAmSetup(client: DbClient, userId: string, amountMad: number): string {
  if (!Number.isSafeInteger(amountMad) || amountMad <= 100) {
    throw new RangeError("Buy AM setup amount must be a safe integer above the 1 AM fee");
  }
  const amCredited = amountMad - 100;

  return createLedgerService(client).post({
    type: "BUY_AM",
    referenceType: "TEST",
    referenceId: `setup-buy-am-${userId}`,
    description: "Achat d'AM",
    lines: [
      { account: userAccount(userId, "USER_MAD"), amount: -amountMad },
      { account: SYSTEM_MAD, amount: amountMad },
      { account: userAccount(userId, "USER_AM_AVAILABLE"), amount: amCredited },
      { account: PLATFORM_AM_REVENUE, amount: 100 },
      { account: SYSTEM_AM, amount: -amountMad },
    ],
  });
}

export function postSellAmSetup(client: DbClient, userId: string, amountAm: number): string {
  if (!Number.isSafeInteger(amountAm) || amountAm <= 100) {
    throw new RangeError("Sell AM setup amount must be a safe integer above the 1 AM fee");
  }
  const madCredited = amountAm - 100;

  return createLedgerService(client).post({
    type: "SELL_AM",
    referenceType: "TEST",
    referenceId: `setup-sell-am-${userId}`,
    description: "Vente d'AM",
    lines: [
      { account: userAccount(userId, "USER_AM_AVAILABLE"), amount: -amountAm },
      { account: PLATFORM_AM_REVENUE, amount: 100 },
      { account: SYSTEM_AM, amount: madCredited },
      { account: userAccount(userId, "USER_MAD"), amount: madCredited },
      { account: SYSTEM_MAD, amount: -madCredited },
    ],
  });
}

export function postOfferHold(client: DbClient, userId: string, amount: number): string {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new RangeError("Offer hold amount must be a positive safe integer");
  }

  return createLedgerService(client).post({
    type: "OFFER_HOLD",
    referenceType: "TEST",
    referenceId: `setup-offer-hold-${userId}`,
    description: "Retenue d'offre",
    lines: [
      { account: userAccount(userId, "USER_AM_HELD"), amount },
      { account: userAccount(userId, "USER_AM_AVAILABLE"), amount: -amount },
    ],
  });
}

export function postOfferHoldRelease(client: DbClient, userId: string, amount: number): string {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new RangeError("Offer hold release amount must be a positive safe integer");
  }

  return createLedgerService(client).post({
    type: "OFFER_HOLD_RELEASE",
    referenceType: "TEST",
    referenceId: `setup-offer-release-${userId}`,
    description: "Libération de la retenue",
    lines: [
      { account: userAccount(userId, "USER_AM_AVAILABLE"), amount },
      { account: userAccount(userId, "USER_AM_HELD"), amount: -amount },
    ],
  });
}

/**
 * Creates an unmatched platform escrow balance. Wallet am_escrow must come from the
 * orders table, not this ledger account.
 */
export function postUnmatchedPlatformEscrow(client: DbClient, amount: number): string {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new RangeError("Escrow amount must be a positive safe integer");
  }

  return createLedgerService(client).post({
    type: "BUY_NOW_ESCROW",
    referenceType: "TEST",
    referenceId: "setup-unmatched-escrow",
    description: "Séquestre de test",
    lines: [
      { account: PLATFORM_AM_ESCROW, amount },
      { account: SYSTEM_AM, amount: -amount },
    ],
  });
}

export type LedgerLineView = {
  id: string;
  ownerType: OwnerType;
  ownerId: string;
  accountKind: AccountKind;
  currency: Currency;
  amount: number;
};

/**
 * Return the ledger lines of one transaction in a deterministic order so tests can
 * compare the exact documented posting.
 */
export function ledgerLinesForTransaction(
  client: DbClient,
  transactionId: string,
): LedgerLineView[] {
  return client.db
    .select({
      id: ledgerEntries.id,
      ownerType: ledgerAccounts.ownerType,
      ownerId: ledgerAccounts.ownerId,
      accountKind: ledgerAccounts.kind,
      currency: ledgerAccounts.currency,
      amount: ledgerEntries.amount,
    })
    .from(ledgerEntries)
    .innerJoin(ledgerAccounts, eq(ledgerAccounts.id, ledgerEntries.accountId))
    .where(eq(ledgerEntries.transactionId, transactionId))
    .all()
    .map((line) => ({
      id: line.id,
      ownerType: line.ownerType as OwnerType,
      ownerId: line.ownerId,
      accountKind: line.accountKind as AccountKind,
      currency: line.currency as Currency,
      amount: line.amount,
    }))
    .sort((left, right) =>
      `${left.ownerType}:${left.ownerId}:${left.accountKind}:${left.currency}:${left.amount}`.localeCompare(
        `${right.ownerType}:${right.ownerId}:${right.accountKind}:${right.currency}:${right.amount}`,
      ),
    );
}

export function ledgerTransactionType(client: DbClient, transactionId: string): string | null {
  const row = client.db
    .select({ type: ledgerTransactions.type })
    .from(ledgerTransactions)
    .where(eq(ledgerTransactions.id, transactionId))
    .get();
  return row?.type ?? null;
}

export type UserLedgerEntryRow = {
  id: string;
  transactionId: string;
  type: string;
  description: string | null;
  amount: number;
  currency: Currency;
  createdAt: number;
};

/**
 * Read the ledger entries that touch a user's own MAD, AM available, or AM held
 * accounts. This is the expected source set for GET /wallet/transactions.
 */
export function userLedgerEntries(client: DbClient, userId: string): UserLedgerEntryRow[] {
  return client.db
    .select({
      id: ledgerEntries.id,
      transactionId: ledgerEntries.transactionId,
      type: ledgerTransactions.type,
      description: ledgerTransactions.description,
      amount: ledgerEntries.amount,
      currency: ledgerAccounts.currency,
      createdAt: ledgerTransactions.createdAt,
    })
    .from(ledgerEntries)
    .innerJoin(ledgerAccounts, eq(ledgerAccounts.id, ledgerEntries.accountId))
    .innerJoin(ledgerTransactions, eq(ledgerTransactions.id, ledgerEntries.transactionId))
    .where(and(eq(ledgerAccounts.ownerType, "USER"), eq(ledgerAccounts.ownerId, userId)))
    .all()
    .map((row) => ({
      id: row.id,
      transactionId: row.transactionId,
      type: row.type,
      description: row.description,
      amount: row.amount,
      currency: row.currency as Currency,
      createdAt: row.createdAt,
    }));
}
