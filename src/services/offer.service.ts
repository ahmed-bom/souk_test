import { and, eq } from "drizzle-orm";
import { type DbClient, withTransaction } from "../db/client.js";
import { listings, offers } from "../db/schema.js";
import { appError } from "../domain/errors.js";
import { FEE_AM } from "../domain/fees.js";
import type { LedgerAccountRef } from "../domain/ledger.js";
import {
  applyPaidOfferPriceDrop,
  canReceiveOffers,
  type ListingStatus,
} from "../domain/listing.js";
import { encodeListingSnapshot, OFFER_TTL_MS, validateOfferAmount } from "../domain/offer.js";
import type { Clock } from "../lib/clock.js";
import type { Crypto } from "../lib/crypto.js";
import { createLedgerService, InsufficientFundsError } from "./ledger.service.js";

const PLATFORM_AM_REVENUE: LedgerAccountRef = {
  ownerType: "PLATFORM",
  ownerId: "PLATFORM",
  kind: "PLATFORM_AM_REVENUE",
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

export type OfferService = {
  create(buyerId: string, listingId: string, input: CreateOfferInput): OfferCreateDto;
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

export function createOfferService({
  client,
  clock,
  crypto,
}: CreateOfferServiceOptions): OfferService {
  const ledger = createLedgerService(client);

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
  };
}
