import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { idempotencyKeys } from "../../src/db/schema.js";
import {
  type AuthSessionCookies,
  countRows,
  createAuthSession,
  createKycUser,
  createTestHttpApp,
  HOUR_MS,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";
import { getWalletBalances, postBuyAmSetup, postWelcomeBonus } from "../helpers/wallet.js";

// M3-04 fixed idempotency contract (manager-defined, docs/API.md §1.6):
// - Idempotency-Key is required on top-up, buy AM, and sell AM and must be a UUID.
//   Missing or malformed -> 422 VALIDATION_ERROR.
// - Same key + same canonical JSON payload returns the stored status/body with one effect.
// - Same key + different payload -> 409 IDEMPOTENCY_CONFLICT.
// - Keys expire after 24 hours and are scoped per user and per endpoint.
// - Concurrent duplicates produce exactly one effect and both callers get the same response.
// - Failed first requests release the key so the client may retry.
//
// Tests use the real app, real ledger, real temporary SQLite, real sessions/CSRF, and the
// injected clock. No domain, service, repository, or database mock.

const FEE_AM = 100;
const WELCOME_BONUS = 100_000;

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type TopupResponse = {
  data: { mad_available: number; transaction_id: string };
};

type BuyResponse = {
  data: {
    am_credited: number;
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

async function expectError(
  response: Response,
  status: number,
  code: string,
): Promise<ErrorEnvelope> {
  expect(response.status).toBe(status);
  const requestId = response.headers.get("x-request-id");
  expect(requestId).toMatch(UUID_RE);

  const body = (await response.json()) as ErrorEnvelope;
  expect(body.error.code).toBe(code);
  expect(body.error.request_id).toBe(requestId);
  expect(body.error.details).toEqual({});
  return body;
}

function newKey(): string {
  return harness.crypto.randomUuid();
}

function kycUser(email: string): { user: UserRow; session: AuthSessionCookies } {
  const user = createKycUser(harness.client, { email });
  return { user, session: createAuthSession(harness, user) };
}

function topupRequest(
  session: AuthSessionCookies,
  amountMad: number,
  key?: string,
  csrf: string | undefined = session.csrfToken,
) {
  return request(harness.app, "/api/v1/wallet/topup", {
    cookies: session.cookies,
    ...(csrf === undefined ? {} : { csrf }),
    ...(key === undefined ? {} : { headers: { "Idempotency-Key": key } }),
    json: { amount_mad: amountMad },
  });
}

function buyRequest(session: AuthSessionCookies, amountMad: number, key?: string) {
  return request(harness.app, "/api/v1/wallet/buy-am", {
    cookies: session.cookies,
    csrf: session.csrfToken,
    ...(key === undefined ? {} : { headers: { "Idempotency-Key": key } }),
    json: { amount_mad: amountMad },
  });
}

function sellRequest(session: AuthSessionCookies, amountAm: number, key?: string) {
  return request(harness.app, "/api/v1/wallet/sell-am", {
    cookies: session.cookies,
    csrf: session.csrfToken,
    ...(key === undefined ? {} : { headers: { "Idempotency-Key": key } }),
    json: { amount_am: amountAm },
  });
}

function ledgerTransactionCount(): number {
  return countRows(harness.client, "ledger_transactions");
}

function idempotencyCount(): number {
  return countRows(harness.client, "idempotency_keys");
}

describe("idempotency key validation", () => {
  it("rejects missing and malformed keys on every money action without side effects", async () => {
    const { user, session } = kycUser("idempotency-validation@example.com");
    postWelcomeBonus(harness.client, user.id, WELCOME_BONUS);
    postBuyAmSetup(harness.client, user.id, 50_000);
    const before = {
      ledger: ledgerTransactionCount(),
      balance: getWalletBalances(harness.client, user.id),
    };

    for (const send of [
      () => topupRequest(session, 1_000),
      () => buyRequest(session, 1_000),
      () => sellRequest(session, 1_000),
    ]) {
      harness.rateLimiter.reset();
      await expectError(await send(), 422, "VALIDATION_ERROR");
    }

    for (const send of [
      () => topupRequest(session, 1_000, "not-a-uuid"),
      () => buyRequest(session, 1_000, "not-a-uuid"),
      () => sellRequest(session, 1_000, "not-a-uuid"),
    ]) {
      harness.rateLimiter.reset();
      await expectError(await send(), 422, "VALIDATION_ERROR");
    }

    expect(ledgerTransactionCount()).toBe(before.ledger);
    expect(getWalletBalances(harness.client, user.id)).toEqual(before.balance);
    expect(idempotencyCount()).toBe(0);
  });
});

describe("idempotent replay", () => {
  it("returns the stored status and body without a second effect", async () => {
    const { user, session } = kycUser("idempotency-replay@example.com");
    const key = newKey();

    const first = await topupRequest(session, 1_000, key);
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as TopupResponse;
    expect(firstBody.data.mad_available).toBe(1_000);
    const transactionId = firstBody.data.transaction_id;
    expect(transactionId).toMatch(UUID_RE);

    const second = await topupRequest(session, 1_000, key);
    expect(second.status).toBe(201);
    const secondBody = (await second.json()) as TopupResponse;
    expect(secondBody).toEqual(firstBody);

    expect(ledgerTransactionCount()).toBe(1);
    expect(getWalletBalances(harness.client, user.id).mad).toBe(1_000);
    expect(idempotencyCount()).toBe(1);

    const stored = harness.client.db
      .select()
      .from(idempotencyKeys)
      .where(eq(idempotencyKeys.key, key))
      .get();
    expect(stored?.userId).toBe(user.id);
    expect(stored?.statusCode).toBe(201);
    expect(stored?.expiresAt).toBe(harness.clock.now() + 24 * HOUR_MS);
    expect(stored?.responseJson).toContain(transactionId);
  });

  it("conflicts when the same key is reused with a different payload", async () => {
    const { user, session } = kycUser("idempotency-conflict@example.com");
    const key = newKey();

    const first = await topupRequest(session, 1_000, key);
    expect(first.status).toBe(201);

    const conflict = await topupRequest(session, 2_000, key);
    await expectError(conflict, 409, "IDEMPOTENCY_CONFLICT");

    expect(ledgerTransactionCount()).toBe(1);
    expect(getWalletBalances(harness.client, user.id).mad).toBe(1_000);
    expect(idempotencyCount()).toBe(1);
  });

  it("expires the key after 24 hours and applies the request again", async () => {
    const { user, session } = kycUser("idempotency-expiry@example.com");
    const key = newKey();

    const first = await topupRequest(session, 1_000, key);
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as TopupResponse;

    harness.advanceClockMs(24 * HOUR_MS + 1);

    const replay = await topupRequest(session, 1_000, key);
    expect(replay.status).toBe(201);
    const replayBody = (await replay.json()) as TopupResponse;
    expect(replayBody.data.transaction_id).not.toBe(firstBody.data.transaction_id);
    expect(replayBody.data.mad_available).toBe(2_000);

    expect(ledgerTransactionCount()).toBe(2);
    expect(getWalletBalances(harness.client, user.id).mad).toBe(2_000);
    expect(idempotencyCount()).toBe(1);

    const stored = harness.client.db
      .select()
      .from(idempotencyKeys)
      .where(eq(idempotencyKeys.key, key))
      .get();
    expect(stored?.statusCode).toBe(201);
    expect(stored?.expiresAt).toBe(harness.clock.now() + 24 * HOUR_MS);
  });

  it("handles concurrent duplicates with exactly one effect and the same response", async () => {
    const { user, session } = kycUser("idempotency-concurrent@example.com");
    const key = newKey();

    const [first, second] = await Promise.all([
      topupRequest(session, 1_000, key),
      topupRequest(session, 1_000, key),
    ]);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const firstBody = (await first.json()) as TopupResponse;
    const secondBody = (await second.json()) as TopupResponse;
    expect(secondBody).toEqual(firstBody);

    expect(ledgerTransactionCount()).toBe(1);
    expect(getWalletBalances(harness.client, user.id).mad).toBe(1_000);
    expect(idempotencyCount()).toBe(1);
  });
});

describe("idempotency scoping", () => {
  it("scopes the same key per endpoint", async () => {
    const { user, session } = kycUser("idempotency-endpoint@example.com");
    postWelcomeBonus(harness.client, user.id, WELCOME_BONUS);
    const key = newKey();

    const topup = await topupRequest(session, 1_000, key);
    expect(topup.status).toBe(201);

    const buy = await buyRequest(session, 1_000, key);
    expect(buy.status).toBe(201);
    const buyBody = (await buy.json()) as BuyResponse;
    expect(buyBody.data.am_credited).toBe(1_000 - FEE_AM);

    expect(ledgerTransactionCount()).toBe(3); // welcome bonus + top-up + buy
    expect(getWalletBalances(harness.client, user.id)).toEqual({
      mad: WELCOME_BONUS,
      amAvailable: 1_000 - FEE_AM,
      amHeld: 0,
    });
    expect(idempotencyCount()).toBe(2);
  });

  it("scopes the same key per user", async () => {
    const first = kycUser("idempotency-user-a@example.com");
    const second = kycUser("idempotency-user-b@example.com");
    const key = newKey();

    const firstResponse = await topupRequest(first.session, 1_000, key);
    expect(firstResponse.status).toBe(201);
    const secondResponse = await topupRequest(second.session, 1_000, key);
    expect(secondResponse.status).toBe(201);

    expect(ledgerTransactionCount()).toBe(2);
    expect(getWalletBalances(harness.client, first.user.id).mad).toBe(1_000);
    expect(getWalletBalances(harness.client, second.user.id).mad).toBe(1_000);
    expect(idempotencyCount()).toBe(2);
  });
});

describe("failed request key release", () => {
  it("releases the key when the first request fails", async () => {
    const { user, session } = kycUser("idempotency-release@example.com");
    const key = newKey();

    const failed = await buyRequest(session, 1_000, key);
    await expectError(failed, 409, "INSUFFICIENT_FUNDS");
    expect(ledgerTransactionCount()).toBe(0);
    expect(getWalletBalances(harness.client, user.id).mad).toBe(0);

    postWelcomeBonus(harness.client, user.id, WELCOME_BONUS);

    const retried = await buyRequest(session, 1_000, key);
    expect(retried.status).toBe(201);
    const body = (await retried.json()) as BuyResponse;
    expect(body.data.am_credited).toBe(1_000 - FEE_AM);

    expect(getWalletBalances(harness.client, user.id)).toEqual({
      mad: WELCOME_BONUS - 1_000,
      amAvailable: 1_000 - FEE_AM,
      amHeld: 0,
    });
    const buyTransactions = countRows(harness.client, "ledger_transactions");
    expect(buyTransactions).toBe(2); // welcome bonus + successful buy; failed attempt stored nothing
    expect(idempotencyCount()).toBe(1);
  });
});
