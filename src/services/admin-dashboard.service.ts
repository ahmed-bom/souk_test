import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbClient } from "../db/client.js";
import {
  disputes,
  kycSubmissions,
  ledgerAccounts,
  ledgerEntries,
  listings,
  offers,
  orders,
  users,
} from "../db/schema.js";
import type { LedgerAccountRef } from "../domain/ledger.js";

const PLATFORM_AM_REVENUE: LedgerAccountRef = {
  ownerType: "PLATFORM",
  ownerId: "PLATFORM",
  kind: "PLATFORM_AM_REVENUE",
  currency: "AM",
};

export type AdminDashboardStats = {
  users: number;
  sellers: number;
  active_listings: number;
  offers: number;
  orders: number;
  gmv_am: number;
  fees_am: number;
  open_disputes: number;
  pending_kyc: number;
};

export type AdminDashboardService = {
  getStats(): AdminDashboardStats;
};

export function createAdminDashboardService(client: DbClient): AdminDashboardService {
  return {
    getStats() {
      const usersRow = client.db.select({ total: sql<number>`count(*)` }).from(users).get() as {
        total: number;
      };

      const sellersRow = client.db
        .select({ total: sql<number>`count(distinct ${listings.sellerId})` })
        .from(listings)
        .get() as { total: number };

      const activeListingsRow = client.db
        .select({ total: sql<number>`count(*)` })
        .from(listings)
        .where(eq(listings.status, "ACTIVE"))
        .get() as { total: number };

      const offersRow = client.db
        .select({ total: sql<number>`count(*)` })
        .from(offers)
        .where(eq(offers.kind, "BUYER_OFFER"))
        .get() as { total: number };

      const ordersRow = client.db.select({ total: sql<number>`count(*)` }).from(orders).get() as {
        total: number;
      };

      const gmvRow = client.db
        .select({
          total: sql<number>`coalesce(sum(${orders.itemPriceAm} + ${orders.shippingAm}), 0)`,
        })
        .from(orders)
        .where(inArray(orders.status, ["COMPLETED", "SPLIT"]))
        .get() as { total: number };

      const feesRow = client.db
        .select({ total: sql<number>`coalesce(sum(${ledgerEntries.amount}), 0)` })
        .from(ledgerEntries)
        .innerJoin(ledgerAccounts, eq(ledgerAccounts.id, ledgerEntries.accountId))
        .where(
          and(
            eq(ledgerAccounts.ownerType, PLATFORM_AM_REVENUE.ownerType),
            eq(ledgerAccounts.ownerId, PLATFORM_AM_REVENUE.ownerId),
            eq(ledgerAccounts.kind, PLATFORM_AM_REVENUE.kind),
            eq(ledgerAccounts.currency, PLATFORM_AM_REVENUE.currency),
          ),
        )
        .get() as { total: number };

      const openDisputesRow = client.db
        .select({ total: sql<number>`count(*)` })
        .from(disputes)
        .where(eq(disputes.status, "OPEN"))
        .get() as { total: number };

      const pendingKycRow = client.db
        .select({ total: sql<number>`count(*)` })
        .from(kycSubmissions)
        .where(eq(kycSubmissions.status, "PENDING"))
        .get() as { total: number };

      return {
        users: usersRow.total,
        sellers: sellersRow.total,
        active_listings: activeListingsRow.total,
        offers: offersRow.total,
        orders: ordersRow.total,
        gmv_am: gmvRow.total,
        fees_am: feesRow.total,
        open_disputes: openDisputesRow.total,
        pending_kyc: pendingKycRow.total,
      };
    },
  };
}
