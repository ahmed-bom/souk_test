import {
  createHash,
  timingSafeEqual as nodeTimingSafeEqual,
  randomBytes,
  randomUUID,
  scryptSync,
} from "node:crypto";

export const SCRYPT_PARAMS = {
  N: 32_768,
  r: 8,
  p: 1,
  saltBytes: 16,
  keyBytes: 64,
} as const;

// Node's 32 MiB default maxmem is too small for N=32768, r=8, so double the formula.
const SCRYPT_MAXMEM = 128 * SCRYPT_PARAMS.N * SCRYPT_PARAMS.r * 2;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

function decodeBase64Url(value: string): Buffer | undefined {
  if (!BASE64URL_PATTERN.test(value)) {
    return undefined;
  }
  const bytes = Buffer.from(value, "base64url");
  return bytes.toString("base64url") === value ? bytes : undefined;
}

export type Crypto = {
  randomToken(bytes?: number): string;
  randomSessionToken(): string;
  randomCsrfToken(): string;
  randomUuid(): string;
  sha256Hex(value: string): string;
  hashToken(value: string): string;
  timingSafeEqual(a: string, b: string): boolean;
  hashPassword(password: string): string;
  verifyPassword(password: string, stored: string): boolean;
};

export function createCrypto(): Crypto {
  const randomToken = (bytes = 32): string => randomBytes(bytes).toString("base64url");
  const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

  const scryptOptions = {
    N: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
    maxmem: SCRYPT_MAXMEM,
  } as const;

  return {
    randomToken,

    randomSessionToken() {
      return randomToken(32);
    },

    randomCsrfToken() {
      return randomToken(32);
    },

    randomUuid() {
      return randomUUID();
    },

    sha256Hex,

    hashToken: sha256Hex,

    timingSafeEqual(a, b) {
      const left = Buffer.from(a);
      const right = Buffer.from(b);
      if (left.length !== right.length) {
        return false;
      }
      return nodeTimingSafeEqual(left, right);
    },

    hashPassword(password) {
      const salt = randomBytes(SCRYPT_PARAMS.saltBytes);
      const hash = scryptSync(password, salt, SCRYPT_PARAMS.keyBytes, scryptOptions);
      return `scrypt$${SCRYPT_PARAMS.N}$${SCRYPT_PARAMS.r}$${SCRYPT_PARAMS.p}$${salt.toString("base64url")}$${hash.toString("base64url")}`;
    },

    verifyPassword(password, stored) {
      try {
        const parts = stored.split("$");
        if (parts.length !== 6) {
          return false;
        }
        const [algorithm, n, r, p, saltValue, hashValue] = parts;
        if (
          algorithm !== "scrypt" ||
          n !== String(SCRYPT_PARAMS.N) ||
          r !== String(SCRYPT_PARAMS.r) ||
          p !== String(SCRYPT_PARAMS.p) ||
          saltValue === undefined ||
          hashValue === undefined
        ) {
          return false;
        }
        const salt = decodeBase64Url(saltValue);
        const expected = decodeBase64Url(hashValue);
        if (
          salt === undefined ||
          expected === undefined ||
          salt.length !== SCRYPT_PARAMS.saltBytes ||
          expected.length !== SCRYPT_PARAMS.keyBytes
        ) {
          return false;
        }
        const actual = scryptSync(password, salt, SCRYPT_PARAMS.keyBytes, scryptOptions);
        return nodeTimingSafeEqual(actual, expected);
      } catch {
        return false;
      }
    },
  };
}
