import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AuthSessionCookies,
  CSRF_COOKIE,
  countRows,
  createAdmin,
  createAuthSession,
  createKycUser,
  createSuspendedUser,
  createTestHttpApp,
  createUser,
  fetchCsrf,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";
import {
  getWalletBalances,
  postBuyAmSetup,
  postWelcomeBonus,
  userLedgerEntries,
} from "../helpers/wallet.js";

// M3 security/authz contract (manager-defined, docs/API.md §1.8, docs/TESTING.md §5):
// - Anonymous: 401 UNAUTHENTICATED on every wallet route.
// - Unverified: 403 EMAIL_NOT_VERIFIED on summary/top-up/buy/sell; transactions are Auth.
// - Non-KYC (verified but not approved): 403 KYC_REQUIRED on summary/top-up/buy/sell.
// - Admin without approved KYC is not special-cased.
// - Suspended login: 403 ACCOUNT_SUSPENDED. Plan §10.2 says suspension revokes sessions,
//   so an existing suspended session is anonymous and gets 401 (see the report note).
// - Missing CSRF on POSTs: 403 CSRF_INVALID with no ledger/idempotency effect.
// - The Idempotency-Key requirement is not bypassed by authentication.
// - A user only sees their own wallet transactions.
//
// Tests use the real app, real services, real temporary SQLite, real sessions/CSRF/rate
// limiting, and real ledger. No domain, service, or database mock.

const VALID_PASSWORD = "Secret123";
const WELCOME_BONUS = 100_000;

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

type TransactionBody = {
  data: Array<{ id: string; transaction_id: string; type: string }>;
  page: number;
  limit: number;
  total: number;
};

const MONEY_POSTS = [
  { path: "/api/v1/wallet/topup", body: { amount_mad: 1_000 } },
  { path: "/api/v1/wallet/buy-am", body: { amount_mad: 1_000 } },
  { path: "/api/v1/wallet/sell-am", body: { amount_am: 1_000 } },
] as const;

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

function sessionFor(user: UserRow): AuthSessionCookies {
  return createAuthSession(harness, user);
}

async function getSummary(session: AuthSessionCookies): Promise<Response> {
  return request(harness.app, "/api/v1/wallet", { cookies: session.cookies });
}

async function getTransactions(session: AuthSessionCookies): Promise<Response> {
  return request(harness.app, "/api/v1/wallet/transactions", { cookies: session.cookies });
}

async function postMoney(
  session: AuthSessionCookies,
  path: string,
  body: unknown,
  options: { key?: string; omitCsrf?: boolean } = {},
): Promise<Response> {
  return request(harness.app, path, {
    cookies: session.cookies,
    ...(options.omitCsrf === true ? {} : { csrf: session.csrfToken }),
    ...(options.key === undefined ? {} : { headers: { "Idempotency-Key": options.key } }),
    json: body,
  });
}

function ledgerEffects(): { transactions: number; idempotency: number } {
  return {
    transactions: countRows(harness.client, "ledger_transactions"),
    idempotency: countRows(harness.client, "idempotency_keys"),
  };
}

describe("wallet authentication and KYC gates", () => {
  it("returns 401 for anonymous requests on every wallet route", async () => {
    const csrf = await fetchCsrf(harness.app);
    const cookies = { [CSRF_COOKIE]: csrf.token };

    await expectError(
      await request(harness.app, "/api/v1/wallet", { cookies }),
      401,
      "UNAUTHENTICATED",
    );
    await expectError(
      await request(harness.app, "/api/v1/wallet/transactions", { cookies }),
      401,
      "UNAUTHENTICATED",
    );

    for (const item of MONEY_POSTS) {
      await expectError(
        await request(harness.app, item.path, {
          cookies,
          csrf: csrf.token,
          headers: { "Idempotency-Key": newKey() },
          json: item.body,
        }),
        401,
        "UNAUTHENTICATED",
      );
    }

    expect(ledgerEffects()).toEqual({ transactions: 0, idempotency: 0 });
    expect(countRows(harness.client, "sessions")).toBe(0);
  });

  it("forbids unverified users on summary/top-up/buy/sell but allows transactions", async () => {
    const user = createKycUser(harness.client, {
      email: "unverified-wallet@example.com",
      emailVerifiedAt: null,
    });
    const session = sessionFor(user);

    await expectError(await getSummary(session), 403, "EMAIL_NOT_VERIFIED");

    for (const item of MONEY_POSTS) {
      await expectError(
        await postMoney(session, item.path, item.body, { key: newKey() }),
        403,
        "EMAIL_NOT_VERIFIED",
      );
    }

    const transactions = await getTransactions(session);
    expect(transactions.status).toBe(200);
    const body = (await transactions.json()) as TransactionBody;
    expect(body).toMatchObject({ data: [], page: 1, limit: 20, total: 0 });
    expect(ledgerEffects()).toEqual({ transactions: 0, idempotency: 0 });
  });

  it("forbids verified users without approved KYC on summary/top-up/buy/sell", async () => {
    const user = createUser(harness.client, {
      email: "non-kyc-wallet@example.com",
      emailVerifiedAt: harness.clock.now(),
      kycStatus: "NOT_SUBMITTED",
    });
    const session = sessionFor(user);

    await expectError(await getSummary(session), 403, "KYC_REQUIRED");

    for (const item of MONEY_POSTS) {
      await expectError(
        await postMoney(session, item.path, item.body, { key: newKey() }),
        403,
        "KYC_REQUIRED",
      );
    }

    for (const kycStatus of ["PENDING", "REJECTED"] as const) {
      const otherUser = createUser(harness.client, {
        email: `${kycStatus.toLowerCase()}-wallet@example.com`,
        emailVerifiedAt: harness.clock.now(),
        kycStatus,
      });
      await expectError(await getSummary(sessionFor(otherUser)), 403, "KYC_REQUIRED");
    }

    expect((await getTransactions(session)).status).toBe(200);
    expect(ledgerEffects()).toEqual({ transactions: 0, idempotency: 0 });
  });

  it("does not special-case an admin without approved KYC", async () => {
    const admin = createAdmin(harness.client, {
      email: "admin-no-kyc@example.com",
      emailVerifiedAt: harness.clock.now(),
    });
    const session = sessionFor(admin);

    await expectError(await getSummary(session), 403, "KYC_REQUIRED");
    for (const item of MONEY_POSTS) {
      await expectError(
        await postMoney(session, item.path, item.body, { key: newKey() }),
        403,
        "KYC_REQUIRED",
      );
    }
    expect((await getTransactions(session)).status).toBe(200);
  });

  it("rejects a suspended login and revokes a suspended user's existing session", async () => {
    const suspended = createSuspendedUser(harness.client, {
      email: "suspended-wallet@example.com",
      passwordHash: harness.crypto.hashPassword(VALID_PASSWORD),
    });

    const csrf = await fetchCsrf(harness.app);
    const login = await request(harness.app, "/api/v1/auth/login", {
      cookies: { [CSRF_COOKIE]: csrf.token },
      csrf: csrf.token,
      json: { email: suspended.email, password: VALID_PASSWORD },
    });
    await expectError(login, 403, "ACCOUNT_SUSPENDED");

    // PLAN §10.2: suspension deletes all sessions, so an old session is anonymous.
    const session = sessionFor(suspended);
    await expectError(await getSummary(session), 401, "UNAUTHENTICATED");
    expect(countRows(harness.client, "sessions")).toBe(0);
  });
});

