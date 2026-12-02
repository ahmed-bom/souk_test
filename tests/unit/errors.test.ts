import { describe, expect, it } from "vitest";
import {
  AppError,
  appError,
  ERROR_CODES,
  ERROR_HTTP_STATUS,
  ERROR_MESSAGES_FR,
  type ErrorCode,
  isAppError,
} from "../../src/domain/errors.js";
import {
  type ErrorEnvelope,
  errorResponse,
  toHttpError,
} from "../../src/http/middleware/error-handler.js";
import { InsufficientFundsError } from "../../src/services/ledger.service.js";

// M1-08 fixed contract (manager-defined):
// - ERROR_CODES lists exactly the nineteen stable codes in docs/API.md §1.4.
// - ERROR_HTTP_STATUS maps every code to the documented status.
// - ERROR_MESSAGES_FR holds a non-empty French message for every code.
// - appError builds tagged AppError values with a stable code, French message, and details.
// - toHttpError maps AppError values by code, other values with a recognized string code by
//   that code, and everything else to a generic 500 INTERNAL_ERROR without leaking internals.
// - errorResponse returns a JSON Response with the mapped status and envelope.
//
// These tests are pure: no database, no HTTP server, no mocks of the error model.

const DOCUMENTED_CODES = [
  "VALIDATION_ERROR",
  "MALFORMED_REQUEST",
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "CSRF_INVALID",
  "EMAIL_NOT_VERIFIED",
  "KYC_REQUIRED",
  "ACCOUNT_SUSPENDED",
  "NOT_FOUND",
  "DEMO_DISABLED",
  "CONFLICT",
  "EMAIL_TAKEN",
  "INSUFFICIENT_FUNDS",
  "OFFER_EXPIRED",
  "COUNTER_EXPIRED",
  "DUPLICATE_OFFER",
  "IDEMPOTENCY_CONFLICT",
  "RATE_LIMITED",
  "INTERNAL_ERROR",
] as const;

const DOCUMENTED_STATUS = {
  VALIDATION_ERROR: 422,
  MALFORMED_REQUEST: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  CSRF_INVALID: 403,
  EMAIL_NOT_VERIFIED: 403,
  KYC_REQUIRED: 403,
  ACCOUNT_SUSPENDED: 403,
  NOT_FOUND: 404,
  DEMO_DISABLED: 404,
  CONFLICT: 409,
  EMAIL_TAKEN: 409,
  INSUFFICIENT_FUNDS: 409,
  OFFER_EXPIRED: 409,
  COUNTER_EXPIRED: 409,
  DUPLICATE_OFFER: 409,
  IDEMPOTENCY_CONFLICT: 409,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
} as const satisfies Record<ErrorCode, number>;

describe("error codes", () => {
  it("lists exactly the nineteen documented codes in contract order", () => {
    expect(DOCUMENTED_CODES).toHaveLength(19);
    expect(ERROR_CODES).toEqual(DOCUMENTED_CODES);
  });

  it("maps every code to the documented HTTP status", () => {
    expect(Object.keys(ERROR_HTTP_STATUS).sort()).toEqual([...ERROR_CODES].sort());

    for (const code of ERROR_CODES) {
      expect(ERROR_HTTP_STATUS[code]).toBe(DOCUMENTED_STATUS[code]);
    }
  });

  it("has a non-empty French message for every code", () => {
    expect(Object.keys(ERROR_MESSAGES_FR).sort()).toEqual([...ERROR_CODES].sort());

    for (const code of ERROR_CODES) {
      const message = ERROR_MESSAGES_FR[code];
      expect(typeof message).toBe("string");
      expect(message.trim().length).toBeGreaterThan(0);
      expect(message).not.toBe(code);
    }
  });
});

describe("AppError", () => {
  it("builds tagged errors with default French messages", () => {
    const error = appError("NOT_FOUND");

    expect(error).toBeInstanceOf(AppError);
    expect(error).toBeInstanceOf(Error);
    expect(error._tag).toBe("AppError");
    expect(error.code).toBe("NOT_FOUND");
    expect(error.message).toBe(ERROR_MESSAGES_FR.NOT_FOUND);
    expect(isAppError(error)).toBe(true);
  });

  it("carries details and an explicit message when supplied", () => {
    const error = appError("VALIDATION_ERROR", { field: "email" }, "Adresse e-mail invalide.");

    expect(error.code).toBe("VALIDATION_ERROR");
    expect(error.details).toEqual({ field: "email" });
    expect(error.message).toBe("Adresse e-mail invalide.");
    expect(isAppError(error)).toBe(true);
  });

  it("supports constructing the tagged class directly", () => {
    const error = new AppError({ code: "CONFLICT", message: "Conflit d'état." });

    expect(error._tag).toBe("AppError");
    expect(error.code).toBe("CONFLICT");
    expect(error.message).toBe("Conflit d'état.");
    expect(isAppError(error)).toBe(true);
  });

  it("rejects values that are not AppError instances", () => {
    expect(isAppError(new Error("boom"))).toBe(false);
    expect(isAppError(new InsufficientFundsError())).toBe(false);
    expect(isAppError({ code: "NOT_FOUND", message: "Introuvable." })).toBe(false);
    expect(isAppError("AppError")).toBe(false);
    expect(isAppError(null)).toBe(false);
    expect(isAppError(undefined)).toBe(false);
  });
});

