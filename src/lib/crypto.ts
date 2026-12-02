import {
  createHash,
  timingSafeEqual as nodeTimingSafeEqual,
  randomBytes,
  randomUUID,
} from "node:crypto";

export type Crypto = {
  randomToken(bytes?: number): string;
  sha256Hex(value: string): string;
  timingSafeEqual(a: string, b: string): boolean;
  randomUuid(): string;
};

export function createCrypto(): Crypto {
  return {
    randomToken(bytes = 32) {
      return randomBytes(bytes).toString("base64url");
    },

    sha256Hex(value) {
      return createHash("sha256").update(value).digest("hex");
    },

    timingSafeEqual(a, b) {
      const left = Buffer.from(a);
      const right = Buffer.from(b);
      if (left.length !== right.length) {
        return false;
      }
      return nodeTimingSafeEqual(left, right);
    },

    randomUuid() {
      return randomUUID();
    },
  };
}