describe("wallet CSRF and idempotency enforcement", () => {
  it("rejects the three money POSTs without CSRF and writes nothing", async () => {
    const user = createKycUser(harness.client, { email: "csrf-wallet@example.com" });
    postWelcomeBonus(harness.client, user.id, WELCOME_BONUS);
    postBuyAmSetup(harness.client, user.id, 50_000);
    const session = sessionFor(user);
    const before = {
      ledger: ledgerEffects(),
      balance: getWalletBalances(harness.client, user.id),
    };

    for (const item of MONEY_POSTS) {
      harness.rateLimiter.reset();
      await expectError(
        await postMoney(session, item.path, item.body, { key: newKey(), omitCsrf: true }),
        403,
        "CSRF_INVALID",
      );
    }

    expect(ledgerEffects()).toEqual(before.ledger);
    expect(getWalletBalances(harness.client, user.id)).toEqual(before.balance);
  });

  it("requires an Idempotency-Key even for authenticated KYC users", async () => {
    const user = createKycUser(harness.client, { email: "no-key-wallet@example.com" });
    postWelcomeBonus(harness.client, user.id, WELCOME_BONUS);
    postBuyAmSetup(harness.client, user.id, 50_000);
    const session = sessionFor(user);
    const before = ledgerEffects();

    for (const item of MONEY_POSTS) {
      harness.rateLimiter.reset();
      await expectError(await postMoney(session, item.path, item.body), 422, "VALIDATION_ERROR");
    }

    expect(ledgerEffects()).toEqual(before);
  });
});

describe("wallet transaction isolation", () => {
  it("keeps each user's transaction history private", async () => {
    const first = createKycUser(harness.client, { email: "wallet-owner-a@example.com" });
    const second = createKycUser(harness.client, { email: "wallet-owner-b@example.com" });
    const firstSession = sessionFor(first);
    const secondSession = sessionFor(second);

    expect(
      (
        await postMoney(
          firstSession,
          "/api/v1/wallet/topup",
          { amount_mad: 1_000 },
          {
            key: newKey(),
          },
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await postMoney(
          secondSession,
          "/api/v1/wallet/topup",
          { amount_mad: 2_000 },
          {
            key: newKey(),
          },
        )
      ).status,
    ).toBe(201);

    const firstEntries = userLedgerEntries(harness.client, first.id);
    const secondEntries = userLedgerEntries(harness.client, second.id);
    expect(firstEntries).toHaveLength(1);
    expect(secondEntries).toHaveLength(1);

    const response = await getTransactions(firstSession);
    expect(response.status).toBe(200);
    const body = (await response.json()) as TransactionBody;
    expect(body.total).toBe(1);
    expect(body.data).toHaveLength(1);
    expect(body.data[0]?.id).toBe(firstEntries[0]?.id);
    expect(body.data[0]?.transaction_id).toBe(firstEntries[0]?.transactionId);
    expect(body.data.some((row) => row.id === secondEntries[0]?.id)).toBe(false);
    expect(body.data.some((row) => row.transaction_id === secondEntries[0]?.transactionId)).toBe(
      false,
    );
  });
});
