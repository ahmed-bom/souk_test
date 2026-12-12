import { and, eq, inArray, lte, notExists } from "drizzle-orm";
import { type DbClient, type SoukDb, withTransaction } from "../db/client.js";
import { auditLog, disputes, listings, offers, orders } from "../db/schema.js";
import { feeCreditAm } from "../domain/fees.js";
import type { LedgerAccountRef } from "../domain/ledger.js";
import {
  listingExpiredNotification,
  offerExpiredNotification,
  orderCancelledNotification,
  orderCompletedNotification,
  orderDeliveredNotification,
} from "../domain/notification.js";
import { decodeListingSnapshot } from "../domain/offer.js";
import type { Clock } from "../lib/clock.js";
import { type Crypto, createCrypto } from "../lib/crypto.js";
import { createLedgerService } from "./ledger.service.js";
import { notify } from "./notification.service.js";
import { listingTitle, postEscrowRefund, postEscrowRelease } from "./order.service.js";

const DAY_MS = 86_400_000;
const EXPIRED_LISTING_STATUSES = ["ACTIVE", "PAUSED"] as const;

const PLATFORM_AM_REVENUE: LedgerAccountRef = {
  ownerType: "PLATFORM",
  ownerId: "PLATFORM",
  kind: "PLATFORM_AM_REVENUE",
  currency: "AM",
};

export type SweepTask = (db: SoukDb, now: number) => number;

