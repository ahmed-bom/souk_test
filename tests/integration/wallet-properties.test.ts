import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isAppError } from "../../src/domain/errors.js";
import { createLedgerService } from "../../src/services/ledger.service.js";
import { createWalletService } from "../../src/services/wallet.service.js";
import {
  type AuthSessionCookies,
  countRows,
  createAuthSession,
  createKycUser,
  createTestHttpApp,
  createUser,
  request,
  type TestHttpApp,
} from "../helpers/index.js";
import {
  getWalletBalances,
  ledgerLinesForTransaction,
  PLATFORM_AM_REVENUE,
} from "../helpers/wallet.js";

// M3-07 property contract (PLAN.md §4, §8.3, docs/TESTING.md §2.5):
// - Random wallet sequences never produce a negative user MAD, AM available, or AM held.
// - Every ledger transaction sums to zero and each currency is conserved globally.
// - Top-up has no fee; buy/sell credit exactly amount - 1 AM; platform revenue equals
//   the number of successful conversion fees.
// - Failed attempts (invalid/insufficient) do not change balances or ledger rows.
// - Replaying a successful HTTP operation with the same idempotency key never double-applies.
//
// Both properties use the real Hono app/services, real temporary SQLite, real ledger,
// real sessions/CSRF/idempotency, and the injected clock. No domain, service, or database mock.

const AM_FEE = 100;

type ServiceOperation = {
  kind: "topup" | "buy" | "sell";
  amount: number;
};

type HttpOperation = {
  kind: "topup" | "invalid-topup" | "buy" | "sell";
  amount: number;
};

type TopUpBody = { data: { mad_available: number; transaction_id: string } };
type ConversionBody = {
  data: {
    am_credited?: number;
    mad_credited?: number;
    fee_am: number;
    am_available: number;
    mad_available: number;
    transaction_id: string;
  };
};

let harness: TestHttpApp;

beforeEach(() => {
  harness = createTestHttpApp();
});

afterEach(() => {
  harness.cleanup();
});

function assertAllTransactionsZero(h: TestHttpApp): void {
  const rows = h.client.sqlite
    .prepare(
      `SELECT transaction_id, SUM(amount) AS total
       FROM ledger_entries
       GROUP BY transaction_id`,
    )
    .all() as Array<{ transaction_id: string; total: number }>;

  for (const row of rows) {
    expect(row.total, `transaction ${row.transaction_id} must sum to zero`).toBe(0);
  }
}

function assertCurrencyConservation(h: TestHttpApp): void {
  const rows = h.client.sqlite
    .prepare(
      `SELECT a.currency, SUM(e.amount) AS total
       FROM ledger_accounts a
       JOIN ledger_entries e ON e.account_id = a.id
       GROUP BY a.currency`,
    )
    .all() as Array<{ currency: string; total: number }>;

  for (const row of rows) {
    expect(row.total, `${row.currency} ledger must sum to zero`).toBe(0);
  }
}

function assertTopUpsHaveNoFee(h: TestHttpApp): void {
  const rows = h.client.sqlite
    .prepare("SELECT id FROM ledger_transactions WHERE type = 'DEMO_TOPUP_MAD'")
    .all() as Array<{ id: string }>;

  for (const row of rows) {
    const lines = ledgerLinesForTransaction(h.client, row.id);
    expect(lines).toHaveLength(2);
    expect(lines.some((line) => line.accountKind === "PLATFORM_AM_REVENUE")).toBe(false);
    expect(lines.reduce((total, line) => total + line.amount, 0)).toBe(0);
  }
}

function platformRevenue(h: TestHttpApp): number {
  return createLedgerService(h.client).getBalance(PLATFORM_AM_REVENUE);
}

function assertUserBalancesNonNegative(mad: number, amAvailable: number, amHeld: number): void {
  expect(mad).toBeGreaterThanOrEqual(0);
  expect(amAvailable).toBeGreaterThanOrEqual(0);
  expect(amHeld).toBeGreaterThanOrEqual(0);
}

async function expectApiError(response: Response, status: number, code: string): Promise<void> {
  expect(response.status).toBe(status);
  const body = (await response.json()) as { error: { code: string } };
  expect(body.error.code).toBe(code);
}

