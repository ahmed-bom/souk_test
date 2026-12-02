import { scryptSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createCrypto, SCRYPT_PARAMS } from "../../src/lib/crypto.js";

// M2-01 fixed contract (manager-defined):
// - `SCRYPT_PARAMS` is exactly { N: 32768, r: 8, p: 1, saltBytes: 16, keyBytes: 64 }.
// - `createCrypto()` returns the existing helpers plus randomSessionToken, randomCsrfToken,
//   hashToken, hashPassword, and verifyPassword.
// - Passwords are stored as `scrypt$32768$8$1$<salt>$<hash>`: salt and hash are unpadded
//   base64url, with a 16-byte salt and a 64-byte key derived by Node scrypt at N=2^15, r=8, p=1.
// - Session and CSRF tokens are 32 random bytes encoded as unpadded base64url.
// - Email/session tokens are stored only as their SHA-256 lowercase hex digest.
// - `verifyPassword` is timing-safe and returns false (never throws) for malformed stored values.
//
// These tests assert the public contract only. They never import internal helpers, and the
// password proof derives the stored bytes with node:crypto instead of hardcoding a hash.

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MANY = 100;

const crypto = createCrypto();

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function decodeBase64url(value: string): Buffer {
  return Buffer.from(value, "base64url");
}

type ParsedStoredHash = {
  algorithm: string;
  N: string;
  r: string;
  p: string;
  salt: string;
  hash: string;
};

function parseStoredHash(stored: string): ParsedStoredHash {
  const parts = stored.split("$");
  if (parts.length !== 6) {
    throw new Error(`Expected 6 '$'-separated fields, got ${parts.length}: ${stored}`);
  }
  const [algorithm, N, r, p, salt, hash] = parts;
  if (
    algorithm === undefined ||
    N === undefined ||
    r === undefined ||
    p === undefined ||
    salt === undefined ||
    hash === undefined
  ) {
    throw new Error(`Missing field in stored hash: ${stored}`);
  }
  return { algorithm, N, r, p, salt, hash };
}

describe("SCRYPT_PARAMS", () => {
  it("exports the exact scrypt parameters from the contract", () => {
    expect(SCRYPT_PARAMS).toEqual({ N: 32_768, r: 8, p: 1, saltBytes: 16, keyBytes: 64 });
  });
});

