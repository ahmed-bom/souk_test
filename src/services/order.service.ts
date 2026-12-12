import path from "node:path";
import { and, asc, desc, eq, ne, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { Schema } from "effect";
import { type DbClient, type SoukDb, withTransaction } from "../db/client.js";
import {
  auditLog,
  disputes,
  listingImages,
  listings,
  offers,
  orders,
  reviews,
  users,
} from "../db/schema.js";
import { addBusinessDays } from "../domain/business-days.js";
import { splitEscrowAm } from "../domain/dispute.js";
import { appError } from "../domain/errors.js";
import { feeCreditAm } from "../domain/fees.js";
import type { LedgerAccountRef, LedgerService } from "../domain/ledger.js";
import {
  listingSoldNotification,
  offerRejectedNotification,
  orderCancelledNotification,
  orderDeliveredNotification,
  orderFundedNotification,
  orderShippedNotification,
} from "../domain/notification.js";
import {
  type OrderStatusLabel,
  orderEscrowAm,
  orderStatusLabel,
  storedOrderStatus,
} from "../domain/order.js";
import type { Clock } from "../lib/clock.js";
import type { Crypto } from "../lib/crypto.js";
import { createLedgerService } from "./ledger.service.js";
import { notify } from "./notification.service.js";

const SHIP_BY_BUSINESS_DAYS = 3;
const DAY_MS = 86_400_000;
const AUTO_CONFIRM_AFTER_MS = 14 * DAY_MS;
const DISPUTE_WINDOW_MS = 7 * DAY_MS;

const PLATFORM_AM_REVENUE: LedgerAccountRef = {
  ownerType: "PLATFORM",
  ownerId: "PLATFORM",
  kind: "PLATFORM_AM_REVENUE",
  currency: "AM",
};

const PLATFORM_AM_ESCROW: LedgerAccountRef = {
  ownerType: "PLATFORM",
  ownerId: "PLATFORM",
  kind: "PLATFORM_AM_ESCROW",
  currency: "AM",
};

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

/** Refund an order's whole escrow to the buyer; the platform keeps the fee. */
export function postEscrowRefund(
  ledger: LedgerService,
  order: { id: string; buyerId: string; totalAm: number },
  createdBy: string | null,
): void {
  ledger.post({
    type: "ESCROW_REFUND",
    referenceType: "ORDER",
    referenceId: order.id,
    description: "Remboursement du séquestre de la commande",
    ...(createdBy === null ? {} : { createdBy }),
    lines: [
      { account: PLATFORM_AM_ESCROW, amount: -order.totalAm },
      { account: userAmAvailable(order.buyerId), amount: order.totalAm },
    ],
  });
}

export type OrderDto = {
  id: string;
  listing_id: string;
  offer_id: string | null;
  buyer_id: string;
  seller_id: string;
  item_price_am: number;
  shipping_am: number;
  total_am: number;
  fee_am: number;
  status: string;
  ship_by_at: number;
  created_at: number;
};

export type OrderParty = {
  id: string;
  name: string;
  email: string;
};

export type OrderListItem = {
  id: string;
  listing_id: string;
  listing_title: string;
  offer_id: string | null;
  buyer_id: string;
  seller_id: string;
  buyer_name: string;
  seller_name: string;
  item_price_am: number;
  shipping_am: number;
  total_am: number;
  fee_am: number;
  status: OrderStatusLabel;
  ship_by_at: number;
  created_at: number;
};

export type OrderDisputeDto = {
  id: string;
  reason: string;
  description: string;
  status: string;
  resolution: string | null;
  resolution_note: string | null;
  opened_at: number;
  resolved_at: number | null;
};

export type OrderReviewDto = {
  id: string;
  rating: number;
  comment: string | null;
  created_at: number;
};

export type OrderTimelineEvent = {
  type: string;
  at: number;
  actor_id: string | null;
  metadata: Record<string, unknown>;
};

export type OrderDetail = OrderListItem & {
  listing_image_path: string | null;
  buyer: OrderParty;
  seller: OrderParty;
  escrow_am: number;
  carrier: string | null;
  tracking_number: string | null;
  shipped_at: number | null;
  delivered_at: number | null;
  auto_confirm_at: number | null;
  dispute_window_ends_at: number | null;
  completed_at: number | null;
  cancelled_at: number | null;
  cancel_reason: string | null;
  dispute: OrderDisputeDto | null;
  review: OrderReviewDto | null;
  timeline: OrderTimelineEvent[];
};

export type OrderListPage = {
  data: OrderListItem[];
  page: number;
  limit: number;
  total: number;
};

export type OrderViewer = {
  id: string;
  role: "USER" | "ADMIN";
};

export type OrderListQuery = {
  role?: "buyer" | "seller";
  status?: OrderStatusLabel;
  page: number;
  limit: number;
};

export type AdminOrderListQuery = {
  status?: OrderStatusLabel;
  q?: string;
  page: number;
  limit: number;
};

export type ShipOrderInput = {
  carrier: string;
  trackingNumber: string;
};

export type OrderService = {
  list(viewer: OrderViewer, query: OrderListQuery): OrderListPage;
  get(viewer: OrderViewer, orderId: string): OrderDetail;
  ship(viewer: OrderViewer, orderId: string, input: ShipOrderInput): OrderDetail;
  confirmDelivery(viewer: OrderViewer, orderId: string): OrderDetail;
  cancel(viewer: OrderViewer, orderId: string): OrderDetail;
  cancelAdmin(viewer: OrderViewer, orderId: string, reason: string): OrderDetail;
  listAdmin(viewer: OrderViewer, query: AdminOrderListQuery): OrderListPage;
};

type OrderRow = typeof orders.$inferSelect;

export function toOrderDto(row: OrderRow): OrderDto {
  return {
    id: row.id,
    listing_id: row.listingId,
    offer_id: row.offerId,
    buyer_id: row.buyerId,
    seller_id: row.sellerId,
    item_price_am: row.itemPriceAm,
    shipping_am: row.shippingAm,
    total_am: row.totalAm,
    fee_am: row.feeAm,
    status: row.status.toLowerCase(),
    ship_by_at: row.shipByAt,
    created_at: row.createdAt,
  };
}

export type FundedOrderInput = {
  listingId: string;
  offerId: string | null;
  buyerId: string;
  sellerId: string;
  itemPriceAm: number;
  shippingAm: number;
  feeAm: number;
  actorId: string;
  now: number;
};

/** The orders.listing_id foreign key guarantees the listing row exists. */
export function listingTitle(db: SoukDb, listingId: string): string {
  const row = db
    .select({ title: listings.title })
    .from(listings)
    .where(eq(listings.id, listingId))
    .get() as { title: string };
  return row.title;
}

/** Insert the single FUNDED order for an accepted offer, an accepted counter, or Buy Now. */
export function insertFundedOrder(db: SoukDb, crypto: Crypto, input: FundedOrderInput): OrderDto {
  const row = db
    .insert(orders)
    .values({
      id: crypto.randomUuid(),
      listingId: input.listingId,
      offerId: input.offerId,
      buyerId: input.buyerId,
      sellerId: input.sellerId,
      itemPriceAm: input.itemPriceAm,
      shippingAm: input.shippingAm,
      totalAm: input.itemPriceAm + input.shippingAm,
      feeAm: input.feeAm,
      status: "FUNDED",
      shipByAt: addBusinessDays(input.now, SHIP_BY_BUSINESS_DAYS),
      createdAt: input.now,
      updatedAt: input.now,
    })
    .returning()
    .get() as OrderRow;

  db.insert(auditLog)
    .values({
      id: crypto.randomUuid(),
      actorId: input.actorId,
      action: "ORDER_FUNDED",
      entityType: "ORDER",
      entityId: row.id,
      metadataJson: null,
      createdAt: input.now,
    })
    .run();

  const title = listingTitle(db, input.listingId);
  notify(db, crypto, {
    userId: input.sellerId,
    link: `/annonces/${input.listingId}`,
    now: input.now,
    content: listingSoldNotification(title),
  });
  const funded = orderFundedNotification(title, row.totalAm);
  notify(db, crypto, {
    userId: input.buyerId,
    link: `/commandes/${row.id}`,
    now: input.now,
    content: funded,
  });
  notify(db, crypto, {
    userId: input.sellerId,
    link: `/commandes/${row.id}`,
    now: input.now,
    content: funded,
  });

  return toOrderDto(row);
}

type PendingCancellation = {
  offerId: string;
  buyerId: string;
  amountAm: number;
  holdAm: number;
};

/**
 * Cancel every pending buyer offer and pending seller counter on a listing that
 * just sold. Each row releases its full hold and receives the 50% fee credit.
 * Seller counters release the original parent hold; the parent stays COUNTERED.
 * Pass `null` when no accepted row should be excluded (Buy Now).
 */
export function cancelOtherPendingOffers(
  client: DbClient,
  crypto: Crypto,
  listingId: string,
  exceptOfferId: string | null,
  now: number,
  actorId: string,
): number {
  const ledger = createLedgerService(client);
  const creditAm = feeCreditAm("OFFER_CANCELLED_BY_SALE");

  const buyerOfferConditions: SQL[] = [
    eq(offers.listingId, listingId),
    eq(offers.kind, "BUYER_OFFER"),
    eq(offers.status, "PENDING"),
  ];
  const counterConditions: SQL[] = [
    eq(offers.listingId, listingId),
    eq(offers.kind, "SELLER_COUNTER"),
    eq(offers.status, "PENDING"),
  ];
  if (exceptOfferId !== null) {
    buyerOfferConditions.push(ne(offers.id, exceptOfferId));
    counterConditions.push(ne(offers.id, exceptOfferId));
  }

  const buyerOffers = client.db
    .select()
    .from(offers)
    .where(and(...buyerOfferConditions))
    .all();
  const counters = client.db
    .select()
    .from(offers)
    .where(and(...counterConditions))
    .all();

  const cancellations: PendingCancellation[] = buyerOffers.map((offer) => ({
    offerId: offer.id,
    buyerId: offer.buyerId,
    amountAm: offer.amountAm,
    holdAm: offer.amountAm + offer.shippingAm,
  }));
  for (const counter of counters) {
    // The offers CHECK guarantees a counter has a parent, and the foreign key
    // guarantees the parent row exists.
    const parent = client.db
      .select({ amountAm: offers.amountAm, shippingAm: offers.shippingAm })
      .from(offers)
      .where(eq(offers.id, counter.parentOfferId as string))
      .get() as { amountAm: number; shippingAm: number };
    cancellations.push({
      offerId: counter.id,
      buyerId: counter.buyerId,
      amountAm: parent.amountAm,
      holdAm: parent.amountAm + parent.shippingAm,
    });
  }

  const title = listingTitle(client.db, listingId);
  for (const cancellation of cancellations) {
    client.db
      .update(offers)
      .set({ status: "CANCELLED", respondedAt: now, updatedAt: now })
      .where(eq(offers.id, cancellation.offerId))
      .run();
    ledger.post({
      type: "OFFER_HOLD_RELEASE",
      referenceType: "OFFER",
      referenceId: cancellation.offerId,
      description: "Libération de la retenue d'offre annulée",
      createdBy: actorId,
      lines: [
        { account: userAmAvailable(cancellation.buyerId), amount: cancellation.holdAm },
        { account: userAmHeld(cancellation.buyerId), amount: -cancellation.holdAm },
      ],
    });
    ledger.post({
      type: "FEE_CREDIT",
      referenceType: "OFFER",
      referenceId: cancellation.offerId,
      description: "Crédit de frais d'offre annulée",
      createdBy: actorId,
      lines: [
        { account: PLATFORM_AM_REVENUE, amount: -creditAm },
        { account: userAmAvailable(cancellation.buyerId), amount: creditAm },
      ],
    });
    notify(client.db, crypto, {
      userId: cancellation.buyerId,
      link: `/offres/${cancellation.offerId}`,
      now,
      content: offerRejectedNotification(title, cancellation.amountAm),
    });
  }

  return cancellations.length;
}

const buyerUser = alias(users, "order_buyer");
const sellerUser = alias(users, "order_seller");

const AuditMetadataSchema = Schema.JsonObject;

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

function decodeAuditMetadata(json: string | null): Record<string, unknown> {
  if (json === null) {
    return {};
  }
  return Schema.decodeUnknownSync(AuditMetadataSchema)(JSON.parse(json));
}

type OrderListRow = {
  order: OrderRow;
  listingTitle: string;
  buyer: OrderParty;
  seller: OrderParty;
};

function toListItem(row: OrderListRow): OrderListItem {
  return {
    id: row.order.id,
    listing_id: row.order.listingId,
    listing_title: row.listingTitle,
    offer_id: row.order.offerId,
    buyer_id: row.order.buyerId,
    seller_id: row.order.sellerId,
    buyer_name: row.buyer.name,
    seller_name: row.seller.name,
    item_price_am: row.order.itemPriceAm,
    shipping_am: row.order.shippingAm,
    total_am: row.order.totalAm,
    fee_am: row.order.feeAm,
    status: orderStatusLabel(row.order.status),
    ship_by_at: row.order.shipByAt,
    created_at: row.order.createdAt,
  };
}

function toDisputeDto(row: typeof disputes.$inferSelect): OrderDisputeDto {
  return {
    id: row.id,
    reason: row.reason,
    description: row.description,
    status: row.status.toLowerCase(),
    resolution: row.resolution === null ? null : row.resolution.toLowerCase(),
    resolution_note: row.resolutionNote,
    opened_at: row.createdAt,
    resolved_at: row.resolvedAt,
  };
}

function toReviewDto(row: typeof reviews.$inferSelect): OrderReviewDto {
  return {
    id: row.id,
    rating: row.rating,
    comment: row.comment,
    created_at: row.createdAt,
  };
}

export function createOrderService({
  client,
  clock,
  crypto,
}: {
  client: DbClient;
  clock: Clock;
  crypto: Crypto;
}): OrderService {
  const ledger = createLedgerService(client);

  function listPage(conditions: SQL[], page: number, limit: number): OrderListPage {
    const where = conditions.length === 0 ? undefined : and(...conditions);

    const totalRow = client.db
      .select({ total: sql<number>`count(*)` })
      .from(orders)
      .innerJoin(listings, eq(listings.id, orders.listingId))
      .innerJoin(buyerUser, eq(buyerUser.id, orders.buyerId))
      .innerJoin(sellerUser, eq(sellerUser.id, orders.sellerId))
      .where(where)
      .get() as { total: number };

    const rows = client.db
      .select({
        order: orders,
        listingTitle: listings.title,
        buyer: { id: buyerUser.id, name: buyerUser.name, email: buyerUser.email },
        seller: { id: sellerUser.id, name: sellerUser.name, email: sellerUser.email },
      })
      .from(orders)
      .innerJoin(listings, eq(listings.id, orders.listingId))
      .innerJoin(buyerUser, eq(buyerUser.id, orders.buyerId))
      .innerJoin(sellerUser, eq(sellerUser.id, orders.sellerId))
      .where(where)
      .orderBy(desc(orders.createdAt), desc(orders.id))
      .limit(limit)
      .offset((page - 1) * limit)
      .all();

    return { data: rows.map(toListItem), page, limit, total: totalRow.total };
  }

  function loadOrderRow(orderId: string): OrderListRow | undefined {
    return client.db
      .select({
        order: orders,
        listingTitle: listings.title,
        buyer: { id: buyerUser.id, name: buyerUser.name, email: buyerUser.email },
        seller: { id: sellerUser.id, name: sellerUser.name, email: sellerUser.email },
      })
      .from(orders)
      .innerJoin(listings, eq(listings.id, orders.listingId))
      .innerJoin(buyerUser, eq(buyerUser.id, orders.buyerId))
      .innerJoin(sellerUser, eq(sellerUser.id, orders.sellerId))
      .where(eq(orders.id, orderId))
      .get();
  }

  function listingImagePath(listingId: string): string | null {
    const image = client.db
      .select({ path: listingImages.path })
      .from(listingImages)
      .where(eq(listingImages.listingId, listingId))
      .orderBy(asc(listingImages.sortOrder), asc(listingImages.id))
      .limit(1)
      .get();
    return image === undefined ? null : `/media/listings/${path.posix.basename(image.path)}`;
  }

  function timeline(orderId: string): OrderTimelineEvent[] {
    return client.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entityType, "ORDER"), eq(auditLog.entityId, orderId)))
      .orderBy(asc(auditLog.createdAt), asc(auditLog.id))
      .all()
      .map((event) => ({
        type: event.action,
        at: event.createdAt,
        actor_id: event.actorId,
        metadata: decodeAuditMetadata(event.metadataJson),
      }));
  }

  function detailFromRow(row: OrderListRow): OrderDetail {
    const orderId = row.order.id;
    const disputeRow = client.db.select().from(disputes).where(eq(disputes.orderId, orderId)).get();
    const reviewRow = client.db.select().from(reviews).where(eq(reviews.orderId, orderId)).get();

    return {
      ...toListItem(row),
      listing_image_path: listingImagePath(row.order.listingId),
      buyer: row.buyer,
      seller: row.seller,
      escrow_am: orderEscrowAm(row.order.status, row.order.totalAm),
      carrier: row.order.carrier,
      tracking_number: row.order.trackingNumber,
      shipped_at: row.order.shippedAt,
      delivered_at: row.order.deliveredAt,
      auto_confirm_at: row.order.autoConfirmAt,
      dispute_window_ends_at: row.order.disputeWindowEndsAt,
      completed_at: row.order.completedAt,
      cancelled_at: row.order.cancelledAt,
      cancel_reason: row.order.cancelReason,
      dispute: disputeRow === undefined ? null : toDisputeDto(disputeRow),
      review: reviewRow === undefined ? null : toReviewDto(reviewRow),
      timeline: timeline(orderId),
    };
  }

  function detail(orderId: string): OrderDetail {
    const row = loadOrderRow(orderId);
    if (row === undefined) {
      throw appError("NOT_FOUND");
    }
    return detailFromRow(row);
  }

  return {
    list(viewer, query) {
      const conditions: SQL[] = [];
      if (query.role === "buyer") {
        conditions.push(eq(orders.buyerId, viewer.id));
      } else if (query.role === "seller") {
        conditions.push(eq(orders.sellerId, viewer.id));
      } else {
        conditions.push(or(eq(orders.buyerId, viewer.id), eq(orders.sellerId, viewer.id)) as SQL);
      }
      if (query.status !== undefined) {
        conditions.push(eq(orders.status, storedOrderStatus(query.status)));
      }
      return listPage(conditions, query.page, query.limit);
    },

    get(viewer, orderId) {
      const row = loadOrderRow(orderId);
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
      return detailFromRow(row);
    },

    ship(viewer, orderId, input) {
      const now = clock.now();
      withTransaction(client, (db) => {
        const row = db
          .select({
            sellerId: orders.sellerId,
            buyerId: orders.buyerId,
            listingId: orders.listingId,
            status: orders.status,
            shipByAt: orders.shipByAt,
          })
          .from(orders)
          .where(eq(orders.id, orderId))
          .get();
        if (row === undefined) {
          throw appError("NOT_FOUND");
        }
        if (row.sellerId !== viewer.id) {
          throw appError("FORBIDDEN");
        }
        if (row.status !== "FUNDED" || now >= row.shipByAt) {
          throw appError("CONFLICT");
        }

        db.update(orders)
          .set({
            status: "SHIPPED",
            carrier: input.carrier,
            trackingNumber: input.trackingNumber,
            shippedAt: now,
            autoConfirmAt: now + AUTO_CONFIRM_AFTER_MS,
            updatedAt: now,
          })
          .where(eq(orders.id, orderId))
          .run();

        db.insert(auditLog)
          .values({
            id: crypto.randomUuid(),
            actorId: viewer.id,
            action: "ORDER_SHIPPED",
            entityType: "ORDER",
            entityId: orderId,
            metadataJson: null,
            createdAt: now,
          })
          .run();

        notify(db, crypto, {
          userId: row.buyerId,
          link: `/commandes/${orderId}`,
          now,
          content: orderShippedNotification(listingTitle(db, row.listingId), input.carrier),
        });
      });

      return detail(orderId);
    },

    confirmDelivery(viewer, orderId) {
      const now = clock.now();
      withTransaction(client, (db) => {
        const row = db
          .select({
            buyerId: orders.buyerId,
            sellerId: orders.sellerId,
            listingId: orders.listingId,
            status: orders.status,
          })
          .from(orders)
          .where(eq(orders.id, orderId))
          .get();
        if (row === undefined) {
          throw appError("NOT_FOUND");
        }
        if (row.buyerId !== viewer.id) {
          throw appError("FORBIDDEN");
        }
        if (row.status !== "SHIPPED") {
          throw appError("CONFLICT");
        }

        db.update(orders)
          .set({
            status: "DELIVERED",
            deliveredAt: now,
            disputeWindowEndsAt: now + DISPUTE_WINDOW_MS,
            updatedAt: now,
          })
          .where(eq(orders.id, orderId))
          .run();

        db.insert(auditLog)
          .values({
            id: crypto.randomUuid(),
            actorId: viewer.id,
            action: "ORDER_DELIVERED",
            entityType: "ORDER",
            entityId: orderId,
            metadataJson: null,
            createdAt: now,
          })
          .run();

        notify(db, crypto, {
          userId: row.sellerId,
          link: `/commandes/${orderId}`,
          now,
          content: orderDeliveredNotification(listingTitle(db, row.listingId)),
        });
      });

      return detail(orderId);
    },

    cancel(viewer, orderId) {
      const now = clock.now();
      withTransaction(client, (db) => {
        const row = db
          .select({
            buyerId: orders.buyerId,
            sellerId: orders.sellerId,
            listingId: orders.listingId,
            totalAm: orders.totalAm,
            status: orders.status,
          })
          .from(orders)
          .where(eq(orders.id, orderId))
          .get();
        if (row === undefined) {
          throw appError("NOT_FOUND");
        }
        if (row.buyerId !== viewer.id) {
          throw appError("FORBIDDEN");
        }
        if (row.status !== "FUNDED") {
          throw appError("CONFLICT");
        }

        db.update(orders)
          .set({
            status: "CANCELLED",
            cancelledAt: now,
            cancelReason: "BUYER_CANCELLED",
            updatedAt: now,
          })
          .where(eq(orders.id, orderId))
          .run();

        postEscrowRefund(
          ledger,
          { id: orderId, buyerId: row.buyerId, totalAm: row.totalAm },
          viewer.id,
        );

        db.insert(auditLog)
          .values({
            id: crypto.randomUuid(),
            actorId: viewer.id,
            action: "ORDER_CANCELLED",
            entityType: "ORDER",
            entityId: orderId,
            metadataJson: null,
            createdAt: now,
          })
          .run();

        notify(db, crypto, {
          userId: row.sellerId,
          link: `/commandes/${orderId}`,
          now,
          content: orderCancelledNotification(listingTitle(db, row.listingId), row.totalAm),
        });
      });

      return detail(orderId);
    },

    cancelAdmin(viewer, orderId, reason) {
      if (viewer.role !== "ADMIN") {
        throw appError("FORBIDDEN");
      }
      const now = clock.now();
      withTransaction(client, (db) => {
        const row = db
          .select({
            buyerId: orders.buyerId,
            sellerId: orders.sellerId,
            listingId: orders.listingId,
            totalAm: orders.totalAm,
            status: orders.status,
          })
          .from(orders)
          .where(eq(orders.id, orderId))
          .get();
        if (row === undefined) {
          throw appError("NOT_FOUND");
        }
        if (row.status !== "FUNDED") {
          throw appError("CONFLICT");
        }

        db.update(orders)
          .set({
            status: "CANCELLED",
            cancelledAt: now,
            cancelReason: reason,
            updatedAt: now,
          })
          .where(eq(orders.id, orderId))
          .run();

        postEscrowRefund(
          ledger,
          { id: orderId, buyerId: row.buyerId, totalAm: row.totalAm },
          viewer.id,
        );

        db.insert(auditLog)
          .values({
            id: crypto.randomUuid(),
            actorId: viewer.id,
            action: "ORDER_ADMIN_CANCELLED",
            entityType: "ORDER",
            entityId: orderId,
            metadataJson: JSON.stringify({ reason }),
            createdAt: now,
          })
          .run();

        const cancelled = orderCancelledNotification(listingTitle(db, row.listingId), row.totalAm);
        notify(db, crypto, {
          userId: row.buyerId,
          link: `/commandes/${orderId}`,
          now,
          content: cancelled,
        });
        notify(db, crypto, {
          userId: row.sellerId,
          link: `/commandes/${orderId}`,
          now,
          content: cancelled,
        });
      });

      return detail(orderId);
    },

    listAdmin(viewer, query) {
      if (viewer.role !== "ADMIN") {
        throw appError("FORBIDDEN");
      }

      const conditions: SQL[] = [];
      if (query.status !== undefined) {
        conditions.push(eq(orders.status, storedOrderStatus(query.status)));
      }
      const q = query.q?.trim();
      if (q !== undefined && q !== "") {
        const pattern = `%${escapeLike(q)}%`;
        conditions.push(
          sql`(${orders.id} LIKE ${pattern} ESCAPE '\\' OR ${listings.title} LIKE ${pattern} ESCAPE '\\' OR ${buyerUser.name} LIKE ${pattern} ESCAPE '\\' OR ${buyerUser.email} LIKE ${pattern} ESCAPE '\\' OR ${sellerUser.name} LIKE ${pattern} ESCAPE '\\' OR ${sellerUser.email} LIKE ${pattern} ESCAPE '\\')`,
        );
      }
      return listPage(conditions, query.page, query.limit);
    },
  };
}

