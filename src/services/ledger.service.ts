import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { type DbClient, type SoukDb, withTransaction } from "../db/client.js";
import { ledgerAccounts, ledgerEntries, ledgerTransactions } from "../db/schema.js";
import {
  type AccountKind,
  accountKey,
  type Currency,
  isUserAccount,
  type LedgerAccountRef,
  type LedgerPosting,
  type OwnerType,
  validatePosting,
} from "../domain/ledger.js";
import { fromMinor, type MinorUnits } from "../domain/money.js";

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

export class InsufficientFundsError extends Error {
  readonly code = "INSUFFICIENT_FUNDS" as const;

  constructor(message = "Insufficient funds") {
    super(message);
    this.name = "InsufficientFundsError";
  }
}

type AccountTableRow = typeof ledgerAccounts.$inferSelect;

function toAccountRow(row: AccountTableRow): LedgerAccountRow {
  return {
    id: row.id,
    ownerType: row.ownerType as OwnerType,
    ownerId: row.ownerId,
    kind: row.kind as AccountKind,
    currency: row.currency as Currency,
  };
}

function findAccount(db: SoukDb, ref: LedgerAccountRef): LedgerAccountRow | null {
  const row = db
    .select()
    .from(ledgerAccounts)
    .where(
      and(
        eq(ledgerAccounts.ownerType, ref.ownerType),
        eq(ledgerAccounts.ownerId, ref.ownerId),
        eq(ledgerAccounts.kind, ref.kind),
        eq(ledgerAccounts.currency, ref.currency),
      ),
    )
    .get();

  return row === undefined ? null : toAccountRow(row);
}

function ensureAccount(db: SoukDb, ref: LedgerAccountRef): LedgerAccountRow {
  const existing = findAccount(db, ref);
  if (existing !== null) {
    return existing;
  }

  const account: LedgerAccountRow = { id: randomUUID(), ...ref };
  db.insert(ledgerAccounts)
    .values({
      id: account.id,
      ownerType: account.ownerType,
      ownerId: account.ownerId,
      kind: account.kind,
      currency: account.currency,
    })
    .run();
  return account;
}

function sumAccount(db: SoukDb, accountId: string): number {
  const row = db
    .select({ total: sql<number>`coalesce(sum(${ledgerEntries.amount}), 0)` })
    .from(ledgerEntries)
    .where(eq(ledgerEntries.accountId, accountId))
    .get();
  return row?.total ?? 0;
}

export function createLedgerService(client: DbClient): LedgerService {
  return {
    post(posting) {
      validatePosting(posting);

      return withTransaction(client, (db) => {
        const transactionId = randomUUID();
        const accounts = new Map<string, LedgerAccountRow>();
        const accountFor = (ref: LedgerAccountRef): LedgerAccountRow => {
          const key = accountKey(ref);
          const known = accounts.get(key);
          if (known !== undefined) {
            return known;
          }
          const created = ensureAccount(db, ref);
          accounts.set(key, created);
          return created;
        };

        const entries = posting.lines.map((line) => ({
          id: randomUUID(),
          transactionId,
          accountId: accountFor(line.account).id,
          amount: line.amount,
        }));

        db.insert(ledgerTransactions)
          .values({
            id: transactionId,
            type: posting.type,
            referenceType: posting.referenceType,
            referenceId: posting.referenceId,
            description: posting.description ?? null,
            createdBy: posting.createdBy ?? null,
          })
          .run();

        db.insert(ledgerEntries).values(entries).run();

        for (const account of accounts.values()) {
          if (!isUserAccount(account.kind)) {
            continue;
          }
          const balance = sumAccount(db, account.id);
          if (balance < 0) {
            throw new InsufficientFundsError(
              `Account ${account.kind} for ${account.ownerId} would be ${balance}`,
            );
          }
        }

        return transactionId;
      });
    },

    getAccount(ref) {
      return findAccount(client.db, ref);
    },

    getBalance(ref) {
      const account = findAccount(client.db, ref);
      return account === null ? fromMinor(0) : (sumAccount(client.db, account.id) as MinorUnits);
    },

    getBalancesForUser(userId) {
      const rows = client.db
        .select({
          kind: ledgerAccounts.kind,
          total: sql<number>`coalesce(sum(${ledgerEntries.amount}), 0)`,
        })
        .from(ledgerAccounts)
        .leftJoin(ledgerEntries, eq(ledgerEntries.accountId, ledgerAccounts.id))
        .where(and(eq(ledgerAccounts.ownerType, "USER"), eq(ledgerAccounts.ownerId, userId)))
        .groupBy(ledgerAccounts.kind)
        .all();

      const balances: UserBalances = {
        mad: fromMinor(0),
        amAvailable: fromMinor(0),
        amHeld: fromMinor(0),
      };
      for (const row of rows) {
        if (row.kind === "USER_MAD") {
          balances.mad = row.total as MinorUnits;
        } else if (row.kind === "USER_AM_AVAILABLE") {
          balances.amAvailable = row.total as MinorUnits;
        } else if (row.kind === "USER_AM_HELD") {
          balances.amHeld = row.total as MinorUnits;
        }
      }
      return balances;
    },
  };
}