describe("password hashing", () => {
  const PASSWORD = "correct-horse-battery-staple-9f3a";
  const WRONG_SAME_LENGTH = "correct-horse-battery-staple-9f3b";
  const WRONG_DIFFERENT_LENGTH = "short-password";
  // Hash lazily and memoize: the whole file pays for only two scrypt hashes, yet every
  // test fails on its own (rather than being skipped by a failing suite hook) when the
  // contract is missing.
  let storedHash: string | undefined;
  let secondStoredHash: string | undefined;

  function firstStoredHash(): string {
    storedHash ??= crypto.hashPassword(PASSWORD);
    return storedHash;
  }

  function secondPasswordHash(): string {
    secondStoredHash ??= crypto.hashPassword(PASSWORD);
    return secondStoredHash;
  }

  function withFields(overrides: Partial<ParsedStoredHash>): string {
    const fields = { ...parseStoredHash(firstStoredHash()), ...overrides };
    return `${fields.algorithm}$${fields.N}$${fields.r}$${fields.p}$${fields.salt}$${fields.hash}`;
  }

  it("stores scrypt$32768$8$1$<salt>$<hash> with unpadded base64url components", () => {
    const stored = firstStoredHash();
    const parsed = parseStoredHash(stored);

    expect(stored.startsWith("scrypt$32768$8$1$")).toBe(true);
    expect(parsed.algorithm).toBe("scrypt");
    expect(parsed.N).toBe("32768");
    expect(parsed.r).toBe("8");
    expect(parsed.p).toBe("1");
    expect(parsed.salt).toMatch(BASE64URL);
    expect(parsed.hash).toMatch(BASE64URL);
    expect(parsed.salt).not.toContain("=");
    expect(parsed.hash).not.toContain("=");
    expect(decodeBase64url(parsed.salt)).toHaveLength(16);
    expect(decodeBase64url(parsed.hash)).toHaveLength(64);
    expect(stored).not.toContain(PASSWORD);
  });

  it("uses a fresh salt for every hash and both hashes verify", () => {
    const firstStored = firstStoredHash();
    const secondStored = secondPasswordHash();
    const first = parseStoredHash(firstStored);
    const second = parseStoredHash(secondStored);

    expect(firstStored).not.toBe(secondStored);
    expect(first.salt).not.toBe(second.salt);
    expect(decodeBase64url(first.salt)).not.toEqual(decodeBase64url(second.salt));
    expect(crypto.verifyPassword(PASSWORD, firstStored)).toBe(true);
    expect(crypto.verifyPassword(PASSWORD, secondStored)).toBe(true);
  });

  it("re-derives the stored bytes with node scrypt at N=32768, r=8, p=1", () => {
    const parsed = parseStoredHash(firstStoredHash());
    const N = Number(parsed.N);
    const r = Number(parsed.r);
    const p = Number(parsed.p);

    expect({ N, r, p }).toEqual({ N: 32_768, r: 8, p: 1 });

    const salt = decodeBase64url(parsed.salt);
    const expected = decodeBase64url(parsed.hash);
    expect(salt).toHaveLength(SCRYPT_PARAMS.saltBytes);
    expect(expected).toHaveLength(SCRYPT_PARAMS.keyBytes);

    const derived = scryptSync(PASSWORD, salt, SCRYPT_PARAMS.keyBytes, {
      N,
      r,
      p,
      maxmem: 128 * N * r * 2,
    });
    expect(derived.equals(expected)).toBe(true);
  });

  it("accepts the correct password", () => {
    expect(crypto.verifyPassword(PASSWORD, firstStoredHash())).toBe(true);
  });

  it("rejects wrong passwords of the same and different lengths", () => {
    expect(WRONG_SAME_LENGTH).toHaveLength(PASSWORD.length);
    expect(crypto.verifyPassword(WRONG_SAME_LENGTH, firstStoredHash())).toBe(false);
    expect(crypto.verifyPassword(WRONG_DIFFERENT_LENGTH, firstStoredHash())).toBe(false);
  });

  const malformedCases: ReadonlyArray<{ label: string; build: () => string }> = [
    { label: "an empty stored value", build: () => "" },
    { label: "a bare algorithm", build: () => "scrypt" },
    { label: "too few fields", build: () => "scrypt$32768$8$1$onlysalt" },
    { label: "too many fields", build: () => `${firstStoredHash()}$extra` },
    { label: "a non-numeric N", build: () => withFields({ N: "abc" }) },
    { label: "a non-numeric r", build: () => withFields({ r: "abc" }) },
    { label: "a non-numeric p", build: () => withFields({ p: "abc" }) },
    { label: "an unknown algorithm", build: () => withFields({ algorithm: "bcrypt" }) },
    {
      label: "invalid base64url characters in the salt",
      build: () => withFields({ salt: `${parseStoredHash(firstStoredHash()).salt}!` }),
    },
    {
      label: "base64url padding in the salt",
      build: () => withFields({ salt: `${parseStoredHash(firstStoredHash()).salt}=` }),
    },
    {
      label: "a wrong salt length",
      build: () => withFields({ salt: base64url(new Uint8Array(8)) }),
    },
    {
      label: "a wrong hash length",
      build: () => withFields({ hash: base64url(new Uint8Array(32)) }),
    },
    {
      label: "a tampered hash",
      build: () => {
        const hash = Buffer.from(decodeBase64url(parseStoredHash(firstStoredHash()).hash));
        hash[0] = hash.readUInt8(0) ^ 0xff;
        return withFields({ hash: base64url(hash) });
      },
    },
    { label: "a tampered N", build: () => withFields({ N: "16384" }) },
    { label: "a tampered r", build: () => withFields({ r: "4" }) },
    { label: "a tampered p", build: () => withFields({ p: "2" }) },
  ];

  for (const malformed of malformedCases) {
    it(`returns false without throwing for ${malformed.label}`, () => {
      const stored = malformed.build();
      let result: boolean | undefined;
      let thrown: unknown;
      try {
        result = crypto.verifyPassword(PASSWORD, stored);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, `verifyPassword threw for ${JSON.stringify(stored)}`).toBeUndefined();
      expect(result, `verifyPassword result for ${JSON.stringify(stored)}`).toBe(false);
    });
  }

  it("does not store the plaintext password or token", () => {
    const token = "email-token-plaintext-Must-Not-Be-Stored";
    const tokenHash = crypto.hashToken(token);

    expect(firstStoredHash()).not.toContain(PASSWORD);
    expect(tokenHash).not.toBe(token);
    expect(tokenHash).not.toContain(token);
    expect(tokenHash).toMatch(SHA256_HEX);
  });
});