/** Release an order's whole escrow to the seller; the platform keeps the fee. */
export function postEscrowRelease(
  ledger: LedgerService,
  order: { id: string; sellerId: string; totalAm: number },
  createdBy?: string | null,
): void {
  ledger.post({
    type: "ESCROW_RELEASE",
    referenceType: "ORDER",
    referenceId: order.id,
    description: "Versement du séquestre au vendeur",
    ...(createdBy === undefined || createdBy === null ? {} : { createdBy }),
    lines: [
      { account: PLATFORM_AM_ESCROW, amount: -order.totalAm },
      { account: userAmAvailable(order.sellerId), amount: order.totalAm },
    ],
  });
}

/** Split an order's escrow: buyer floor half, seller remainder; the platform keeps the fee. */
export function postEscrowSplit(
  ledger: LedgerService,
  order: { id: string; buyerId: string; sellerId: string; totalAm: number },
  createdBy?: string | null,
): void {
  const { buyerAm, sellerAm } = splitEscrowAm(order.totalAm);
  ledger.post({
    type: "ESCROW_SPLIT",
    referenceType: "ORDER",
    referenceId: order.id,
    description: "Partage du séquestre de la commande",
    ...(createdBy === undefined || createdBy === null ? {} : { createdBy }),
    lines: [
      { account: PLATFORM_AM_ESCROW, amount: -order.totalAm },
      { account: userAmAvailable(order.buyerId), amount: buyerAm },
      { account: userAmAvailable(order.sellerId), amount: sellerAm },
    ],
  });
}
