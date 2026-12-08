import { eq } from "drizzle-orm";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ledgerTransactions, offers, orders } from "../../src/db/schema.js";
import { createLedgerService } from "../../src/services/ledger.service.js";
import {
  type AuthSessionCookies,
  countRows,
  createAuthSession,
  createKycUser,
  createListing as createListingRow,
  createTestHttpApp,
  type OfferRow,
  request,
  type TestHttpApp,
  type UserRow,
} from "../helpers/index.js";
import {
  getWalletBalances,
  ledgerLinesForTransaction,
  PLATFORM_AM_ESCROW,
  postBuyAmSetup,
  postWelcomeBonus,
} from "../helpers/wallet.js";

// M5-08 property contract (PLAN.md §4.4, §5.3–§5.4, §6.3, §8.3;
// docs/TESTING.md §2.5): any random mix of offers, seller counters, and one
// terminal action (seller accept, buyer counter-accept, or Buy Now) must keep
// every ledger transaction sum-zero, keep user balances non-negative, leave no
// stranded hold, source every fee credit from platform revenue, and leave escrow
// equal to the single funded order total.

const AM = 100;
const ASK = 50_000;
const MIN_OFFER = 25_000;
const SHIPPING = 3_000;

type BuyerPlan = {
  offerAm: number;
  counter: boolean;
};

type Scenario = {
  plans: BuyerPlan[];
  terminal: "accept" | "counter-accept" | "buy-now";
  target: number;
};

type OfferBody = {
  data: { offer: { id: string } };
};

const buyerPlanArb = fc.record({
  offerAm: fc.integer({ min: MIN_OFFER, max: ASK - 1 }),
  counter: fc.boolean(),
});

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  plans: fc.array(buyerPlanArb, { minLength: 1, maxLength: 4 }),
  terminal: fc.constantFrom("accept" as const, "counter-accept" as const, "buy-now" as const),
  target: fc.integer({ min: 0, max: 3 }),
});

function fundAm(h: TestHttpApp, user: UserRow, availableAm: number): void {
  postWelcomeBonus(h.client, user.id, 100_000);
  postBuyAmSetup(h.client, user.id, availableAm + AM);
}

function readOffer(h: TestHttpApp, id: string): OfferRow {
  const row = h.client.db.select().from(offers).where(eq(offers.id, id)).get();
  if (row === undefined) {
    throw new Error(`expected offer ${id} to exist`);
  }
  return row;
}