function postMoney(
  session: AuthSessionCookies,
  path: string,
  body: unknown,
  key: string,
): Promise<Response> {
  return request(harness.app, path, {
    cookies: session.cookies,
    csrf: session.csrfToken,
    headers: { "Idempotency-Key": key },
    json: body,
  });
}

describe("wallet money properties", () => {
  it("preserves non-negative balances, zero-sum ledger, fees, and conservation", async () => {
    const wallet = createWalletService(harness.client);
    let successfulConversions = 0;

    const operationArbitrary: fc.Arbitrary<ServiceOperation> = fc.oneof(
      fc.record({
        kind: fc.constant("topup" as const),
        amount: fc.integer({ min: 100, max: 1_000_000 }),
      }),
      fc.record({
        kind: fc.constant("buy" as const),
        amount: fc.integer({ min: 200, max: 200_000 }),
      }),
      fc.record({
        kind: fc.constant("sell" as const),
        amount: fc.integer({ min: 200, max: 200_000 }),
      }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(operationArbitrary, { minLength: 1, maxLength: 6 }),
        async (operations) => {
          const user = createUser(harness.client, {
            email: `wallet-property-${harness.crypto.randomUuid()}@example.com`,
          });

          for (const operation of operations) {
            const before = getWalletBalances(harness.client, user.id);
            const beforeTransactions = countRows(harness.client, "ledger_transactions");

            try {
              if (operation.kind === "topup") {
                const result = wallet.topUp(user.id, operation.amount);
                expect(result.mad_available).toBe(before.mad + operation.amount);
                const after = getWalletBalances(harness.client, user.id);
                expect(after.mad).toBe(before.mad + operation.amount);
                expect(after.amAvailable).toBe(before.amAvailable);
                expect(after.amHeld).toBe(before.amHeld);
                expect(
                  ledgerLinesForTransaction(harness.client, result.transaction_id).reduce(
                    (total, line) => total + line.amount,
                    0,
                  ),
                ).toBe(0);
              } else if (operation.kind === "buy") {
                const result = wallet.buyAm(user.id, operation.amount);
                expect(result.fee_am).toBe(AM_FEE);
                expect(result.am_credited).toBe(operation.amount - AM_FEE);
                expect(result.am_available).toBe(before.amAvailable + operation.amount - AM_FEE);
                expect(result.mad_available).toBe(before.mad - operation.amount);

                const after = getWalletBalances(harness.client, user.id);
                expect(after.mad).toBe(before.mad - operation.amount);
                expect(after.amAvailable).toBe(before.amAvailable + operation.amount - AM_FEE);
                const lines = ledgerLinesForTransaction(harness.client, result.transaction_id);
                expect(lines.reduce((total, line) => total + line.amount, 0)).toBe(0);
                expect(
                  lines
                    .filter((line) => line.accountKind === "PLATFORM_AM_REVENUE")
                    .reduce((total, line) => total + line.amount, 0),
                ).toBe(AM_FEE);
                successfulConversions += 1;
              } else {
                const result = wallet.sellAm(user.id, operation.amount);
                expect(result.fee_am).toBe(AM_FEE);
                expect(result.mad_credited).toBe(operation.amount - AM_FEE);
                expect(result.am_available).toBe(before.amAvailable - operation.amount);
                expect(result.mad_available).toBe(before.mad + operation.amount - AM_FEE);

                const after = getWalletBalances(harness.client, user.id);
                expect(after.amAvailable).toBe(before.amAvailable - operation.amount);
                expect(after.mad).toBe(before.mad + operation.amount - AM_FEE);
                const lines = ledgerLinesForTransaction(harness.client, result.transaction_id);
                expect(lines.reduce((total, line) => total + line.amount, 0)).toBe(0);
                expect(
                  lines
                    .filter((line) => line.accountKind === "PLATFORM_AM_REVENUE")
                    .reduce((total, line) => total + line.amount, 0),
                ).toBe(AM_FEE);
                successfulConversions += 1;
              }
            } catch (error) {
              expect(isAppError(error)).toBe(true);
              if (isAppError(error)) {
                expect(error.code).toBe("INSUFFICIENT_FUNDS");
              }
              expect(getWalletBalances(harness.client, user.id)).toEqual(before);
              expect(countRows(harness.client, "ledger_transactions")).toBe(beforeTransactions);
            }

            const balances = getWalletBalances(harness.client, user.id);
            assertUserBalancesNonNegative(balances.mad, balances.amAvailable, balances.amHeld);
          }

          assertAllTransactionsZero(harness);
          assertCurrencyConservation(harness);
          assertTopUpsHaveNoFee(harness);
          expect(platformRevenue(harness)).toBe(successfulConversions * AM_FEE);
        },
      ),
      { numRuns: 40 },
    );
  }, 60_000);

  it("does not double-apply idempotent replays and never mutates failed requests", async () => {
    let successfulConversions = 0;

    const operationArbitrary: fc.Arbitrary<HttpOperation> = fc.oneof(
      fc.record({
        kind: fc.constant("topup" as const),
        amount: fc.integer({ min: 100, max: 1_000_000 }),
      }),
      fc.record({
        kind: fc.constant("invalid-topup" as const),
        amount: fc.constantFrom(0, 99, -1, 1_000_001),
      }),
      fc.record({
        kind: fc.constant("buy" as const),
        amount: fc.integer({ min: 1, max: 150_000 }),
      }),
      fc.record({
        kind: fc.constant("sell" as const),
        amount: fc.integer({ min: 1, max: 150_000 }),
      }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(operationArbitrary, { minLength: 1, maxLength: 4 }),
        async (operations) => {
          const user = createKycUser(harness.client, {
            email: `wallet-http-property-${harness.crypto.randomUuid()}@example.com`,
          });
          const session = createAuthSession(harness, user);

          for (const operation of operations) {
            const before = getWalletBalances(harness.client, user.id);
            const beforeTransactions = countRows(harness.client, "ledger_transactions");
            const key = harness.crypto.randomUuid();
            harness.rateLimiter.reset();

            if (operation.kind === "topup") {
              const response = await postMoney(
                session,
                "/api/v1/wallet/topup",
                { amount_mad: operation.amount },
                key,
              );
              expect(response.status).toBe(201);
              const body = (await response.json()) as TopUpBody;
              expect(body.data.mad_available).toBe(before.mad + operation.amount);

              const after = getWalletBalances(harness.client, user.id);
              expect(after.mad).toBe(before.mad + operation.amount);

              harness.rateLimiter.reset();
              const replay = await postMoney(
                session,
                "/api/v1/wallet/topup",
                { amount_mad: operation.amount },
                key,
              );
              expect(replay.status).toBe(201);
              expect(await replay.json()).toEqual(body);
              expect(getWalletBalances(harness.client, user.id)).toEqual(after);
              expect(countRows(harness.client, "ledger_transactions")).toBe(beforeTransactions + 1);
            } else if (operation.kind === "invalid-topup") {
              const response = await postMoney(
                session,
                "/api/v1/wallet/topup",
                { amount_mad: operation.amount },
                key,
              );
              await expectApiError(response, 422, "VALIDATION_ERROR");
              expect(getWalletBalances(harness.client, user.id)).toEqual(before);
              expect(countRows(harness.client, "ledger_transactions")).toBe(beforeTransactions);
            } else if (operation.kind === "buy") {
              if (operation.amount < 200) {
                harness.rateLimiter.reset();
                const response = await postMoney(
                  session,
                  "/api/v1/wallet/buy-am",
                  { amount_mad: operation.amount },
                  key,
                );
                await expectApiError(response, 422, "VALIDATION_ERROR");
                expect(getWalletBalances(harness.client, user.id)).toEqual(before);
                expect(countRows(harness.client, "ledger_transactions")).toBe(beforeTransactions);
              } else if (operation.amount > before.mad) {
                harness.rateLimiter.reset();
                const response = await postMoney(
                  session,
                  "/api/v1/wallet/buy-am",
                  { amount_mad: operation.amount },
                  key,
                );
                await expectApiError(response, 409, "INSUFFICIENT_FUNDS");
                expect(getWalletBalances(harness.client, user.id)).toEqual(before);
                expect(countRows(harness.client, "ledger_transactions")).toBe(beforeTransactions);
              } else {
                const response = await postMoney(
                  session,
                  "/api/v1/wallet/buy-am",
                  { amount_mad: operation.amount },
                  key,
                );
                expect(response.status).toBe(201);
                const body = (await response.json()) as ConversionBody;
                expect(body.data.fee_am).toBe(AM_FEE);
                expect(body.data.am_credited).toBe(operation.amount - AM_FEE);
                expect(body.data.mad_available).toBe(before.mad - operation.amount);
                expect(body.data.am_available).toBe(before.amAvailable + operation.amount - AM_FEE);
                const after = getWalletBalances(harness.client, user.id);
                expect(after.mad).toBe(before.mad - operation.amount);
                expect(after.amAvailable).toBe(before.amAvailable + operation.amount - AM_FEE);

                harness.rateLimiter.reset();
                const replay = await postMoney(
                  session,
                  "/api/v1/wallet/buy-am",
                  { amount_mad: operation.amount },
                  key,
                );
                expect(replay.status).toBe(201);
                expect(await replay.json()).toEqual(body);
                expect(getWalletBalances(harness.client, user.id)).toEqual(after);
                expect(countRows(harness.client, "ledger_transactions")).toBe(
                  beforeTransactions + 1,
                );
                successfulConversions += 1;
              }
            } else if (operation.amount < 200) {
              harness.rateLimiter.reset();
              const response = await postMoney(
                session,
                "/api/v1/wallet/sell-am",
                { amount_am: operation.amount },
                key,
              );
              await expectApiError(response, 422, "VALIDATION_ERROR");
              expect(getWalletBalances(harness.client, user.id)).toEqual(before);
              expect(countRows(harness.client, "ledger_transactions")).toBe(beforeTransactions);
            } else if (operation.amount > before.amAvailable) {
              harness.rateLimiter.reset();
              const response = await postMoney(
                session,
                "/api/v1/wallet/sell-am",
                { amount_am: operation.amount },
                key,
              );
              await expectApiError(response, 409, "INSUFFICIENT_FUNDS");
              expect(getWalletBalances(harness.client, user.id)).toEqual(before);
              expect(countRows(harness.client, "ledger_transactions")).toBe(beforeTransactions);
            } else {
              const response = await postMoney(
                session,
                "/api/v1/wallet/sell-am",
                { amount_am: operation.amount },
                key,
              );
              expect(response.status).toBe(201);
              const body = (await response.json()) as ConversionBody;
              expect(body.data.fee_am).toBe(AM_FEE);
              expect(body.data.mad_credited).toBe(operation.amount - AM_FEE);
              expect(body.data.am_available).toBe(before.amAvailable - operation.amount);
              expect(body.data.mad_available).toBe(before.mad + operation.amount - AM_FEE);
              const after = getWalletBalances(harness.client, user.id);
              expect(after.amAvailable).toBe(before.amAvailable - operation.amount);
              expect(after.mad).toBe(before.mad + operation.amount - AM_FEE);

              harness.rateLimiter.reset();
              const replay = await postMoney(
                session,
                "/api/v1/wallet/sell-am",
                { amount_am: operation.amount },
                key,
              );
              expect(replay.status).toBe(201);
              expect(await replay.json()).toEqual(body);
              expect(getWalletBalances(harness.client, user.id)).toEqual(after);
              expect(countRows(harness.client, "ledger_transactions")).toBe(beforeTransactions + 1);
              successfulConversions += 1;
            }

            const balances = getWalletBalances(harness.client, user.id);
            assertUserBalancesNonNegative(balances.mad, balances.amAvailable, balances.amHeld);
          }

          assertAllTransactionsZero(harness);
          assertCurrencyConservation(harness);
          assertTopUpsHaveNoFee(harness);
          expect(platformRevenue(harness)).toBe(successfulConversions * AM_FEE);
        },
      ),
      { numRuns: 30 },
    );
  }, 60_000);
});