describe("toHttpError", () => {
  it("maps every AppError by code and preserves details, message, and request id", () => {
    for (const code of ERROR_CODES) {
      const requestId = `req-${code}`;
      const details = { code };
      const mapped = toHttpError(appError(code, details), requestId);

      expect(mapped.status).toBe(DOCUMENTED_STATUS[code]);
      expect(mapped.body.error).toEqual({
        code,
        message: ERROR_MESSAGES_FR[code],
        details,
        request_id: requestId,
      });
    }
  });

  it("uses an empty details object when the AppError has none", () => {
    const mapped = toHttpError(appError("NOT_FOUND"), "req-no-details");

    expect(mapped.body.error.details).toEqual({});
  });

  it("preserves an explicit AppError message", () => {
    const mapped = toHttpError(
      appError("VALIDATION_ERROR", { field: "email" }, "Adresse e-mail invalide."),
      "req-custom-message",
    );

    expect(mapped).toEqual({
      status: 422,
      body: {
        error: {
          code: "VALIDATION_ERROR",
          message: "Adresse e-mail invalide.",
          details: { field: "email" },
          request_id: "req-custom-message",
        },
      },
    });
  });

  it("maps a non-AppError with a recognized code by that code", () => {
    const insufficient = toHttpError(new InsufficientFundsError(), "req-funds");

    expect(insufficient.status).toBe(409);
    expect(insufficient.body.error).toEqual({
      code: "INSUFFICIENT_FUNDS",
      message: ERROR_MESSAGES_FR.INSUFFICIENT_FUNDS,
      details: {},
      request_id: "req-funds",
    });
  });

  it("maps a plain object with a recognized code by that code", () => {
    const mapped = toHttpError({ code: "NOT_FOUND" }, "req-object");

    expect(mapped.status).toBe(404);
    expect(mapped.body.error).toEqual({
      code: "NOT_FOUND",
      message: ERROR_MESSAGES_FR.NOT_FOUND,
      details: {},
      request_id: "req-object",
    });
  });

  it("maps unknown thrown values to a generic 500 without leaking internals", () => {
    const secret = "TOP_SECRET_INTERNAL_DETAIL";
    const values: unknown[] = [
      new Error(`database failed at /srv/souk/${secret}`),
      secret,
      { code: "NOT_A_REAL_CODE", message: secret },
      { code: 42, message: secret },
      { message: secret },
      {},
      null,
      undefined,
    ];

    for (const [index, value] of values.entries()) {
      const requestId = `req-unknown-${index}`;
      const mapped = toHttpError(value, requestId);

      expect(mapped.status).toBe(500);
      expect(mapped.body.error).toEqual({
        code: "INTERNAL_ERROR",
        message: ERROR_MESSAGES_FR.INTERNAL_ERROR,
        details: {},
        request_id: requestId,
      });

      const serialized = JSON.stringify(mapped.body);
      expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain("/srv/souk");
      expect(serialized).not.toContain("stack");
    }
  });
});

describe("errorResponse", () => {
  it("returns a JSON Response with the mapped status and envelope", async () => {
    const response = errorResponse(appError("FORBIDDEN", { reason: "role" }), "req-response");

    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(403);
    expect(response.headers.get("content-type")).toContain("application/json");

    const body = (await response.json()) as ErrorEnvelope;
    expect(body).toEqual({
      error: {
        code: "FORBIDDEN",
        message: ERROR_MESSAGES_FR.FORBIDDEN,
        details: { reason: "role" },
        request_id: "req-response",
      },
    });
  });

  it("returns an internal error Response without leaking unknown throws", async () => {
    const secret = "TOP_SECRET_RESPONSE_LEAK";
    const response = errorResponse(new Error(secret), "req-response-unknown");

    expect(response.status).toBe(500);
    expect(response.headers.get("content-type")).toContain("application/json");

    const text = await response.text();
    expect(text).not.toContain(secret);
    expect(text).not.toContain("stack");
    expect(JSON.parse(text)).toEqual({
      error: {
        code: "INTERNAL_ERROR",
        message: ERROR_MESSAGES_FR.INTERNAL_ERROR,
        details: {},
        request_id: "req-response-unknown",
      },
    });
  });
});