async function postOffer(
  h: TestHttpApp,
  listingId: string,
  amountAm: number,
  session: AuthSessionCookies,
): Promise<OfferRow> {
  const response = await request(h.app, `/api/v1/listings/${listingId}/offers`, {
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": h.crypto.randomUuid() },
    json: { amount_am: amountAm },
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as OfferBody;
  return readOffer(h, body.data.offer.id);
}

async function postCounter(
  h: TestHttpApp,
  sellerSession: AuthSessionCookies,
  offerId: string,
  amountAm: number,
): Promise<OfferRow> {
  const response = await request(h.app, `/api/v1/offers/${offerId}/counter`, {
    method: "POST",
    cookies: sellerSession.cookies,
    csrf: sellerSession.csrfToken,
    headers: { "Idempotency-Key": h.crypto.randomUuid() },
    json: { amount_am: amountAm },
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as OfferBody;
  return readOffer(h, body.data.offer.id);
}

function postOfferAction(
  h: TestHttpApp,
  action: "accept" | "counter-accept",
  offerId: string,
  session: AuthSessionCookies,
): Promise<Response> {
  return request(h.app, `/api/v1/offers/${offerId}/${action}`, {
    method: "POST",
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": h.crypto.randomUuid() },
  });
}

function postBuyNow(
  h: TestHttpApp,
  listingId: string,
  session: AuthSessionCookies,
): Promise<Response> {
  return request(h.app, `/api/v1/listings/${listingId}/buy-now`, {
    method: "POST",
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": h.crypto.randomUuid() },
  });
}

function assertAllTransactionsZero(h: TestHttpApp): void {
  const rows = h.client.sqlite
    .prepare(
      `SELECT transaction_id, SUM(amount) AS total
       FROM ledger_entries
       GROUP BY transaction_id`,
    )
    .all() as Array<{ transaction_id: string; total: number }>;

  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    expect(row.total, `ledger transaction ${row.transaction_id} must sum to zero`).toBe(0);
  }
}

function assertFeeCreditsFromPlatformRevenue(h: TestHttpApp): void {
  const credits = h.client.db
    .select()
    .from(ledgerTransactions)
    .where(eq(ledgerTransactions.type, "FEE_CREDIT"))
    .all();

  for (const credit of credits) {
    const lines = ledgerLinesForTransaction(h.client, credit.id);
    expect(lines).toHaveLength(2);

    const revenueLine = lines.find(
      (line) => line.ownerType === "PLATFORM" && line.accountKind === "PLATFORM_AM_REVENUE",
    );
    const userLine = lines.find(
      (line) => line.ownerType === "USER" && line.accountKind === "USER_AM_AVAILABLE",
    );
    if (revenueLine === undefined || userLine === undefined) {
      throw new Error(`fee credit ${credit.id} must post platform revenue and user available`);
    }
    expect(userLine.amount).toBe(1 * AM);
    expect(revenueLine.amount).toBe(-userLine.amount);
    expect(lines.reduce((sum, line) => sum + line.amount, 0)).toBe(0);
  }
}

function assertUsersNonNegative(h: TestHttpApp, userIds: readonly string[]): void {
  for (const userId of userIds) {
    const balances = getWalletBalances(h.client, userId);
    expect(balances.mad, `MAD for ${userId}`).toBeGreaterThanOrEqual(0);
    expect(balances.amAvailable, `AM available for ${userId}`).toBeGreaterThanOrEqual(0);
    expect(balances.amHeld, `AM held for ${userId}`).toBeGreaterThanOrEqual(0);
    expect(balances.amHeld, `stranded hold for ${userId}`).toBe(0);
  }
}

describe("M5 random action mix", () => {
  it("keeps balances solvent and escrow exact for random offers, counters, and terminals", async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, async (scenario) => {
        const h = createTestHttpApp();
        try {
          const seller = createKycUser(h.client, {
            email: `m5-prop-seller-${h.crypto.randomUuid()}@example.com`,
          });
          const sellerSession = createAuthSession(h, seller);
          const listing = createListingRow(h.client, {
            seller,
            askAm: ASK,
            minOfferAm: MIN_OFFER,
            shippingAm: SHIPPING,
            initialAskAm: ASK,
            priceDropEnabled: 0,
          });

          const buyers = scenario.plans.map((_, index) =>
            createKycUser(h.client, {
              email: `m5-prop-buyer-${index}-${h.crypto.randomUuid()}@example.com`,
            }),
          );
          const sessions = buyers.map((buyer) => {
            fundAm(h, buyer, 90_000);
            return createAuthSession(h, buyer);
          });

          const createdOffers: OfferRow[] = [];
          for (const [index, plan] of scenario.plans.entries()) {
            const session = sessions[index];
            if (session === undefined) {
              throw new Error(`missing buyer session ${index}`);
            }
            createdOffers.push(await postOffer(h, listing.id, plan.offerAm, session));
          }

          const counters: Array<{ counter: OfferRow; buyerIndex: number }> = [];
          for (const [index, plan] of scenario.plans.entries()) {
            if (!plan.counter) {
              continue;
            }
            const offer = createdOffers[index];
            if (offer === undefined) {
              throw new Error(`missing offer ${index}`);
            }
            const counter = await postCounter(h, sellerSession, offer.id, ASK);
            counters.push({ counter, buyerIndex: index });
          }

          let terminal = scenario.terminal;
          const acceptEligible = createdOffers.filter(
            (_, index) => !scenario.plans[index]?.counter,
          );
          if (terminal === "counter-accept" && counters.length === 0) {
            terminal = "accept";
          }
          if (terminal === "accept" && acceptEligible.length === 0) {
            terminal = "counter-accept";
          }

          if (terminal === "counter-accept") {
            const picked = counters[scenario.target % counters.length];
            if (picked === undefined) {
              throw new Error("counter-accept needs a pending counter");
            }
            const session = sessions[picked.buyerIndex];
            if (session === undefined) {
              throw new Error("missing counter buyer session");
            }
            const response = await postOfferAction(h, "counter-accept", picked.counter.id, session);
            expect(response.status).toBe(201);
          } else if (terminal === "accept") {
            const picked = acceptEligible[scenario.target % acceptEligible.length];
            if (picked === undefined) {
              throw new Error("accept needs a pending buyer offer");
            }
            const response = await postOfferAction(h, "accept", picked.id, sellerSession);
            expect(response.status).toBe(201);
          } else {
            const extraBuyer = createKycUser(h.client, {
              email: `m5-prop-buy-now-${h.crypto.randomUuid()}@example.com`,
            });
            fundAm(h, extraBuyer, 90_000);
            const extraSession = createAuthSession(h, extraBuyer);
            buyers.push(extraBuyer);
            const response = await postBuyNow(h, listing.id, extraSession);
            expect(response.status).toBe(201);
          }

          expect(countRows(h.client, "orders")).toBe(1);
          const order = h.client.db.select().from(orders).get();
          if (order === undefined) {
            throw new Error("expected one funded order");
          }
          expect(order.status).toBe("FUNDED");
          expect(order.totalAm).toBe(order.itemPriceAm + order.shippingAm);
          expect(order.totalAm).toBeGreaterThan(0);

          const escrow = createLedgerService(h.client).getBalance(PLATFORM_AM_ESCROW);
          expect(escrow).toBe(order.totalAm);

          const pending = h.client.db
            .select()
            .from(offers)
            .all()
            .filter((offer) => offer.status === "PENDING");
          expect(pending).toHaveLength(0);

          assertAllTransactionsZero(h);
          assertFeeCreditsFromPlatformRevenue(h);
          assertUsersNonNegative(h, [...buyers.map((buyer) => buyer.id), seller.id]);
        } finally {
          h.cleanup();
        }
      }),
      { numRuns: 12 },
    );
  });
});
