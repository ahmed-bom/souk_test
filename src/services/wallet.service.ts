import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { type DbClient, withTransaction } from "../db/client.js";
import { ledgerAccounts, ledgerEntries, ledgerTransactions, orders } from "../db/schema.js";
import { appError } from "../domain/errors.js";
import type {
  LedgerAccountRef,
  LedgerPosting,
  LedgerService,
  TransactionType,
} from "../domain/ledger.js";
import {
  amPurchaseNotification,
  amRedemptionNotification,
  walletTopupNotification,
} from "../domain/notification.js";
import type { Clock } from "../lib/clock.js";
import { createClock } from "../lib/clock.js";
import type { Crypto } from "../lib/crypto.js";
import { createCrypto } from "../lib/crypto.js";
import { createLedgerService, InsufficientFundsError } from "./ledger.service.js";
import { notify } from "./notification.service.js";

const AM_FEE = 100;
const ESCROW_ORDER_STATUSES = ["FUNDED", "SHIPPED", "DELIVERED", "DISPUTED"] as const;
const USER_ACCOUNT_KINDS = ["USER_MAD", "USER_AM_AVAILABLE", "USER_AM_HELD"] as const;

type UserAccountKind = (typeof USER_ACCOUNT_KINDS)[number];

const SYSTEM_MAD: LedgerAccountRef = {
  ownerType: "SYSTEM",
  ownerId: "SYSTEM",
  kind: "SYSTEM_MAD",
  currency: "MAD",
};

const SYSTEM_AM: LedgerAccountRef = {
  ownerType: "SYSTEM",
  ownerId: "SYSTEM",
  kind: "SYSTEM_AM",
  currency: "AM",
};

const PLATFORM_AM_REVENUE: LedgerAccountRef = {
  ownerType: "PLATFORM",
  ownerId: "PLATFORM",
  kind: "PLATFORM_AM_REVENUE",
  currency: "AM",
};

export type WalletSummary = {
  mad_available: number;
  am_available: number;
  am_held: number;
  am_escrow: number;
  currency: "MAD";
  am_rate: "1 AM = 1 MAD";
};

export type WalletTransaction = {
  id: string;
  transaction_id: string;
  type: string;
  description: string | null;
  amount: number;
  currency: string;
  created_at: number;
};

export type WalletTransactionPage = {
  data: WalletTransaction[];
  page: number;
  limit: number;
  total: number;
};

export type TopUpResult = {
  mad_available: number;
  transaction_id: string;
};

export type BuyAmResult = {
  am_credited: number;
  fee_am: number;
  am_available: number;
  mad_available: number;
  transaction_id: string;
};

export type SellAmResult = {
  mad_credited: number;
  fee_am: number;
  am_available: number;
  mad_available: number;
  transaction_id: string;
};

export type WalletTransactionQuery = {
  page: number;
  limit: number;
  type?: TransactionType;
};

export type WalletService = {
  getSummary(userId: string): WalletSummary;
  listTransactions(userId: string, query: WalletTransactionQuery): WalletTransactionPage;
  topUp(userId: string, amountMad: number): TopUpResult;
  buyAm(userId: string, amountMad: number): BuyAmResult;
  sellAm(userId: string, amountAm: number): SellAmResult;
};

function userAccount(userId: string, kind: UserAccountKind): LedgerAccountRef {
  return {
    ownerType: "USER",
    ownerId: userId,
    kind,
    currency: kind === "USER_MAD" ? "MAD" : "AM",
  };
}

function postOrTranslate(ledger: LedgerService, posting: LedgerPosting): string {
  try {
    return ledger.post(posting);
  } catch (error) {
    if (error instanceof InsufficientFundsError) {
      throw appError("INSUFFICIENT_FUNDS");
    }
    throw error;
  }
}