describe("random tokens", () => {
  it("generates unique unpadded base64url session tokens of 32 bytes", () => {
    const tokens = Array.from({ length: MANY }, () => crypto.randomSessionToken());

    for (const token of tokens) {
      expect(token).toMatch(BASE64URL);
      expect(token).not.toContain("=");
      expect(decodeBase64url(token)).toHaveLength(32);
    }
    expect(new Set(tokens).size).toBe(tokens.length);
  });

  it("generates unique unpadded base64url CSRF tokens of 32 bytes", () => {
    const tokens = Array.from({ length: MANY }, () => crypto.randomCsrfToken());

    for (const token of tokens) {
      expect(token).toMatch(BASE64URL);
      expect(token).not.toContain("=");
      expect(decodeBase64url(token)).toHaveLength(32);
    }
    expect(new Set(tokens).size).toBe(tokens.length);
  });

  it("defaults randomToken to 32 bytes and honors an explicit byte count", () => {
    const defaultToken = crypto.randomToken();
    expect(defaultToken).toMatch(BASE64URL);
    expect(defaultToken).not.toContain("=");
    expect(decodeBase64url(defaultToken)).toHaveLength(32);

    const shortToken = crypto.randomToken(8);
    expect(shortToken).toMatch(BASE64URL);
    expect(shortToken).not.toContain("=");
    expect(decodeBase64url(shortToken)).toHaveLength(8);
    expect(shortToken).not.toBe(defaultToken);
  });
});

describe("hashToken", () => {
  it("returns a deterministic 64-character lowercase SHA-256 hex digest", () => {
    const token = crypto.randomSessionToken();
    const first = crypto.hashToken(token);
    const second = crypto.hashToken(token);

    expect(first).toMatch(SHA256_HEX);
    expect(first).toBe(first.toLowerCase());
    expect(first).toBe(second);
    expect(first).toBe(crypto.sha256Hex(token));
    expect(first).not.toBe(token);
  });

  it("matches the M1-08 SHA-256 vectors for 'abc' and the empty string", () => {
    expect(crypto.sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(crypto.sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(crypto.hashToken("abc")).toBe(crypto.sha256Hex("abc"));
    expect(crypto.hashToken("")).toBe(crypto.sha256Hex(""));
  });
});

describe("timingSafeEqual", () => {
  it("is true only for equal strings and false for mismatched lengths", () => {
    expect(crypto.timingSafeEqual("secret-value", "secret-value")).toBe(true);
    expect(crypto.timingSafeEqual("secret-value", "secret-valuf")).toBe(false);
    expect(crypto.timingSafeEqual("short", "longer")).toBe(false);
  });
});

describe("randomUuid", () => {
  it("returns unique version-4 UUIDs", () => {
    const uuids = Array.from({ length: MANY }, () => crypto.randomUuid());

    for (const uuid of uuids) {
      expect(uuid).toMatch(UUID_V4);
    }
    expect(new Set(uuids).size).toBe(uuids.length);
  });
});

describe("createCrypto", () => {
  it("returns every method in the M2-01 contract", () => {
    const methods = [
      "randomToken",
      "randomSessionToken",
      "randomCsrfToken",
      "randomUuid",
      "sha256Hex",
      "hashToken",
      "timingSafeEqual",
      "hashPassword",
      "verifyPassword",
    ] as const;

    for (const method of methods) {
      expect(typeof crypto[method], method).toBe("function");
    }
  });
});
