import { and, asc, desc, eq, or, type SQL, sql } from "drizzle-orm";
import type { Config } from "../config.js";
import { type DbClient, type SoukDb, withTransaction } from "../db/client.js";
import { auditLog, listings, offers, sessions, users } from "../db/schema.js";
import { appError } from "../domain/errors.js";
import type { LedgerAccountRef } from "../domain/ledger.js";
import { offerRejectedNotification } from "../domain/notification.js";
import type { Clock } from "../lib/clock.js";
import type { Crypto } from "../lib/crypto.js";
import { createKycService, type KycSubmissionView } from "./kyc.service.js";
import { createLedgerService } from "./ledger.service.js";
import {
  createListingService,
  type ListingDetail,
  type ListingSummary,
} from "./listing.service.js";
import { notify } from "./notification.service.js";
import { createOfferService, type OfferListItem } from "./offer.service.js";
import {
  cancelOtherPendingOffers,
  createOrderService,
  listingTitle,
  type OrderListItem,
} from "./order.service.js";
import { createWalletService } from "./wallet.service.js";

const AUDIT_RECENT_LIMIT = 20;

export type AdminUserSummary = {
  id: string;
  name: string;
  email: string;
  role: string;
  status: string;
  email_verified: boolean;
  kyc_status: string;
  created_at: number;
  updated_at: number;
};

export type AdminUserListQuery = {
  q?: string;
  status?: "active" | "suspended";
  kycStatus?: "not_submitted" | "pending" | "approved" | "rejected";
  page: number;
  limit: number;
};

export type AdminUserListPage = {
  data: AdminUserSummary[];
  page: number;
  limit: number;
  total: number;
};

export type AdminUserWallet = {
  mad_available: number;
  am_available: number;
  am_held: number;
  am_escrow: number;
};

export type AdminUserAuditItem = {
  id: string;
  action: string;
  entity_type: string;
  entity_id: string;
  actor_id: string | null;
  metadata: Record<string, unknown> | null;
  created_at: number;
};

export type AdminUserDetail = {
  user: AdminUserSummary;
  kyc_history: KycSubmissionView[];
  listings: ListingSummary[];
  offers: OfferListItem[];
  orders: OrderListItem[];
  wallet: AdminUserWallet;
  audit: { total: number; recent: AdminUserAuditItem[] };
};

export type AdminUsersService = {
  list(adminId: string, query: AdminUserListQuery): AdminUserListPage;
  getDetail(adminId: string, targetId: string): AdminUserDetail;
  suspend(adminId: string, targetId: string, reason: string): AdminUserSummary;
  unsuspend(adminId: string, targetId: string): AdminUserSummary;
};

export type CreateAdminUsersServiceOptions = {
  client: DbClient;
  clock: Clock;
  crypto: Crypto;
  config: Config;
};

type UserRow = typeof users.$inferSelect;

function userAmAvailable(userId: string): LedgerAccountRef {
  return {
    ownerType: "USER",
    ownerId: userId,
    kind: "USER_AM_AVAILABLE",
    currency: "AM",
  };
}

function userAmHeld(userId: string): LedgerAccountRef {
  return {
    ownerType: "USER",
    ownerId: userId,
    kind: "USER_AM_HELD",
    currency: "AM",
  };
}

