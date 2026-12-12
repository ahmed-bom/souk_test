import { and, asc, desc, eq, inArray, or, type SQL, sql } from "drizzle-orm";
import { type DbClient, type SoukDb, withTransaction } from "../db/client.js";
import { listings, offers } from "../db/schema.js";
import { appError } from "../domain/errors.js";
import { FEE_AM, feeCreditAm } from "../domain/fees.js";
import type { LedgerAccountRef } from "../domain/ledger.js";
import {
  applyPaidOfferPriceDrop,
  canReceiveOffers,
  type ListingStatus,
} from "../domain/listing.js";
import {
  offerAcceptedNotification,
  offerCounteredNotification,
  offerReceivedNotification,
  offerRejectedNotification,
  offerWithdrawnNotification,
} from "../domain/notification.js";
import {
  COUNTER_TTL_MS,
  canAcceptBuyerOffer,
  canAcceptCounterOnListing,
  canCounterOnListing,
  canRejectBuyerOffer,
  decodeListingSnapshot,
  encodeListingSnapshot,
  OFFER_TTL_MS,
  type OfferKindLabel,
  type OfferListingSnapshot,
  type OfferStatusLabel,
  offerKindLabel,
  offerStatusLabel,
  storedOfferStatus,
  validateCounterAmount,
  validateOfferAmount,
} from "../domain/offer.js";
import type { Clock } from "../lib/clock.js";
import type { Crypto } from "../lib/crypto.js";
import { createLedgerService, InsufficientFundsError } from "./ledger.service.js";
import { notify } from "./notification.service.js";
import { cancelOtherPendingOffers, insertFundedOrder, type OrderDto } from "./order.service.js";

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

export type CreateOfferInput = {
  amountAm: number;
};

export type OfferCreateDto = {
  offer: {
    id: string;
    amount_am: number;
    shipping_am: number;
    fee_am: number;
    status: "pending";
    expires_at: number;
  };
  hold_am: number;
  total_if_accepted_am: number;
  savings_vs_ask_am: number;
};

export type OfferViewer = {
  id: string;
  role: "USER" | "ADMIN";
};

export type OfferListQuery = {
  role?: "buyer" | "seller" | "admin";
  status?: OfferStatusLabel;
  page: number;
  limit: number;
};

export type OfferListItem = {
  id: string;
  listing_id: string;
  listing_title: string;
  kind: OfferKindLabel;
  amount_am: number;
  shipping_am: number;
  fee_am: number;
  hold_am: number;
  status: OfferStatusLabel;
  expires_at: number;
  created_at: number;
  counter_offer_id: string | null;
};

export type OfferListPage = {
  data: OfferListItem[];
  page: number;
  limit: number;
  total: number;
};

export type OfferDetail = OfferListItem & {
  buyer_id: string;
  seller_id: string;
  parent_offer_id: string | null;
  responded_at: number | null;
  listing: OfferListingSnapshot;
};

export type OfferActionDto = {
  offer: OfferDetail;
  hold_released_am: number;
  credited_am: number;
};

export type OfferService = {
  create(buyerId: string, listingId: string, input: CreateOfferInput): OfferCreateDto;
  buyNow(buyerId: string, listingId: string): OrderDto;
  list(viewer: OfferViewer, query: OfferListQuery): OfferListPage;
  get(viewer: OfferViewer, offerId: string): OfferDetail;
  withdraw(buyerId: string, offerId: string): OfferActionDto;
  reject(sellerId: string, offerId: string): OfferActionDto;
  accept(sellerId: string, offerId: string): OrderDto;
  counter(sellerId: string, offerId: string, input: CreateOfferInput): OfferDetail;
  acceptCounter(buyerId: string, counterId: string): OrderDto;
  rejectCounter(buyerId: string, counterId: string): OfferActionDto;
};