export type SweepResult = {
  sweptAt: number;
  processed: number;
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

export function createListingSweepTasks(
  client: DbClient,
  crypto: Crypto = createCrypto(),
): SweepTask[] {
  const ledger = createLedgerService(client);

  function expireOffer(offerId: string, buyerId: string, holdAm: number, creditAm: number): void {
    ledger.post({
      type: "OFFER_HOLD_RELEASE",
      referenceType: "OFFER",
      referenceId: offerId,
      description: "Libération de la retenue d'offre expirée",
      lines: [
        { account: userAmAvailable(buyerId), amount: holdAm },
        { account: userAmHeld(buyerId), amount: -holdAm },
      ],
    });
    ledger.post({
      type: "FEE_CREDIT",
      referenceType: "OFFER",
      referenceId: offerId,
      description: "Crédit de frais d'offre expirée",
      lines: [
        { account: PLATFORM_AM_REVENUE, amount: -creditAm },
        { account: userAmAvailable(buyerId), amount: creditAm },
      ],
    });
  }

  function expireListings(db: SoukDb, now: number): number {
    const expired = db
      .select({
        id: listings.id,
        sellerId: listings.sellerId,
        title: listings.title,
        expiresAt: listings.expiresAt,
      })
      .from(listings)
      .where(and(inArray(listings.status, EXPIRED_LISTING_STATUSES), lte(listings.expiresAt, now)))
      .all();

    let processed = 0;
    for (const listing of expired) {
      db.update(listings)
        .set({ status: "EXPIRED", updatedAt: now })
        .where(eq(listings.id, listing.id))
        .run();
      notify(db, crypto, {
        userId: listing.sellerId,
        link: "/vendre/annonces",
        now,
        content: listingExpiredNotification(listing.title),
      });
      processed += 1;

      const graceDeadline = listing.expiresAt + DAY_MS;
      const pendingOffers = db
        .select({ id: offers.id, expiresAt: offers.expiresAt })
        .from(offers)
        .where(
          and(
            eq(offers.listingId, listing.id),
            eq(offers.kind, "BUYER_OFFER"),
            eq(offers.status, "PENDING"),
          ),
        )
        .all();

      for (const offer of pendingOffers) {
        const clamped = Math.min(offer.expiresAt, graceDeadline);
        if (clamped === offer.expiresAt) {
          continue;
        }
        db.update(offers).set({ expiresAt: clamped }).where(eq(offers.id, offer.id)).run();
        processed += 1;
      }
    }

    return processed;
  }

  function expireOffers(db: SoukDb, now: number): number {
    let processed = 0;

    const buyerOffers = db
      .select()
      .from(offers)
      .where(
        and(
          eq(offers.kind, "BUYER_OFFER"),
          eq(offers.status, "PENDING"),
          lte(offers.expiresAt, now),
        ),
      )
      .all();

    for (const offer of buyerOffers) {
      db.update(offers)
        .set({ status: "EXPIRED", respondedAt: now, updatedAt: now })
        .where(eq(offers.id, offer.id))
        .run();
      expireOffer(
        offer.id,
        offer.buyerId,
        offer.amountAm + offer.shippingAm,
        feeCreditAm("OFFER_EXPIRED"),
      );
      notify(db, crypto, {
        userId: offer.buyerId,
        link: `/offres/${offer.id}`,
        now,
        content: offerExpiredNotification(
          decodeListingSnapshot(offer.listingSnapshotJson).title,
          offer.amountAm,
        ),
      });
      processed += 1;
    }

    const sellerCounters = db
      .select()
      .from(offers)
      .where(
        and(
          eq(offers.kind, "SELLER_COUNTER"),
          eq(offers.status, "PENDING"),
          lte(offers.expiresAt, now),
        ),
      )
      .all();

    for (const counter of sellerCounters) {
      // The offers CHECK guarantees a counter has a parent, and the foreign key
      // guarantees the parent row exists.
      const parent = db
        .select({ amountAm: offers.amountAm, shippingAm: offers.shippingAm })
        .from(offers)
        .where(eq(offers.id, counter.parentOfferId as string))
        .get() as { amountAm: number; shippingAm: number };

      db.update(offers)
        .set({ status: "EXPIRED", respondedAt: now, updatedAt: now })
        .where(eq(offers.id, counter.id))
        .run();
      expireOffer(
        counter.id,
        counter.buyerId,
        parent.amountAm + parent.shippingAm,
        feeCreditAm("BUYER_REJECT_COUNTER"),
      );
      notify(db, crypto, {
        userId: counter.buyerId,
        link: `/offres/${counter.id}`,
        now,
        content: offerExpiredNotification(
          decodeListingSnapshot(counter.listingSnapshotJson).title,
          counter.amountAm,
        ),
      });
      processed += 1;
    }

    return processed;
  }

  return [expireListings, expireOffers];
}

export function createOrderSweepTasks(client: DbClient, crypto: Crypto): SweepTask[] {
  const ledger = createLedgerService(client);

  function autoCancelUnshippedOrders(db: SoukDb, now: number): number {
    const due = db
      .select({
        id: orders.id,
        buyerId: orders.buyerId,
        listingId: orders.listingId,
        totalAm: orders.totalAm,
        shipByAt: orders.shipByAt,
      })
      .from(orders)
      .where(and(eq(orders.status, "FUNDED"), lte(orders.shipByAt, now)))
      .all();

    let processed = 0;
    for (const order of due) {
      db.update(orders)
        .set({
          status: "CANCELLED",
          cancelledAt: order.shipByAt,
          cancelReason: "SHIP_DEADLINE_MISSED",
          updatedAt: now,
        })
        .where(eq(orders.id, order.id))
        .run();
      postEscrowRefund(
        ledger,
        { id: order.id, buyerId: order.buyerId, totalAm: order.totalAm },
        null,
      );
      db.insert(auditLog)
        .values({
          id: crypto.randomUuid(),
          actorId: null,
          action: "ORDER_AUTO_CANCELLED",
          entityType: "ORDER",
          entityId: order.id,
          metadataJson: null,
          createdAt: now,
        })
        .run();
      notify(db, crypto, {
        userId: order.buyerId,
        link: `/commandes/${order.id}`,
        now,
        content: orderCancelledNotification(listingTitle(db, order.listingId), order.totalAm),
      });
      processed += 1;
    }

    return processed;
  }

  function autoConfirmOrders(db: SoukDb, now: number): number {
    const due = db
      .select({
        id: orders.id,
        sellerId: orders.sellerId,
        listingId: orders.listingId,
        autoConfirmAt: orders.autoConfirmAt,
      })
      .from(orders)
      .where(and(eq(orders.status, "SHIPPED"), lte(orders.autoConfirmAt, now)))
      .all();

    let processed = 0;
    for (const order of due) {
      if (order.autoConfirmAt === null) {
        continue;
      }
      const deliveredAt = order.autoConfirmAt;
      db.update(orders)
        .set({
          status: "DELIVERED",
          deliveredAt,
          disputeWindowEndsAt: deliveredAt + 7 * DAY_MS,
          updatedAt: now,
        })
        .where(eq(orders.id, order.id))
        .run();
      db.insert(auditLog)
        .values({
          id: crypto.randomUuid(),
          actorId: null,
          action: "ORDER_AUTO_CONFIRMED",
          entityType: "ORDER",
          entityId: order.id,
          metadataJson: null,
          createdAt: now,
        })
        .run();
      notify(db, crypto, {
        userId: order.sellerId,
        link: `/commandes/${order.id}`,
        now,
        content: orderDeliveredNotification(listingTitle(db, order.listingId)),
      });
      processed += 1;
    }

    return processed;
  }

  function releaseEscrow(db: SoukDb, now: number): number {
    const due = db
      .select({
        id: orders.id,
        buyerId: orders.buyerId,
        sellerId: orders.sellerId,
        listingId: orders.listingId,
        totalAm: orders.totalAm,
        disputeWindowEndsAt: orders.disputeWindowEndsAt,
      })
      .from(orders)
      .where(
        and(
          eq(orders.status, "DELIVERED"),
          lte(orders.disputeWindowEndsAt, now),
          notExists(
            db
              .select({ id: disputes.id })
              .from(disputes)
              .where(and(eq(disputes.orderId, orders.id), eq(disputes.status, "OPEN"))),
          ),
        ),
      )
      .all();

    let processed = 0;
    for (const order of due) {
      if (order.disputeWindowEndsAt === null) {
        continue;
      }
      db.update(orders)
        .set({
          status: "COMPLETED",
          completedAt: order.disputeWindowEndsAt,
          updatedAt: now,
        })
        .where(eq(orders.id, order.id))
        .run();
      postEscrowRelease(ledger, order);
      db.insert(auditLog)
        .values({
          id: crypto.randomUuid(),
          actorId: null,
          action: "ORDER_COMPLETED",
          entityType: "ORDER",
          entityId: order.id,
          metadataJson: null,
          createdAt: now,
        })
        .run();
      const completed = orderCompletedNotification(
        listingTitle(db, order.listingId),
        order.totalAm,
      );
      notify(db, crypto, {
        userId: order.buyerId,
        link: `/commandes/${order.id}`,
        now,
        content: completed,
      });
      notify(db, crypto, {
        userId: order.sellerId,
        link: `/commandes/${order.id}`,
        now,
        content: completed,
      });
      processed += 1;
    }

    return processed;
  }

  return [autoCancelUnshippedOrders, autoConfirmOrders, releaseEscrow];
}

export function runSweep(
  client: DbClient,
  clock: Clock,
  tasks: readonly SweepTask[] = [],
): SweepResult {
  return withTransaction(client, (db) => {
    const sweptAt = clock.now();
    let processed = 0;

    for (const task of tasks) {
      processed += task(db, sweptAt);
    }

    return { sweptAt, processed };
  });
}