function toUserSummary(row: UserRow): AdminUserSummary {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role.toLowerCase(),
    status: row.status.toLowerCase(),
    email_verified: row.emailVerifiedAt !== null,
    kyc_status: row.kycStatus.toLowerCase(),
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

function toListingSummary(detail: ListingDetail): ListingSummary {
  return {
    id: detail.id,
    seller_id: detail.seller_id,
    category: detail.category,
    title: detail.title,
    condition: detail.condition,
    city: detail.city,
    ask_am: detail.ask_am,
    min_offer_am: detail.min_offer_am,
    shipping_am: detail.shipping_am,
    initial_ask_am: detail.initial_ask_am,
    offer_count: detail.offer_count,
    price_drop_enabled: detail.price_drop_enabled,
    price_drop_count: detail.price_drop_count,
    status: detail.status,
    expires_at: detail.expires_at,
    created_at: detail.created_at,
    image: detail.images[0] ?? null,
    seller: { id: detail.seller.id, name: detail.seller.name },
  };
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

export function createAdminUsersService({
  client,
  clock,
  crypto,
  config,
}: CreateAdminUsersServiceOptions): AdminUsersService {
  const ledger = createLedgerService(client);
  const kyc = createKycService({ client, clock, config, crypto });
  const listingsService = createListingService({ client, clock, config, crypto });
  const offersService = createOfferService({ client, clock, crypto });
  const ordersService = createOrderService({ client, clock, crypto });
  const wallet = createWalletService(client, clock, crypto);

  function requireAdminActor(db: SoukDb, adminId: string): void {
    const admin = db.select({ role: users.role }).from(users).where(eq(users.id, adminId)).get();
    if (admin === undefined || admin.role !== "ADMIN") {
      throw appError("FORBIDDEN");
    }
  }

  function requireUser(db: SoukDb, userId: string): UserRow {
    const row = db.select().from(users).where(eq(users.id, userId)).get();
    if (row === undefined) {
      throw appError("NOT_FOUND");
    }
    return row;
  }

  function fetchAll<T>(
    fetchPage: (page: number, limit: number) => { data: T[]; total: number },
  ): T[] {
    const probe = fetchPage(1, 1);
    return fetchPage(1, probe.total === 0 ? 1 : probe.total).data;
  }

  return {
    list(adminId, query) {
      requireAdminActor(client.db, adminId);

      const conditions: SQL[] = [];
      const q = query.q?.trim();
      if (q !== undefined && q !== "") {
        const pattern = `%${escapeLike(q)}%`;
        conditions.push(
          sql`(${users.name} LIKE ${pattern} ESCAPE '\\' OR ${users.email} LIKE ${pattern} ESCAPE '\\')`,
        );
      }
      if (query.status !== undefined) {
        conditions.push(eq(users.status, query.status.toUpperCase()));
      }
      if (query.kycStatus !== undefined) {
        conditions.push(eq(users.kycStatus, query.kycStatus.toUpperCase()));
      }
      const where = conditions.length === 0 ? undefined : and(...conditions);

      const totalRow = client.db
        .select({ total: sql<number>`count(*)` })
        .from(users)
        .where(where)
        .get() as { total: number };

      const rows = client.db
        .select()
        .from(users)
        .where(where)
        .orderBy(desc(users.createdAt), asc(users.id))
        .limit(query.limit)
        .offset((query.page - 1) * query.limit)
        .all();

      return {
        data: rows.map(toUserSummary),
        page: query.page,
        limit: query.limit,
        total: totalRow.total,
      };
    },

    getDetail(adminId, targetId) {
      requireAdminActor(client.db, adminId);
      const target = requireUser(client.db, targetId);
      const viewer = { id: targetId, role: "USER" as const };

      const auditWhere = or(
        eq(auditLog.actorId, targetId),
        and(eq(auditLog.entityType, "USER"), eq(auditLog.entityId, targetId)),
      ) as SQL;
      const auditTotalRow = client.db
        .select({ total: sql<number>`count(*)` })
        .from(auditLog)
        .where(auditWhere)
        .get() as { total: number };
      const auditRows = client.db
        .select()
        .from(auditLog)
        .where(auditWhere)
        .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
        .limit(AUDIT_RECENT_LIMIT)
        .all();

      const walletSummary = wallet.getSummary(targetId);

      return {
        user: toUserSummary(target),
        kyc_history: kyc.list(adminId).filter((view) => view.userId === targetId),
        listings: listingsService.listForSeller(targetId).map(toListingSummary),
        offers: fetchAll((page, limit) => offersService.list(viewer, { page, limit })),
        orders: fetchAll((page, limit) => ordersService.list(viewer, { page, limit })),
        wallet: {
          mad_available: walletSummary.mad_available,
          am_available: walletSummary.am_available,
          am_held: walletSummary.am_held,
          am_escrow: walletSummary.am_escrow,
        },
        audit: {
          total: auditTotalRow.total,
          recent: auditRows.map((row) => ({
            id: row.id,
            action: row.action,
            entity_type: row.entityType,
            entity_id: row.entityId,
            actor_id: row.actorId,
            metadata:
              row.metadataJson === null
                ? null
                : (JSON.parse(row.metadataJson) as Record<string, unknown>),
            created_at: row.createdAt,
          })),
        },
      };
    },

    suspend(adminId, targetId, reason) {
      const trimmedReason = reason.trim();
      return withTransaction(client, (db) => {
        requireAdminActor(db, adminId);
        const target = requireUser(db, targetId);
        if (targetId === adminId) {
          throw appError("FORBIDDEN");
        }
        if (target.status === "SUSPENDED") {
          throw appError("CONFLICT");
        }
        const now = clock.now();

        const sellerListings = db
          .select({ id: listings.id, status: listings.status })
          .from(listings)
          .where(eq(listings.sellerId, targetId))
          .all();
        for (const listing of sellerListings) {
          if (listing.status === "ACTIVE") {
            db.update(listings)
              .set({ status: "PAUSED", updatedAt: now })
              .where(eq(listings.id, listing.id))
              .run();
          }
          cancelOtherPendingOffers(client, crypto, listing.id, null, now, adminId);
        }

        const ownPending = db
          .select()
          .from(offers)
          .where(
            and(
              eq(offers.buyerId, targetId),
              eq(offers.kind, "BUYER_OFFER"),
              eq(offers.status, "PENDING"),
            ),
          )
          .all();
        for (const offer of ownPending) {
          const holdAm = offer.amountAm + offer.shippingAm;
          db.update(offers)
            .set({ status: "CANCELLED", respondedAt: now, updatedAt: now })
            .where(eq(offers.id, offer.id))
            .run();
          ledger.post({
            type: "OFFER_HOLD_RELEASE",
            referenceType: "OFFER",
            referenceId: offer.id,
            description: "Libération de la retenue d'offre annulée",
            createdBy: adminId,
            lines: [
              { account: userAmAvailable(targetId), amount: holdAm },
              { account: userAmHeld(targetId), amount: -holdAm },
            ],
          });
          notify(db, crypto, {
            userId: targetId,
            link: `/offres/${offer.id}`,
            now,
            content: offerRejectedNotification(listingTitle(db, offer.listingId), offer.amountAm),
          });
        }

        db.delete(sessions).where(eq(sessions.userId, targetId)).run();

        const updated = db
          .update(users)
          .set({ status: "SUSPENDED", updatedAt: now })
          .where(eq(users.id, targetId))
          .returning()
          .get() as UserRow;

        db.insert(auditLog)
          .values({
            id: crypto.randomUuid(),
            actorId: adminId,
            action: "USER_SUSPENDED",
            entityType: "USER",
            entityId: targetId,
            metadataJson: JSON.stringify({ reason: trimmedReason }),
            createdAt: now,
          })
          .run();

        return toUserSummary(updated);
      });
    },

    unsuspend(adminId, targetId) {
      return withTransaction(client, (db) => {
        requireAdminActor(db, adminId);
        const target = requireUser(db, targetId);
        if (target.status === "ACTIVE") {
          throw appError("CONFLICT");
        }
        const now = clock.now();

        const updated = db
          .update(users)
          .set({ status: "ACTIVE", updatedAt: now })
          .where(eq(users.id, targetId))
          .returning()
          .get() as UserRow;

        db.insert(auditLog)
          .values({
            id: crypto.randomUuid(),
            actorId: adminId,
            action: "USER_UNSUSPENDED",
            entityType: "USER",
            entityId: targetId,
            metadataJson: null,
            createdAt: now,
          })
          .run();

        return toUserSummary(updated);
      });
    },
  };
}
