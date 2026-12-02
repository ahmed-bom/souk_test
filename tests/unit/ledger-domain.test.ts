import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ACCOUNT_KINDS,
  type AccountKind,
  accountKey,
  type Currency,
  expectedCurrencyForKind,
  expectedOwnerTypeForKind,
  isUserAccount,
  type LedgerAccountRef,
  type LedgerPosting,
  LedgerValidationError,
  type OwnerType,
  TRANSACTION_TYPES,
  type TransactionType,
  validatePosting,
} from "../../src/domain/ledger.js";

// M1-06 fixed contract (manager-defined):
// - ACCOUNT_KINDS and TRANSACTION_TYPES are the binding PLAN §8.2 catalogues.
// - validatePosting is pure and throws LedgerValidationError for every invalid posting.
// - Account kinds, currencies, and owner types must be consistent.
// - accountKey is stable and unique for the full (ownerType, ownerId, kind, currency) tuple.

const USER_MAD: LedgerAccountRef = {
  ownerType: "USER",
  ownerId: "user-1",
  kind: "USER_MAD",
  currency: "MAD",
};

const SYSTEM_MAD: LedgerAccountRef = {
  ownerType: "SYSTEM",
  ownerId: "SYSTEM",
  kind: "SYSTEM_MAD",
  currency: "MAD",
};

const SYSTEM_AM: LedgerAccountRef = {
  ownerType: "SYSTEM",
  ownerId: "SYSTEM",
  kind: "SYSTEM_AM",
  currency: "AM",
};

function userAccount(
  ownerId: string,
  kind: "USER_MAD" | "USER_AM_AVAILABLE" | "USER_AM_HELD",
): LedgerAccountRef {
  return {
    ownerType: "USER",
    ownerId,
    kind,
    currency: kind === "USER_MAD" ? "MAD" : "AM",
  };
}

function validPosting(): LedgerPosting {
  return {
    type: "DEMO_TOPUP_MAD",
    referenceType: "test",
    referenceId: "ref-1",
    lines: [
      { account: USER_MAD, amount: 1_000 },
      { account: SYSTEM_MAD, amount: -1_000 },
    ],
  };
}

function systemCounterpart(kind: AccountKind): LedgerAccountRef {
  return expectedCurrencyForKind(kind) === "MAD" ? SYSTEM_MAD : SYSTEM_AM;
}

function expectLedgerValidationError(fn: () => void): LedgerValidationError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(LedgerValidationError);
    const validationError = error as LedgerValidationError;
    expect(validationError.code).toBe("LEDGER_VALIDATION");
    return validationError;
  }
  throw new Error("expected a LedgerValidationError");
}

const kindCases: ReadonlyArray<readonly [AccountKind, Currency, OwnerType, boolean]> = [
  ["USER_MAD", "MAD", "USER", true],
  ["USER_AM_AVAILABLE", "AM", "USER", true],
  ["USER_AM_HELD", "AM", "USER", true],
  ["PLATFORM_AM_ESCROW", "AM", "PLATFORM", false],
  ["PLATFORM_AM_REVENUE", "AM", "PLATFORM", false],
  ["SYSTEM_MAD", "MAD", "SYSTEM", false],
  ["SYSTEM_AM", "AM", "SYSTEM", false],
];

const wrongCurrencyCases: ReadonlyArray<readonly [AccountKind, LedgerAccountRef]> =
  ACCOUNT_KINDS.map((kind: AccountKind) => {
    const ownerType = expectedOwnerTypeForKind(kind);
    const ownerId = ownerType === "USER" ? "user-1" : ownerType;
    const currency: Currency = expectedCurrencyForKind(kind) === "MAD" ? "AM" : "MAD";
    return [kind, { ownerType, ownerId, kind, currency }] as const;
  });

const wrongOwnerTypeCases: ReadonlyArray<readonly [AccountKind, LedgerAccountRef]> =
  ACCOUNT_KINDS.map((kind: AccountKind) => {
    const expected = expectedOwnerTypeForKind(kind);
    const ownerType: OwnerType =
      expected === "USER" ? "SYSTEM" : expected === "SYSTEM" ? "PLATFORM" : "USER";
    const ownerId = ownerType === "USER" ? "user-1" : ownerType;
    return [kind, { ownerType, ownerId, kind, currency: expectedCurrencyForKind(kind) }] as const;
  });

const USER_ACCOUNT_KINDS = ["USER_MAD", "USER_AM_AVAILABLE", "USER_AM_HELD"] as const;
const RESERVED_OWNER_IDS = ["SYSTEM", "PLATFORM"] as const;
const reservedOwnerIdCases: ReadonlyArray<readonly [AccountKind, string]> =
  USER_ACCOUNT_KINDS.flatMap((kind) =>
    RESERVED_OWNER_IDS.map((ownerId) => [kind, ownerId] as const),
  );