export function createWalletService(
  client: DbClient,
  clock: Clock = createClock(client),
  crypto: Crypto = createCrypto(),
): WalletService {
  const ledger = createLedgerService(client);

  return {
    getSummary(userId) {
      const balances = ledger.getBalancesForUser(userId);
      // An aggregate without GROUP BY always returns exactly one row.
      const escrow = client.db
        .select({ total: sql<number>`coalesce(sum(${orders.totalAm}), 0)` })
        .from(orders)
        .where(and(eq(orders.buyerId, userId), inArray(orders.status, [...ESCROW_ORDER_STATUSES])))
        .get() as { total: number };

      return {
        mad_available: balances.mad,
        am_available: balances.amAvailable,
        am_held: balances.amHeld,
        am_escrow: escrow.total,
        currency: "MAD",
        am_rate: "1 AM = 1 MAD",
      };
    },

    listTransactions(userId, query) {
      const conditions = [
        eq(ledgerAccounts.ownerType, "USER"),
        eq(ledgerAccounts.ownerId, userId),
        inArray(ledgerAccounts.kind, [...USER_ACCOUNT_KINDS]),
      ];
      if (query.type !== undefined) {
        conditions.push(eq(ledgerTransactions.type, query.type));
      }
      const where = and(...conditions);

      // A count aggregate always returns exactly one row.
      const totalRow = client.db
        .select({ total: sql<number>`count(*)` })
        .from(ledgerEntries)
        .innerJoin(ledgerAccounts, eq(ledgerAccounts.id, ledgerEntries.accountId))
        .innerJoin(ledgerTransactions, eq(ledgerTransactions.id, ledgerEntries.transactionId))
        .where(where)
        .get() as { total: number };

      const rows = client.db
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
        .where(where)
        .orderBy(desc(ledgerTransactions.createdAt), sql`"ledger_entries"."rowid" desc`)
        .limit(query.limit)
        .offset((query.page - 1) * query.limit)
        .all();

      return {
        data: rows.map((row) => ({
          id: row.id,
          transaction_id: row.transactionId,
          type: row.type,
          description: row.description,
          amount: row.amount,
          currency: row.currency,
          created_at: row.createdAt,
        })),
        page: query.page,
        limit: query.limit,
        total: totalRow.total,
      };
    },

    topUp(userId, amountMad) {
      const now = clock.now();

      return withTransaction(client, (db) => {
        const transactionId = postOrTranslate(ledger, {
          type: "DEMO_TOPUP_MAD",
          referenceType: "WALLET_TOPUP",
          referenceId: randomUUID(),
          description: "Rechargement de démonstration",
          createdBy: userId,
          lines: [
            { account: userAccount(userId, "USER_MAD"), amount: amountMad },
            { account: SYSTEM_MAD, amount: -amountMad },
          ],
        });

        notify(db, crypto, {
          userId,
          link: "/portefeuille",
          now,
          content: walletTopupNotification(amountMad),
        });

        return {
          mad_available: ledger.getBalancesForUser(userId).mad,
          transaction_id: transactionId,
        };
      });
    },

    buyAm(userId, amountMad) {
      const now = clock.now();
      return withTransaction(client, (db) => {
        const amCredited = amountMad - AM_FEE;
        const transactionId = postOrTranslate(ledger, {
          type: "BUY_AM",
          referenceType: "WALLET_CONVERSION",
          referenceId: randomUUID(),
          description: "Achat d'AM",
          createdBy: userId,
          lines: [
            { account: userAccount(userId, "USER_MAD"), amount: -amountMad },
            { account: SYSTEM_MAD, amount: amountMad },
            { account: userAccount(userId, "USER_AM_AVAILABLE"), amount: amCredited },
            { account: PLATFORM_AM_REVENUE, amount: AM_FEE },
            { account: SYSTEM_AM, amount: -amountMad },
          ],
        });

        notify(db, crypto, {
          userId,
          link: "/portefeuille",
          now,
          content: amPurchaseNotification(amountMad, amCredited),
        });

        const balances = ledger.getBalancesForUser(userId);
        return {
          am_credited: amCredited,
          fee_am: AM_FEE,
          am_available: balances.amAvailable,
          mad_available: balances.mad,
          transaction_id: transactionId,
        };
      });
    },

    sellAm(userId, amountAm) {
      const now = clock.now();
      return withTransaction(client, (db) => {
        const madCredited = amountAm - AM_FEE;
        const transactionId = postOrTranslate(ledger, {
          type: "SELL_AM",
          referenceType: "WALLET_CONVERSION",
          referenceId: randomUUID(),
          description: "Vente d'AM",
          createdBy: userId,
          lines: [
            { account: userAccount(userId, "USER_AM_AVAILABLE"), amount: -amountAm },
            { account: PLATFORM_AM_REVENUE, amount: AM_FEE },
            { account: SYSTEM_AM, amount: madCredited },
            { account: userAccount(userId, "USER_MAD"), amount: madCredited },
            { account: SYSTEM_MAD, amount: -madCredited },
          ],
        });

        notify(db, crypto, {
          userId,
          link: "/portefeuille",
          now,
          content: amRedemptionNotification(amountAm, madCredited),
        });

        const balances = ledger.getBalancesForUser(userId);
        return {
          mad_credited: madCredited,
          fee_am: AM_FEE,
          am_available: balances.amAvailable,
          mad_available: balances.mad,
          transaction_id: transactionId,
        };
      });
    },
  };
}
