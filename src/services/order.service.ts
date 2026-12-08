import { and, eq, ne, type SQL } from "drizzle-orm";
import type { DbClient, SoukDb } from "../db/client.js";
import { offers, orders } from "../db/schema.js";
import { addBusinessDays } from "../domain/business-days.js";
import { feeCreditAm } from "../domain/fees.js";
import type { LedgerAccountRef } from "../domain/ledger.js";
import type { Crypto } from "../lib/crypto.js";
import { createLedgerService } from "./ledger.service.js";

const SHIP_BY_BUSINESS_DAYS = 3;

const PLATFORM_AM_REVENUE: LedgerAccountRef = {
  ownerType: "PLATFORM",
  ownerId: "PLATFORM",
  kind: "PLATFORM_AM_REVENUE",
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
  now: number;
};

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
  return toOrderDto(row);
}

type PendingCancellation = {
  offerId: string;
  buyerId: string;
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
      holdAm: parent.amountAm + parent.shippingAm,
    });
  }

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
  }

  return cancellations.length;
}