describe("ledger catalogue", () => {
  it("defines the seven account kinds in the binding order", () => {
    expect(ACCOUNT_KINDS).toEqual([
      "USER_MAD",
      "USER_AM_AVAILABLE",
      "USER_AM_HELD",
      "PLATFORM_AM_ESCROW",
      "PLATFORM_AM_REVENUE",
      "SYSTEM_MAD",
      "SYSTEM_AM",
    ]);
  });

  it("defines the seventeen transaction types in the binding order", () => {
    expect(TRANSACTION_TYPES).toEqual([
      "WELCOME_BONUS_MAD",
      "DEMO_TOPUP_MAD",
      "BUY_AM",
      "SELL_AM",
      "LISTING_FEE",
      "EDIT_FEE",
      "REMOVAL_FEE",
      "OFFER_FEE",
      "OFFER_HOLD",
      "OFFER_HOLD_RELEASE",
      "OFFER_HOLD_DIFFERENCE",
      "OFFER_HOLD_TO_ESCROW",
      "BUY_NOW_ESCROW",
      "ESCROW_RELEASE",
      "ESCROW_REFUND",
      "ESCROW_SPLIT",
      "FEE_CREDIT",
    ]);
    expect(TRANSACTION_TYPES).toHaveLength(17);
  });

  it.each(kindCases)(
    "maps %s to %s owned by %s and user=%s",
    (kind, currency, ownerType, isUser) => {
      expect(expectedCurrencyForKind(kind)).toBe(currency);
      expect(expectedOwnerTypeForKind(kind)).toBe(ownerType);
      expect(isUserAccount(kind)).toBe(isUser);
    },
  );
});

describe("accountKey", () => {
  it("is stable for the same account and unique across every tuple", () => {
    const accounts: LedgerAccountRef[] = [
      userAccount("user-1", "USER_MAD"),
      userAccount("user-1", "USER_AM_AVAILABLE"),
      userAccount("user-1", "USER_AM_HELD"),
      {
        ownerType: "PLATFORM",
        ownerId: "PLATFORM",
        kind: "PLATFORM_AM_ESCROW",
        currency: "AM",
      },
      {
        ownerType: "PLATFORM",
        ownerId: "PLATFORM",
        kind: "PLATFORM_AM_REVENUE",
        currency: "AM",
      },
      SYSTEM_MAD,
      SYSTEM_AM,
    ];

    const keys = accounts.map(accountKey);

    expect(new Set(keys).size).toBe(accounts.length);
    for (const account of accounts) {
      expect(accountKey(account)).toBe(accountKey({ ...account }));
    }
  });

  it("separates accounts by owner id and currency", () => {
    expect(accountKey(userAccount("user-1", "USER_MAD"))).not.toBe(
      accountKey(userAccount("user-2", "USER_MAD")),
    );
    expect(accountKey(USER_MAD)).not.toBe(accountKey({ ...USER_MAD, currency: "AM" }));
  });
});

