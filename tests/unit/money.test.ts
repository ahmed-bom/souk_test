import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  add,
  am,
  formatAm,
  formatMad,
  fromMinor,
  isPositive,
  isZero,
  MAX_ASK_AM,
  MAX_SHIPPING_AM,
  MIN_ASK_AM,
  MINOR_PER_AM,
  MINOR_PER_MAD,
  mad,
  max,
  min,
  parseAmount,
  subtract,
} from "../../src/domain/money.js";

const frMa = new Intl.NumberFormat("fr-MA", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

describe("money units", () => {
  it("uses 100 minor units per AM and per MAD", () => {
    expect(MINOR_PER_AM).toBe(100);
    expect(MINOR_PER_MAD).toBe(100);
    expect(am(0)).toBe(0);
    expect(am(1)).toBe(100);
    expect(am(400)).toBe(40000);
    expect(mad(0)).toBe(0);
    expect(mad(1)).toBe(100);
    expect(mad(400)).toBe(40000);
  });

  it("builds validated integer minor units with fromMinor", () => {
    expect(fromMinor(0)).toBe(0);
    expect(fromMinor(1)).toBe(1);
    expect(fromMinor(40050)).toBe(40050);
    expect(fromMinor(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it.each([
    -1,
    -0.5,
    0.5,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    2 ** 53,
  ])("rejects am(%s) for non-whole or unsafe input", (value) => {
    expect(() => am(value)).toThrow();
  });

  it.each([
    -1,
    -0.5,
    0.5,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    2 ** 53,
  ])("rejects mad(%s) for non-whole or unsafe input", (value) => {
    expect(() => mad(value)).toThrow();
  });

  it("rejects AM and MAD amounts whose minor value would be unsafe", () => {
    const tooManyWholeUnits = Math.floor(Number.MAX_SAFE_INTEGER / 100) + 1;

    expect(() => am(tooManyWholeUnits)).toThrow();
    expect(() => mad(tooManyWholeUnits)).toThrow();
  });

  it.each([-1, -0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2 ** 53])(
    "rejects fromMinor(%s) for non-integer or unsafe input",
    (value) => {
      expect(() => fromMinor(value)).toThrow();
    },
  );
});

describe("parseAmount", () => {
  it.each([
    ["0", 0],
    ["400", 40000],
    ["400,0", 40000],
    ["400,5", 40050],
    ["400,50", 40050],
    ["0,01", 1],
    ["1 000", 100000],
    ["1 000,5", 100050],
    ["1 000,50", 100050],
    ["500000", 50000000],
  ] as const)("parses %j as %i minor units", (input, expectedMinor) => {
    expect(parseAmount(input)).toBe(expectedMinor);
  });

  it.each([
    "",
    "   ",
    "-1",
    "-0,5",
    "abc",
    "12a",
    "AM",
    "MAD",
    "1,",
    ",5",
    "1,,5",
    "1,234",
    "0,001",
    "1 000,",
    "NaN",
    "Infinity",
  ])("rejects invalid input %j", (input) => {
    expect(() => parseAmount(input)).toThrow();
  });

  it("rejects amounts beyond the safe integer range", () => {
    expect(() => parseAmount("90071992547409,92")).toThrow();
  });
});

describe("formatAm and formatMad", () => {
  it.each([0, 1, 40000, 40050, 123456, 123456789])(
    "formats %i minor units with fr-MA and the correct unit",
    (minor) => {
      const value = fromMinor(minor);

      expect(formatAm(value)).toBe(`${frMa.format(minor / 100)} AM`);
      expect(formatMad(value)).toBe(`${frMa.format(minor / 100)} MAD`);
      expect(formatAm(value).endsWith(" AM")).toBe(true);
      expect(formatMad(value).endsWith(" MAD")).toBe(true);
    },
  );

  it.each([0, 1, 40000, 40050, 123456, 123456789])(
    "round-trips formatted minor value %i through parseAmount",
    (minor) => {
      const value = fromMinor(minor);

      expect(parseAmount(formatAm(value))).toBe(value);
      expect(parseAmount(formatMad(value))).toBe(value);
    },
  );
});

describe("money arithmetic", () => {
  it("adds minor units exactly", () => {
    expect(add(am(1), am(2))).toBe(am(3));
    expect(add(fromMinor(40050), fromMinor(1))).toBe(fromMinor(40051));
  });

  it("subtracts minor units exactly and may return a negative value", () => {
    expect(subtract(am(5), am(2))).toBe(am(3));
    expect(subtract(am(2), am(5))).toBe(-300);
    expect(subtract(fromMinor(1), fromMinor(2))).toBe(-1);
  });

  it("returns the minimum and maximum of two values", () => {
    expect(min(am(3), am(5))).toBe(am(3));
    expect(max(am(3), am(5))).toBe(am(5));
    expect(min(am(5), am(5))).toBe(am(5));
    expect(max(am(5), am(5))).toBe(am(5));
  });

  it("recognizes zero and positive values", () => {
    expect(isZero(am(0))).toBe(true);
    expect(isZero(am(1))).toBe(false);
    expect(isZero(subtract(am(1), am(1)))).toBe(true);
    expect(isPositive(am(1))).toBe(true);
    expect(isPositive(am(0))).toBe(false);
    expect(isPositive(subtract(am(0), am(1)))).toBe(false);
  });
});

describe("listing bounds", () => {
  it("exposes the PLAN §5.2 ask and shipping bounds", () => {
    expect(MIN_ASK_AM).toBe(am(10));
    expect(MAX_ASK_AM).toBe(am(500_000));
    expect(MAX_SHIPPING_AM).toBe(am(500));
  });

  it("places one unit outside each inclusive bound", () => {
    // M1-05 exports the bounds; the listing service applies them to input.
    expect(subtract(MIN_ASK_AM, am(1))).toBe(am(9));
    expect(add(MAX_ASK_AM, am(1))).toBe(am(500_001));
    expect(subtract(MAX_SHIPPING_AM, am(1))).toBe(am(499));
    expect(add(MAX_SHIPPING_AM, am(1))).toBe(am(501));
  });
});

describe("money properties", () => {
  it("add, min, and max stay non-negative for non-negative safe inputs", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 50_000_000 }),
        fc.integer({ min: 0, max: 50_000_000 }),
        (a, b) => {
          const left = fromMinor(a);
          const right = fromMinor(b);
          const sum = add(left, right);

          expect(sum).toBe(a + b);
          expect(min(left, right)).toBe(Math.min(a, b));
          expect(max(left, right)).toBe(Math.max(a, b));
          expect(sum).toBeGreaterThanOrEqual(0);
          expect(min(left, right)).toBeGreaterThanOrEqual(0);
          expect(max(left, right)).toBeGreaterThanOrEqual(0);
        },
      ),
    );
  });

  it("parses non-negative whole AM amounts into non-negative minor units", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 500_000 }), (units) => {
        const parsed = parseAmount(String(units));

        expect(parsed).toBe(am(units));
        expect(parsed).toBeGreaterThanOrEqual(0);
      }),
    );
  });

  it("round-trips non-negative formatted amounts through parseAmount", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1_000_000_000 }), (minor) => {
        const value = fromMinor(minor);

        expect(parseAmount(formatAm(value))).toBe(value);
        expect(parseAmount(formatMad(value))).toBe(value);
      }),
    );
  });
});
