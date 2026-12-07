import { and, asc, desc, eq, type SQL, sql } from "drizzle-orm";
import type { DbClient } from "../db/client.js";
import { ledgerAccounts, ledgerEntries, ledgerTransactions } from "../db/schema.js";
import { appError } from "../domain/errors.js";
import type { TransactionType } from "../domain/ledger.js";

export type AdminLedgerAccount = {
  id: string;
  owner_type: string;
  owner_id: string;
  kind: string;
  currency: string;
  balance: number;
};

export type AdminLedgerTransaction = {
  id: string;
  type: string;
  reference_type: string;
  reference_id: string;
  description: string | null;
  created_by: string | null;
  created_at: number;
};

export type AdminLedgerEntry = {
  id: string;
  account_id: string;
  owner_type: string;
  owner_id: string;
  kind: string;
  currency: string;
  amount: number;
};

export type AdminLedgerAccountPage = {
  data: AdminLedgerAccount[];
  page: number;
  limit: number;
  total: number;
};

export type AdminLedgerTransactionPage = {
  data: AdminLedgerTransaction[];
  page: number;
  limit: number;
  total: number;
};

export type AdminLedgerTransactionDetail = {
  transaction: AdminLedgerTransaction;
  entries: AdminLedgerEntry[];
};

export type AdminLedgerAccountQuery = {
  page: number;
  limit: number;
};

export type AdminLedgerTransactionQuery = AdminLedgerAccountQuery & {
  type?: TransactionType;
  referenceType?: string;
};

export type AdminLedgerService = {
  listAccounts(query: AdminLedgerAccountQuery): AdminLedgerAccountPage;
  listTransactions(query: AdminLedgerTransactionQuery): AdminLedgerTransactionPage;
  getTransaction(id: string): AdminLedgerTransactionDetail;
};

function toTransaction(row: typeof ledgerTransactions.$inferSelect): AdminLedgerTransaction {
  return {
    id: row.id,
    type: row.type,
    reference_type: row.referenceType,
    reference_id: row.referenceId,
    description: row.description,
    created_by: row.createdBy,
    created_at: row.createdAt,
  };
}

export function createAdminLedgerService(client: DbClient): AdminLedgerService {
  return {
    listAccounts(query) {
      const totalRow = client.db
        .select({ total: sql<number>`count(*)` })
        .from(ledgerAccounts)
        .get() as { total: number };

      const rows = client.db
        .select({
          id: ledgerAccounts.id,
          ownerType: ledgerAccounts.ownerType,
          ownerId: ledgerAccounts.ownerId,
          kind: ledgerAccounts.kind,
          currency: ledgerAccounts.currency,
          balance: sql<number>`coalesce(sum(${ledgerEntries.amount}), 0)`,
        })
        .from(ledgerAccounts)
        .leftJoin(ledgerEntries, eq(ledgerEntries.accountId, ledgerAccounts.id))
        .groupBy(
          ledgerAccounts.id,
          ledgerAccounts.ownerType,
          ledgerAccounts.ownerId,
          ledgerAccounts.kind,
          ledgerAccounts.currency,
        )
        .orderBy(
          asc(ledgerAccounts.ownerType),
          asc(ledgerAccounts.ownerId),
          asc(ledgerAccounts.kind),
          asc(ledgerAccounts.id),
        )
        .limit(query.limit)
        .offset((query.page - 1) * query.limit)
        .all();

      return {
        data: rows.map((row) => ({
          id: row.id,
          owner_type: row.ownerType,
          owner_id: row.ownerId,
          kind: row.kind,
          currency: row.currency,
          balance: row.balance,
        })),
        page: query.page,
        limit: query.limit,
        total: totalRow.total,
      };
    },

    listTransactions(query) {
      const conditions: SQL[] = [];
      if (query.type !== undefined) {
        conditions.push(eq(ledgerTransactions.type, query.type));
      }
      if (query.referenceType !== undefined) {
        conditions.push(eq(ledgerTransactions.referenceType, query.referenceType));
      }
      const where = and(...conditions);

      const totalRow = client.db
        .select({ total: sql<number>`count(*)` })
        .from(ledgerTransactions)
        .where(where)
        .get() as { total: number };

      const rows = client.db
        .select()
        .from(ledgerTransactions)
        .where(where)
        .orderBy(desc(ledgerTransactions.createdAt), sql`"ledger_transactions"."rowid" desc`)
        .limit(query.limit)
        .offset((query.page - 1) * query.limit)
        .all();

      return {
        data: rows.map(toTransaction),
        page: query.page,
        limit: query.limit,
        total: totalRow.total,
      };
    },

    getTransaction(id) {
      const transaction = client.db
        .select()
        .from(ledgerTransactions)
        .where(eq(ledgerTransactions.id, id))
        .get();
      if (transaction === undefined) {
        throw appError("NOT_FOUND");
      }

      const entries = client.db
        .select({
          id: ledgerEntries.id,
          accountId: ledgerEntries.accountId,
          ownerType: ledgerAccounts.ownerType,
          ownerId: ledgerAccounts.ownerId,
          kind: ledgerAccounts.kind,
          currency: ledgerAccounts.currency,
          amount: ledgerEntries.amount,
        })
        .from(ledgerEntries)
        .innerJoin(ledgerAccounts, eq(ledgerAccounts.id, ledgerEntries.accountId))
        .where(eq(ledgerEntries.transactionId, id))
        .orderBy(sql`"ledger_entries"."rowid" asc`)
        .all();

      return {
        transaction: toTransaction(transaction),
        entries: entries.map((entry) => ({
          id: entry.id,
          account_id: entry.accountId,
          owner_type: entry.ownerType,
          owner_id: entry.ownerId,
          kind: entry.kind,
          currency: entry.currency,
          amount: entry.amount,
        })),
      };
    },
  };
}