describe("validatePosting", () => {
  it("accepts a balanced two-line posting", () => {
    expect(() => validatePosting(validPosting())).not.toThrow();
  });

  it("accepts a balanced posting for every transaction type", () => {
    for (const type of TRANSACTION_TYPES) {
      expect(() => validatePosting({ ...validPosting(), type })).not.toThrow();
    }
  });

  it("accepts a balanced posting that touches every account kind", () => {
    const candidate = validPosting();
    candidate.lines = [
      { account: userAccount("user-1", "USER_MAD"), amount: 1_000 },
      { account: userAccount("user-1", "USER_AM_AVAILABLE"), amount: 2_000 },
      { account: userAccount("user-1", "USER_AM_HELD"), amount: -500 },
      {
        account: {
          ownerType: "PLATFORM",
          ownerId: "PLATFORM",
          kind: "PLATFORM_AM_ESCROW",
          currency: "AM",
        },
        amount: 300,
      },
      {
        account: {
          ownerType: "PLATFORM",
          ownerId: "PLATFORM",
          kind: "PLATFORM_AM_REVENUE",
          currency: "AM",
        },
        amount: -800,
      },
      { account: SYSTEM_MAD, amount: -1_000 },
      { account: SYSTEM_AM, amount: -1_000 },
    ];

    expect(() => validatePosting(candidate)).not.toThrow();
  });

  it("accepts negative amounts when the posting balances", () => {
    const candidate = validPosting();
    candidate.lines = [
      { account: USER_MAD, amount: -1_000 },
      { account: SYSTEM_MAD, amount: 1_000 },
    ];

    expect(() => validatePosting(candidate)).not.toThrow();
  });

  it("accepts balanced amounts at the safe-integer boundary", () => {
    const candidate = validPosting();
    candidate.lines = [
      { account: USER_MAD, amount: Number.MAX_SAFE_INTEGER },
      { account: SYSTEM_MAD, amount: -Number.MAX_SAFE_INTEGER },
    ];

    expect(() => validatePosting(candidate)).not.toThrow();
  });

  it.each([0, 1])("rejects a posting with %i lines", (lineCount) => {
    const candidate = validPosting();
    candidate.lines = Array.from({ length: lineCount }, () => ({
      account: USER_MAD,
      amount: 1_000,
    }));

    expectLedgerValidationError(() => validatePosting(candidate));
  });

  it.each([
    0,
    0.5,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ])("rejects the zero, fractional, non-finite, or unsafe amount %s", (amount) => {
    const candidate = validPosting();
    candidate.lines = [
      { account: USER_MAD, amount },
      { account: SYSTEM_MAD, amount: -amount },
    ];

    expectLedgerValidationError(() => validatePosting(candidate));
  });

  it("rejects postings whose amounts do not sum exactly to zero", () => {
    const short = validPosting();
    short.lines = [
      { account: USER_MAD, amount: 1_000 },
      { account: SYSTEM_MAD, amount: -999 },
    ];
    expectLedgerValidationError(() => validatePosting(short));

    const extra = validPosting();
    extra.lines = [
      { account: USER_MAD, amount: 1_000 },
      { account: SYSTEM_MAD, amount: -1_000 },
      { account: SYSTEM_MAD, amount: 1 },
    ];
    expectLedgerValidationError(() => validatePosting(extra));
  });

  it.each([
    ["referenceType", { referenceType: "" }],
    ["referenceId", { referenceId: "" }],
  ] as const)("rejects an empty %s", (_field, override) => {
    expectLedgerValidationError(() => validatePosting({ ...validPosting(), ...override }));
  });

  it.each(["ADMIN_ADJUSTMENT", "NOT_A_TRANSACTION"])(
    "rejects the unknown transaction type %s at runtime",
    (type) => {
      expectLedgerValidationError(() =>
        validatePosting({ ...validPosting(), type: type as TransactionType }),
      );
    },
  );

  it("rejects an unknown account kind at runtime", () => {
    const unknown: LedgerAccountRef = {
      ownerType: "USER",
      ownerId: "user-1",
      kind: "USER_UNKNOWN" as AccountKind,
      currency: "MAD",
    };
    const candidate = validPosting();
    candidate.lines = [
      { account: unknown, amount: 1_000 },
      { account: SYSTEM_MAD, amount: -1_000 },
    ];

    expectLedgerValidationError(() => validatePosting(candidate));
  });

  it.each(wrongCurrencyCases)(
    "rejects %s with a currency other than its kind",
    (_kind, account) => {
      const candidate = validPosting();
      candidate.lines = [
        { account, amount: 1_000 },
        { account: systemCounterpart(account.kind), amount: -1_000 },
      ];

      expectLedgerValidationError(() => validatePosting(candidate));
    },
  );

  it.each(wrongOwnerTypeCases)(
    "rejects %s with an owner type other than its kind",
    (_kind, account) => {
      const candidate = validPosting();
      candidate.lines = [
        { account, amount: 1_000 },
        { account: systemCounterpart(account.kind), amount: -1_000 },
      ];

      expectLedgerValidationError(() => validatePosting(candidate));
    },
  );

  it.each(reservedOwnerIdCases)("rejects %s owned by the reserved id %s", (kind, ownerId) => {
    const account: LedgerAccountRef = {
      ownerType: "USER",
      ownerId,
      kind,
      currency: expectedCurrencyForKind(kind),
    };
    const candidate = validPosting();
    candidate.lines = [
      { account, amount: 1_000 },
      { account: SYSTEM_MAD, amount: -1_000 },
    ];

    expectLedgerValidationError(() => validatePosting(candidate));
  });

  it("rejects a user account with an empty owner id", () => {
    const candidate = validPosting();
    candidate.lines = [
      { account: { ...userAccount("", "USER_MAD") }, amount: 1_000 },
      { account: SYSTEM_MAD, amount: -1_000 },
    ];

    expectLedgerValidationError(() => validatePosting(candidate));
  });

  it.each([
    ["SYSTEM", { ...SYSTEM_MAD, ownerId: "not-system" }],
    [
      "PLATFORM",
      {
        ownerType: "PLATFORM",
        ownerId: "not-platform",
        kind: "PLATFORM_AM_ESCROW",
        currency: "AM",
      } satisfies LedgerAccountRef,
    ],
  ] as const)("rejects a %s account whose owner id is not the owner type", (_label, account) => {
    const candidate = validPosting();
    candidate.lines = [
      { account, amount: 1_000 },
      { account: userAccount("user-1", "USER_MAD"), amount: -1_000 },
    ];

    expectLedgerValidationError(() => validatePosting(candidate));
  });

  it("throws LedgerValidationError with the stable LEDGER_VALIDATION code", () => {
    const error = expectLedgerValidationError(() =>
      validatePosting({ ...validPosting(), referenceId: "" }),
    );

    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe("LEDGER_VALIDATION");
  });
});

describe("validatePosting properties", () => {
  it("accepts every non-zero balanced pair of safe integers", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
        fc.boolean(),
        (magnitude, positive) => {
          const amount = positive ? magnitude : -magnitude;
          const candidate = validPosting();
          candidate.lines = [
            { account: USER_MAD, amount },
            { account: SYSTEM_MAD, amount: -amount },
          ];

          expect(() => validatePosting(candidate)).not.toThrow();
        },
      ),
      { numRuns: 100 },
    );
  });
});