export type CreateOfferServiceOptions = {
  client: DbClient;
  clock: Clock;
  crypto: Crypto;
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

type OfferRow = typeof offers.$inferSelect;

function toListItem(row: OfferRow, counterOfferId: string | null): OfferListItem {
  const snapshot = decodeListingSnapshot(row.listingSnapshotJson);
  return {
    id: row.id,
    listing_id: row.listingId,
    listing_title: snapshot.title,
    kind: offerKindLabel(row.kind),
    amount_am: row.amountAm,
    shipping_am: row.shippingAm,
    fee_am: row.feeAm,
    hold_am: row.amountAm + row.shippingAm,
    status: offerStatusLabel(row.status),
    expires_at: row.expiresAt,
    created_at: row.createdAt,
    counter_offer_id: counterOfferId,
  };
}

function counterOfferIdFor(db: SoukDb, row: OfferRow): string | null {
  if (row.kind !== "BUYER_OFFER") {
    return null;
  }
  const child = db
    .select({ id: offers.id })
    .from(offers)
    .where(and(eq(offers.parentOfferId, row.id), eq(offers.kind, "SELLER_COUNTER")))
    .orderBy(desc(offers.createdAt), desc(offers.id))
    .limit(1)
    .get();
  return child?.id ?? null;
}

function toDetail(db: SoukDb, row: OfferRow): OfferDetail {
  return {
    ...toListItem(row, counterOfferIdFor(db, row)),
    buyer_id: row.buyerId,
    seller_id: row.sellerId,
    parent_offer_id: row.parentOfferId,
    responded_at: row.respondedAt,
    listing: decodeListingSnapshot(row.listingSnapshotJson),
  };
}

export function createOfferService({
  client,
  clock,
  crypto,
}: CreateOfferServiceOptions): OfferService {
  const ledger = createLedgerService(client);

  function settleBuyerOffer(
    actorId: string,
    offerId: string,
    action: "withdraw" | "reject",
  ): OfferActionDto {
    const now = clock.now();

    return withTransaction(client, (db) => {
      const row = db.select().from(offers).where(eq(offers.id, offerId)).get();
      if (row === undefined) {
        throw appError("NOT_FOUND");
      }
      if (action === "withdraw" ? row.buyerId !== actorId : row.sellerId !== actorId) {
        throw appError("FORBIDDEN");
      }
      if (row.kind !== "BUYER_OFFER" || row.status !== "PENDING") {
        throw appError("CONFLICT");
      }
      if (action === "reject") {
        const listing = db
          .select({ status: listings.status, expiresAt: listings.expiresAt })
          .from(listings)
          .where(eq(listings.id, row.listingId))
          .get() as { status: string; expiresAt: number };
        if (!canRejectBuyerOffer(listing, now)) {
          throw appError("CONFLICT");
        }
      }

      const holdAm = row.amountAm + row.shippingAm;
      const creditAm = feeCreditAm(
        action === "withdraw" ? "BUYER_WITHDRAW_OFFER" : "SELLER_REJECT_OFFER",
      );

      const updated = db
        .update(offers)
        .set({
          status: action === "withdraw" ? "WITHDRAWN" : "REJECTED",
          respondedAt: now,
          updatedAt: now,
        })
        .where(eq(offers.id, row.id))
        .returning()
        .get() as OfferRow;

      ledger.post({
        type: "OFFER_HOLD_RELEASE",
        referenceType: "OFFER",
        referenceId: row.id,
        description:
          action === "withdraw"
            ? "Libération de la retenue d'offre retirée"
            : "Libération de la retenue d'offre refusée",
        createdBy: actorId,
        lines: [
          { account: userAmAvailable(row.buyerId), amount: holdAm },
          { account: userAmHeld(row.buyerId), amount: -holdAm },
        ],
      });
      ledger.post({
        type: "FEE_CREDIT",
        referenceType: "OFFER",
        referenceId: row.id,
        description:
          action === "withdraw"
            ? "Crédit de frais d'offre retirée"
            : "Crédit de frais d'offre refusée",
        createdBy: actorId,
        lines: [
          { account: PLATFORM_AM_REVENUE, amount: -creditAm },
          { account: userAmAvailable(row.buyerId), amount: creditAm },
        ],
      });

      const snapshotTitle = decodeListingSnapshot(row.listingSnapshotJson).title;
      if (action === "withdraw") {
        notify(db, crypto, {
          userId: row.sellerId,
          link: "/vendre/offres",
          now,
          content: offerWithdrawnNotification(snapshotTitle, row.amountAm),
        });
      } else {
        notify(db, crypto, {
          userId: row.buyerId,
          link: `/offres/${row.id}`,
          now,
          content: offerRejectedNotification(snapshotTitle, row.amountAm),
        });
      }

      return { offer: toDetail(db, updated), hold_released_am: holdAm, credited_am: creditAm };
    });
  }

  return {
    create(buyerId, listingId, input) {
      const now = clock.now();

      try {
        return withTransaction(client, (db) => {
          const listing = db.select().from(listings).where(eq(listings.id, listingId)).get();
          if (listing === undefined) {
            throw appError("NOT_FOUND");
          }
          if (listing.sellerId === buyerId) {
            throw appError("FORBIDDEN");
          }
          if (!canReceiveOffers(listing.status as ListingStatus) || listing.expiresAt <= now) {
            throw appError("CONFLICT");
          }

          validateOfferAmount({
            amountAm: input.amountAm,
            askAm: listing.askAm,
            minOfferAm: listing.minOfferAm,
          });

          const pending = db
            .select({ id: offers.id })
            .from(offers)
            .where(
              and(
                eq(offers.listingId, listing.id),
                eq(offers.buyerId, buyerId),
                eq(offers.kind, "BUYER_OFFER"),
                eq(offers.status, "PENDING"),
              ),
            )
            .limit(1)
            .get();
          if (pending !== undefined) {
            throw appError("DUPLICATE_OFFER");
          }

          const offerId = crypto.randomUuid();
          const feeAm = FEE_AM.offer;
          const shippingAm = listing.shippingAm;
          const holdAm = input.amountAm + shippingAm;
          const expiresAt = now + OFFER_TTL_MS;

          db.insert(offers)
            .values({
              id: offerId,
              listingId: listing.id,
              buyerId,
              sellerId: listing.sellerId,
              amountAm: input.amountAm,
              shippingAm,
              feeAm,
              kind: "BUYER_OFFER",
              parentOfferId: null,
              status: "PENDING",
              expiresAt,
              respondedAt: null,
              listingSnapshotJson: encodeListingSnapshot({
                listing_id: listing.id,
                seller_id: listing.sellerId,
                category_id: listing.categoryId,
                title: listing.title,
                description: listing.description,
                condition: listing.condition,
                city: listing.city,
                ask_am: listing.askAm,
                min_offer_am: listing.minOfferAm,
                shipping_am: listing.shippingAm,
                initial_ask_am: listing.initialAskAm,
                status: "ACTIVE",
                expires_at: listing.expiresAt,
              }),
              createdAt: now,
              updatedAt: now,
            })
            .run();

          ledger.post({
            type: "OFFER_FEE",
            referenceType: "OFFER",
            referenceId: offerId,
            description: "Frais d'offre",
            createdBy: buyerId,
            lines: [
              { account: userAmAvailable(buyerId), amount: -feeAm },
              { account: PLATFORM_AM_REVENUE, amount: feeAm },
            ],
          });
          ledger.post({
            type: "OFFER_HOLD",
            referenceType: "OFFER",
            referenceId: offerId,
            description: "Retenue d'offre",
            createdBy: buyerId,
            lines: [
              { account: userAmAvailable(buyerId), amount: -holdAm },
              { account: userAmHeld(buyerId), amount: holdAm },
            ],
          });

          const priceDrop = applyPaidOfferPriceDrop({
            askAm: listing.askAm,
            minOfferAm: listing.minOfferAm,
            initialAskAm: listing.initialAskAm,
            priceDropEnabled: listing.priceDropEnabled === 1,
            offerCount: listing.offerCount,
          });
          db.update(listings)
            .set({
              askAm: priceDrop.askAm,
              offerCount: priceDrop.offerCount,
              updatedAt: now,
            })
            .where(eq(listings.id, listing.id))
            .run();

          notify(db, crypto, {
            userId: listing.sellerId,
            link: "/vendre/offres",
            now,
            content: offerReceivedNotification(listing.title, input.amountAm),
          });

          const totalIfAcceptedAm = holdAm + feeAm;
          return {
            offer: {
              id: offerId,
              amount_am: input.amountAm,
              shipping_am: shippingAm,
              fee_am: feeAm,
              status: "pending",
              expires_at: expiresAt,
            },
            hold_am: holdAm,
            total_if_accepted_am: totalIfAcceptedAm,
            savings_vs_ask_am: listing.askAm + shippingAm + FEE_AM.buyNow - totalIfAcceptedAm,
          };
        });
      } catch (error) {
        if (error instanceof InsufficientFundsError) {
          throw appError("INSUFFICIENT_FUNDS");
        }
        throw error;
      }
    },

    buyNow(buyerId, listingId) {
      const now = clock.now();

      try {
        return withTransaction(client, (db) => {
          const listing = db.select().from(listings).where(eq(listings.id, listingId)).get();
          if (listing === undefined) {
            throw appError("NOT_FOUND");
          }
          if (listing.sellerId === buyerId) {
            throw appError("FORBIDDEN");
          }
          if (listing.status !== "ACTIVE" || listing.expiresAt <= now) {
            throw appError("CONFLICT");
          }

          // Release pending holds first so the buyer's own pending offer on this
          // listing can fund the purchase; the whole transaction rolls back on
          // insufficient funds.
          cancelOtherPendingOffers(client, crypto, listing.id, null, now, buyerId);

          const totalAm = listing.askAm + listing.shippingAm;
          const feeAm = FEE_AM.buyNow;
          ledger.post({
            type: "BUY_NOW_ESCROW",
            referenceType: "LISTING",
            referenceId: listing.id,
            description: "Achat immédiat : séquestre",
            createdBy: buyerId,
            lines: [
              { account: userAmAvailable(buyerId), amount: -(totalAm + feeAm) },
              { account: PLATFORM_AM_ESCROW, amount: totalAm },
              { account: PLATFORM_AM_REVENUE, amount: feeAm },
            ],
          });

          const order = insertFundedOrder(db, crypto, {
            listingId: listing.id,
            offerId: null,
            buyerId,
            sellerId: listing.sellerId,
            itemPriceAm: listing.askAm,
            shippingAm: listing.shippingAm,
            feeAm,
            actorId: buyerId,
            now,
          });

          db.update(listings)
            .set({ status: "SOLD", soldAt: now, updatedAt: now })
            .where(eq(listings.id, listing.id))
            .run();

          return order;
        });
      } catch (error) {
        if (error instanceof InsufficientFundsError) {
          throw appError("INSUFFICIENT_FUNDS");
        }
        throw error;
      }
    },

    list(viewer, query) {
      const conditions: SQL[] = [];
      if (query.role === "admin") {
        if (viewer.role !== "ADMIN") {
          throw appError("FORBIDDEN");
        }
      } else if (query.role === "buyer") {
        conditions.push(eq(offers.buyerId, viewer.id));
      } else if (query.role === "seller") {
        conditions.push(eq(offers.sellerId, viewer.id));
      } else if (viewer.role !== "ADMIN") {
        conditions.push(or(eq(offers.buyerId, viewer.id), eq(offers.sellerId, viewer.id)) as SQL);
      }
      if (query.status !== undefined) {
        conditions.push(eq(offers.status, storedOfferStatus(query.status)));
      }
      const where = conditions.length === 0 ? undefined : and(...conditions);

      // A count aggregate always returns exactly one row.
      const totalRow = client.db
        .select({ total: sql<number>`count(*)` })
        .from(offers)
        .where(where)
        .get() as { total: number };

      const rows = client.db
        .select()
        .from(offers)
        .where(where)
        .orderBy(desc(offers.createdAt), desc(offers.id))
        .limit(query.limit)
        .offset((query.page - 1) * query.limit)
        .all();

      const counterIds = new Map<string, string>();
      const counteredIds = rows
        .filter((row) => row.kind === "BUYER_OFFER" && row.status === "COUNTERED")
        .map((row) => row.id);
      if (counteredIds.length > 0) {
        const children = client.db
          .select({
            id: offers.id,
            parentOfferId: offers.parentOfferId,
            createdAt: offers.createdAt,
          })
          .from(offers)
          .where(
            and(inArray(offers.parentOfferId, counteredIds), eq(offers.kind, "SELLER_COUNTER")),
          )
          .orderBy(asc(offers.createdAt), asc(offers.id))
          .all();
        for (const child of children) {
          counterIds.set(child.parentOfferId as string, child.id);
        }
      }

      return {
        data: rows.map((row) => toListItem(row, counterIds.get(row.id) ?? null)),
        page: query.page,
        limit: query.limit,
        total: totalRow.total,
      };
    },

    get(viewer, offerId) {
      const row = client.db.select().from(offers).where(eq(offers.id, offerId)).get();
      if (row === undefined) {
        throw appError("NOT_FOUND");
      }
      if (viewer.role !== "ADMIN" && row.buyerId !== viewer.id && row.sellerId !== viewer.id) {
        throw appError("FORBIDDEN");
      }
      return toDetail(client.db, row);
    },

    counter(sellerId, offerId, input) {
      const now = clock.now();

      return withTransaction(client, (db) => {
        const parent = db.select().from(offers).where(eq(offers.id, offerId)).get();
        if (parent === undefined) {
          throw appError("NOT_FOUND");
        }
        if (parent.sellerId !== sellerId) {
          throw appError("FORBIDDEN");
        }
        if (parent.kind !== "BUYER_OFFER" || parent.status !== "PENDING") {
          throw appError("CONFLICT");
        }

        const listing = db
          .select()
          .from(listings)
          .where(eq(listings.id, parent.listingId))
          .get() as typeof listings.$inferSelect;
        if (!canCounterOnListing(listing, now)) {
          throw appError("CONFLICT");
        }

        validateCounterAmount({
          amountAm: input.amountAm,
          originalAmountAm: parent.amountAm,
          askAm: listing.askAm,
        });

        db.update(offers)
          .set({ status: "COUNTERED", respondedAt: now, updatedAt: now })
          .where(eq(offers.id, parent.id))
          .run();

        const counter = db
          .insert(offers)
          .values({
            id: crypto.randomUuid(),
            listingId: parent.listingId,
            buyerId: parent.buyerId,
            sellerId: parent.sellerId,
            amountAm: input.amountAm,
            shippingAm: parent.shippingAm,
            feeAm: 0,
            kind: "SELLER_COUNTER",
            parentOfferId: parent.id,
            status: "PENDING",
            expiresAt: now + COUNTER_TTL_MS,
            respondedAt: null,
            listingSnapshotJson: parent.listingSnapshotJson,
            createdAt: now,
            updatedAt: now,
          })
          .returning()
          .get() as OfferRow;

        notify(db, crypto, {
          userId: parent.buyerId,
          link: `/offres/${parent.id}`,
          now,
          content: offerCounteredNotification(listing.title, input.amountAm),
        });

        return toDetail(db, counter);
      });
    },

    accept(sellerId, offerId) {
      const now = clock.now();

      return withTransaction(client, (db) => {
        const offer = db.select().from(offers).where(eq(offers.id, offerId)).get();
        if (offer === undefined) {
          throw appError("NOT_FOUND");
        }
        if (offer.sellerId !== sellerId) {
          throw appError("FORBIDDEN");
        }
        if (offer.kind !== "BUYER_OFFER" || offer.status !== "PENDING") {
          throw appError("CONFLICT");
        }

        const listing = db
          .select()
          .from(listings)
          .where(eq(listings.id, offer.listingId))
          .get() as typeof listings.$inferSelect;
        if (!canAcceptBuyerOffer(listing, now)) {
          throw appError("CONFLICT");
        }

        const contractAm = Math.min(offer.amountAm, listing.askAm);
        const shippingAm = offer.shippingAm;
        const targetHoldAm = contractAm + shippingAm;
        const releaseAm = offer.amountAm + shippingAm - targetHoldAm;
        if (releaseAm > 0) {
          ledger.post({
            type: "OFFER_HOLD_DIFFERENCE",
            referenceType: "OFFER",
            referenceId: offer.id,
            description: "Libération du surplus de retenue d'offre acceptée",
            createdBy: sellerId,
            lines: [
              { account: userAmAvailable(offer.buyerId), amount: releaseAm },
              { account: userAmHeld(offer.buyerId), amount: -releaseAm },
            ],
          });
        }

        ledger.post({
          type: "OFFER_HOLD_TO_ESCROW",
          referenceType: "OFFER",
          referenceId: offer.id,
          description: "Retenue d'offre acceptée vers le séquestre",
          createdBy: sellerId,
          lines: [
            { account: userAmHeld(offer.buyerId), amount: -targetHoldAm },
            { account: PLATFORM_AM_ESCROW, amount: targetHoldAm },
          ],
        });

        const order = insertFundedOrder(db, crypto, {
          listingId: listing.id,
          offerId: offer.id,
          buyerId: offer.buyerId,
          sellerId: offer.sellerId,
          itemPriceAm: contractAm,
          shippingAm,
          feeAm: offer.feeAm,
          actorId: sellerId,
          now,
        });

        db.update(offers)
          .set({ status: "ACCEPTED", respondedAt: now, updatedAt: now })
          .where(eq(offers.id, offer.id))
          .run();
        db.update(listings)
          .set({ status: "SOLD", soldAt: now, updatedAt: now })
          .where(eq(listings.id, listing.id))
          .run();
        cancelOtherPendingOffers(client, crypto, listing.id, offer.id, now, sellerId);

        notify(db, crypto, {
          userId: offer.buyerId,
          link: `/offres/${offer.id}`,
          now,
          content: offerAcceptedNotification(listing.title, contractAm),
        });

        return order;
      });
    },

    acceptCounter(buyerId, counterId) {
      const now = clock.now();

      try {
        return withTransaction(client, (db) => {
          const counter = db.select().from(offers).where(eq(offers.id, counterId)).get();
          if (counter === undefined) {
            throw appError("NOT_FOUND");
          }
          if (counter.buyerId !== buyerId) {
            throw appError("FORBIDDEN");
          }
          if (
            counter.kind !== "SELLER_COUNTER" ||
            counter.status !== "PENDING" ||
            counter.expiresAt <= now
          ) {
            throw appError("CONFLICT");
          }

          const listing = db
            .select()
            .from(listings)
            .where(eq(listings.id, counter.listingId))
            .get() as typeof listings.$inferSelect;
          if (!canAcceptCounterOnListing(listing.status)) {
            throw appError("CONFLICT");
          }

          const parent = db
            .select()
            .from(offers)
            .where(eq(offers.id, counter.parentOfferId as string))
            .get() as OfferRow;

          const contractAm = Math.min(counter.amountAm, listing.askAm);
          const shippingAm = counter.shippingAm;
          const targetHoldAm = contractAm + shippingAm;
          const originalHoldAm = parent.amountAm + parent.shippingAm;
          const differenceAm = targetHoldAm - originalHoldAm;

          if (differenceAm > 0) {
            ledger.post({
              type: "OFFER_HOLD_DIFFERENCE",
              referenceType: "OFFER",
              referenceId: counter.id,
              description: "Complément de retenue de contre-offre",
              createdBy: buyerId,
              lines: [
                { account: userAmAvailable(buyerId), amount: -differenceAm },
                { account: userAmHeld(buyerId), amount: differenceAm },
              ],
            });
          } else if (differenceAm < 0) {
            const releaseAm = -differenceAm;
            ledger.post({
              type: "OFFER_HOLD_DIFFERENCE",
              referenceType: "OFFER",
              referenceId: counter.id,
              description: "Libération du surplus de retenue de contre-offre",
              createdBy: buyerId,
              lines: [
                { account: userAmAvailable(buyerId), amount: releaseAm },
                { account: userAmHeld(buyerId), amount: -releaseAm },
              ],
            });
          }

          ledger.post({
            type: "OFFER_HOLD_TO_ESCROW",
            referenceType: "OFFER",
            referenceId: counter.id,
            description: "Retenue de contre-offre vers le séquestre",
            createdBy: buyerId,
            lines: [
              { account: userAmHeld(buyerId), amount: -targetHoldAm },
              { account: PLATFORM_AM_ESCROW, amount: targetHoldAm },
            ],
          });

          const order = insertFundedOrder(db, crypto, {
            listingId: listing.id,
            offerId: counter.id,
            buyerId: counter.buyerId,
            sellerId: counter.sellerId,
            itemPriceAm: contractAm,
            shippingAm,
            feeAm: parent.feeAm,
            actorId: buyerId,
            now,
          });

          db.update(offers)
            .set({ status: "ACCEPTED", respondedAt: now, updatedAt: now })
            .where(eq(offers.id, counter.id))
            .run();
          db.update(listings)
            .set({ status: "SOLD", soldAt: now, updatedAt: now })
            .where(eq(listings.id, listing.id))
            .run();
          cancelOtherPendingOffers(client, crypto, listing.id, counter.id, now, buyerId);

          notify(db, crypto, {
            userId: counter.sellerId,
            link: "/vendre/offres",
            now,
            content: offerAcceptedNotification(listing.title, contractAm),
          });

          return order;
        });
      } catch (error) {
        if (error instanceof InsufficientFundsError) {
          throw appError("INSUFFICIENT_FUNDS");
        }
        throw error;
      }
    },

    rejectCounter(buyerId, counterId) {
      const now = clock.now();

      return withTransaction(client, (db) => {
        const counter = db.select().from(offers).where(eq(offers.id, counterId)).get();
        if (counter === undefined) {
          throw appError("NOT_FOUND");
        }
        if (counter.buyerId !== buyerId) {
          throw appError("FORBIDDEN");
        }
        if (
          counter.kind !== "SELLER_COUNTER" ||
          counter.status !== "PENDING" ||
          counter.expiresAt <= now
        ) {
          throw appError("CONFLICT");
        }

        const parent = db
          .select()
          .from(offers)
          .where(eq(offers.id, counter.parentOfferId as string))
          .get() as OfferRow;

        const holdAm = parent.amountAm + parent.shippingAm;
        const creditAm = feeCreditAm("BUYER_REJECT_COUNTER");

        const updated = db
          .update(offers)
          .set({ status: "REJECTED", respondedAt: now, updatedAt: now })
          .where(eq(offers.id, counter.id))
          .returning()
          .get() as OfferRow;

        ledger.post({
          type: "OFFER_HOLD_RELEASE",
          referenceType: "OFFER",
          referenceId: counter.id,
          description: "Libération de la retenue de contre-offre refusée",
          createdBy: buyerId,
          lines: [
            { account: userAmAvailable(counter.buyerId), amount: holdAm },
            { account: userAmHeld(counter.buyerId), amount: -holdAm },
          ],
        });
        ledger.post({
          type: "FEE_CREDIT",
          referenceType: "OFFER",
          referenceId: counter.id,
          description: "Crédit de frais de contre-offre refusée",
          createdBy: buyerId,
          lines: [
            { account: PLATFORM_AM_REVENUE, amount: -creditAm },
            { account: userAmAvailable(counter.buyerId), amount: creditAm },
          ],
        });

        notify(db, crypto, {
          userId: counter.sellerId,
          link: "/vendre/offres",
          now,
          content: offerRejectedNotification(
            decodeListingSnapshot(counter.listingSnapshotJson).title,
            counter.amountAm,
          ),
        });

        return {
          offer: toDetail(db, updated),
          hold_released_am: holdAm,
          credited_am: creditAm,
        };
      });
    },

    withdraw(buyerId, offerId) {
      return settleBuyerOffer(buyerId, offerId, "withdraw");
    },

    reject(sellerId, offerId) {
      return settleBuyerOffer(sellerId, offerId, "reject");
    },
  };
}
