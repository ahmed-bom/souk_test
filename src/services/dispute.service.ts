import { and, desc, eq, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { type DbClient, withTransaction } from "../db/client.js";
import { auditLog, disputes, listings, orders, users } from "../db/schema.js";
import {
  type DisputeReason,
  type DisputeResolution,
  type DisputeStatusLabel,
  disputeResolutionLabel,
  normalizeDisputeDescription,
  normalizeResolutionNote,
  resolvedDisputeStatus,
  storedDisputeResolution,
  storedDisputeStatus,
} from "../domain/dispute.js";
import { appError } from "../domain/errors.js";
import {
  disputeResolvedNotification,
  orderCompletedNotification,
  orderDisputedNotification,
} from "../domain/notification.js";
import type { Clock } from "../lib/clock.js";
import type { Crypto } from "../lib/crypto.js";
import { createLedgerService } from "./ledger.service.js";
import { notify } from "./notification.service.js";
import {
  createOrderService,
  listingTitle,
  type OrderDetail,
  postEscrowRefund,
  postEscrowRelease,
  postEscrowSplit,
} from "./order.service.js";

const RESOLUTION_ORDER_STATUS = {
  refund: "REFUNDED",
  release: "COMPLETED",
  split: "SPLIT",
} as const satisfies Record<DisputeResolution, string>;

export type DisputeViewer = {
  id: string;
  role: "USER" | "ADMIN";
};

export type DisputeListQuery = {
  status?: DisputeStatusLabel;
  role?: "buyer" | "seller";
  page: number;
  limit: number;
};

export type OpenDisputeInput = {
  reason: DisputeReason;
  description: string;
};

export type ResolveDisputeInput = {
  resolution: DisputeResolution;
  note: string;
};

export type DisputeOrderSummary = {
  id: string;
  listing_id: string;
  listing_title: string;
  buyer_id: string;
  seller_id: string;
  buyer_name: string;
  seller_name: string;
  item_price_am: number;
  shipping_am: number;
  total_am: number;
  fee_am: number;
  status: string;
  created_at: number;
  delivered_at: number | null;
  dispute_window_ends_at: number | null;
};

export type DisputeDto = {
  id: string;
  order_id: string;
  reason: string;
  description: string;
  status: string;
  resolution: string | null;
  resolution_note: string | null;
  opened_by: string;
  opened_at: number;
  resolved_by: string | null;
  resolved_by_name: string | null;
  resolved_at: number | null;
  order: DisputeOrderSummary;
};

export type DisputeListPage = {
  data: DisputeDto[];
  page: number;
  limit: number;
  total: number;
};

export type DisputeResolutionResult = {
  dispute: DisputeDto;
  order: OrderDetail;
};

export type DisputeService = {
  open(viewer: DisputeViewer, orderId: string, input: OpenDisputeInput): DisputeDto;
  list(viewer: DisputeViewer, query: DisputeListQuery): DisputeListPage;
  get(viewer: DisputeViewer, disputeId: string): DisputeDto;
  resolve(
    viewer: DisputeViewer,
    disputeId: string,
    input: ResolveDisputeInput,
  ): DisputeResolutionResult;
};

export type CreateDisputeServiceOptions = {
  client: DbClient;
  clock: Clock;
  crypto: Crypto;
};

type DisputeRow = typeof disputes.$inferSelect;
type OrderRow = typeof orders.$inferSelect;

type DisputeDetailRow = {
  dispute: DisputeRow;
  order: OrderRow;
  listingTitle: string;
  buyerName: string;
  sellerName: string;
  resolverName: string | null;
};

const disputeBuyer = alias(users, "dispute_order_buyer");
const disputeSeller = alias(users, "dispute_order_seller");
const disputeResolver = alias(users, "dispute_resolver");

const detailSelection = {
  dispute: disputes,
  order: orders,
  listingTitle: listings.title,
  buyerName: disputeBuyer.name,
  sellerName: disputeSeller.name,
  resolverName: disputeResolver.name,
};

function toDisputeDto(row: DisputeDetailRow): DisputeDto {
  return {
    id: row.dispute.id,
    order_id: row.dispute.orderId,
    reason: row.dispute.reason,
    description: row.dispute.description,
    status: row.dispute.status.toLowerCase(),
    resolution: disputeResolutionLabel(row.dispute.resolution),
    resolution_note: row.dispute.resolutionNote,
    opened_by: row.dispute.openedBy,
    opened_at: row.dispute.createdAt,
    resolved_by: row.dispute.resolvedBy,
    resolved_by_name: row.resolverName ?? null,
    resolved_at: row.dispute.resolvedAt,
    order: {
      id: row.order.id,
      listing_id: row.order.listingId,
      listing_title: row.listingTitle,
      buyer_id: row.order.buyerId,
      seller_id: row.order.sellerId,
      buyer_name: row.buyerName,
      seller_name: row.sellerName,
      item_price_am: row.order.itemPriceAm,
      shipping_am: row.order.shippingAm,
      total_am: row.order.totalAm,
      fee_am: row.order.feeAm,
      status: row.order.status.toLowerCase(),
      created_at: row.order.createdAt,
      delivered_at: row.order.deliveredAt,
      dispute_window_ends_at: row.order.disputeWindowEndsAt,
    },
  };
}

export function createDisputeService({
  client,
  clock,
  crypto,
}: CreateDisputeServiceOptions): DisputeService {
  const ledger = createLedgerService(client);
  const orderService = createOrderService({ client, clock, crypto });

  function detailQuery() {
    return client.db
      .select(detailSelection)
      .from(disputes)
      .innerJoin(orders, eq(orders.id, disputes.orderId))
      .innerJoin(listings, eq(listings.id, orders.listingId))
      .innerJoin(disputeBuyer, eq(disputeBuyer.id, orders.buyerId))
      .innerJoin(disputeSeller, eq(disputeSeller.id, orders.sellerId))
      .leftJoin(disputeResolver, eq(disputeResolver.id, disputes.resolvedBy));
  }

  function loadDetail(disputeId: string): DisputeDetailRow | undefined {
    return detailQuery().where(eq(disputes.id, disputeId)).get();
  }

  function requireDetail(disputeId: string): DisputeDto {
    const row = loadDetail(disputeId);
    if (row === undefined) {
      throw appError("NOT_FOUND");
    }
    return toDisputeDto(row);
  }

  return {
    open(viewer, orderId, input) {
      const now = clock.now();
      const reason = input.reason;
      const description = normalizeDisputeDescription(input.description);

      const disputeId = withTransaction(client, (db) => {
        const order = db
          .select({
            id: orders.id,
            buyerId: orders.buyerId,
            sellerId: orders.sellerId,
            listingId: orders.listingId,
            status: orders.status,
            disputeWindowEndsAt: orders.disputeWindowEndsAt,
          })
          .from(orders)
          .where(eq(orders.id, orderId))
          .get();
        if (order === undefined) {
          throw appError("NOT_FOUND");
        }
        if (order.buyerId !== viewer.id) {
          throw appError("FORBIDDEN");
        }

        const existing = db
          .select({ id: disputes.id })
          .from(disputes)
          .where(eq(disputes.orderId, orderId))
          .get();
        if (existing !== undefined) {
          throw appError("CONFLICT");
        }
        if (
          order.status !== "DELIVERED" ||
          order.disputeWindowEndsAt === null ||
          now >= order.disputeWindowEndsAt
        ) {
          throw appError("CONFLICT");
        }

        const id = crypto.randomUuid();
        db.insert(disputes)
          .values({
            id,
            orderId,
            openedBy: viewer.id,
            reason,
            description,
            status: "OPEN",
            createdAt: now,
          })
          .run();

        db.update(orders)
          .set({ status: "DISPUTED", updatedAt: now })
          .where(eq(orders.id, orderId))
          .run();

        db.insert(auditLog)
          .values({
            id: crypto.randomUuid(),
            actorId: viewer.id,
            action: "ORDER_DISPUTED",
            entityType: "ORDER",
            entityId: orderId,
            metadataJson: JSON.stringify({ reason }),
            createdAt: now,
          })
          .run();

        notify(db, crypto, {
          userId: order.sellerId,
          link: `/litiges/${id}`,
          now,
          content: orderDisputedNotification(listingTitle(db, order.listingId)),
        });

        return id;
      });

      return requireDetail(disputeId);
    },

    list(viewer, query) {
      const conditions: SQL[] = [];
      if (query.status !== undefined) {
        conditions.push(eq(disputes.status, storedDisputeStatus(query.status)));
      }
      if (viewer.role !== "ADMIN") {
        if (query.role === "buyer") {
          conditions.push(eq(orders.buyerId, viewer.id));
        } else if (query.role === "seller") {
          conditions.push(eq(orders.sellerId, viewer.id));
        } else {
          conditions.push(or(eq(orders.buyerId, viewer.id), eq(orders.sellerId, viewer.id)) as SQL);
        }
      }
      const where = conditions.length === 0 ? undefined : and(...conditions);

      const totalRow = client.db
        .select({ total: sql<number>`count(*)` })
        .from(disputes)
        .innerJoin(orders, eq(orders.id, disputes.orderId))
        .where(where)
        .get() as { total: number };

      const rows = detailQuery()
        .where(where)
        .orderBy(desc(disputes.createdAt), desc(disputes.id))
        .limit(query.limit)
        .offset((query.page - 1) * query.limit)
        .all();

      return {
        data: rows.map(toDisputeDto),
        page: query.page,
        limit: query.limit,
        total: totalRow.total,
      };
    },

    get(viewer, disputeId) {
      const row = loadDetail(disputeId);
      if (row === undefined) {
        throw appError("NOT_FOUND");
      }
      if (
        viewer.role !== "ADMIN" &&
        row.order.buyerId !== viewer.id &&
        row.order.sellerId !== viewer.id
      ) {
        throw appError("FORBIDDEN");
      }
      return toDisputeDto(row);
    },

    resolve(viewer, disputeId, input) {
      if (viewer.role !== "ADMIN") {
        throw appError("FORBIDDEN");
      }
      const now = clock.now();
      const resolution = input.resolution;
      const note = normalizeResolutionNote(input.note);

      const orderId = withTransaction(client, (db) => {
        const row = db
          .select({ dispute: disputes, order: orders })
          .from(disputes)
          .innerJoin(orders, eq(orders.id, disputes.orderId))
          .where(eq(disputes.id, disputeId))
          .get();
        if (row === undefined) {
          throw appError("NOT_FOUND");
        }
        if (row.dispute.status !== "OPEN" || row.order.status !== "DISPUTED") {
          throw appError("CONFLICT");
        }

        db.update(disputes)
          .set({
            status: storedDisputeStatus(resolvedDisputeStatus(resolution)),
            resolution: storedDisputeResolution(resolution),
            resolutionNote: note,
            resolvedBy: viewer.id,
            resolvedAt: now,
          })
          .where(eq(disputes.id, disputeId))
          .run();

        db.update(orders)
          .set({
            status: RESOLUTION_ORDER_STATUS[resolution],
            completedAt: resolution === "refund" ? null : now,
            updatedAt: now,
          })
          .where(eq(orders.id, row.order.id))
          .run();

        if (resolution === "refund") {
          postEscrowRefund(
            ledger,
            { id: row.order.id, buyerId: row.order.buyerId, totalAm: row.order.totalAm },
            viewer.id,
          );
        } else if (resolution === "release") {
          postEscrowRelease(
            ledger,
            { id: row.order.id, sellerId: row.order.sellerId, totalAm: row.order.totalAm },
            viewer.id,
          );
        } else {
          postEscrowSplit(
            ledger,
            {
              id: row.order.id,
              buyerId: row.order.buyerId,
              sellerId: row.order.sellerId,
              totalAm: row.order.totalAm,
            },
            viewer.id,
          );
        }

        db.insert(auditLog)
          .values({
            id: crypto.randomUuid(),
            actorId: viewer.id,
            action: "DISPUTE_RESOLVED",
            entityType: "ORDER",
            entityId: row.order.id,
            metadataJson: JSON.stringify({ resolution }),
            createdAt: now,
          })
          .run();

        const title = listingTitle(db, row.order.listingId);
        const resolved = disputeResolvedNotification(title, note);
        notify(db, crypto, {
          userId: row.order.buyerId,
          link: `/litiges/${disputeId}`,
          now,
          content: resolved,
        });
        notify(db, crypto, {
          userId: row.order.sellerId,
          link: `/litiges/${disputeId}`,
          now,
          content: resolved,
        });
        if (resolution === "release") {
          const completed = orderCompletedNotification(title, row.order.totalAm);
          notify(db, crypto, {
            userId: row.order.buyerId,
            link: `/commandes/${row.order.id}`,
            now,
            content: completed,
          });
          notify(db, crypto, {
            userId: row.order.sellerId,
            link: `/commandes/${row.order.id}`,
            now,
            content: completed,
          });
        }

        return row.order.id;
      });

      return {
        dispute: requireDetail(disputeId),
        order: orderService.get(viewer, orderId),
      };
    },
  };
}
