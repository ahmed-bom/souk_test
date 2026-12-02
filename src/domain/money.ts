declare const minorUnitsBrand: unique symbol;

export type MinorUnits = number & { readonly [minorUnitsBrand]: true };

export const MINOR_PER_AM = 100;
export const MINOR_PER_MAD = 100;

const THOUSANDS_SEPARATORS = /[. \u00a0\u202f]/g;
const AMOUNT_PATTERN = /^(\d+|\d{1,3}(?:[. \u00a0\u202f]\d{3})+)(?:,(\d{1,2}))?$/;
const UNIT_SUFFIX = /\s*(?:AM|MAD)$/i;

const AM_FORMAT = new Intl.NumberFormat("fr-MA", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function fromWholeUnits(value: number): MinorUnits {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("amount must be a non-negative safe integer");
  }

  const minor = value * 100;
  if (!Number.isSafeInteger(minor)) {
    throw new RangeError("amount exceeds the safe minor-unit range");
  }

  return minor as MinorUnits;
}

export function am(value: number): MinorUnits {
  return fromWholeUnits(value);
}

export function mad(value: number): MinorUnits {
  return fromWholeUnits(value);
}

export function fromMinor(value: number): MinorUnits {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("minor units must be a non-negative safe integer");
  }

  return value as MinorUnits;
}

export function parseAmount(input: string): MinorUnits {
  const amount = input.trim().replace(UNIT_SUFFIX, "");
  const match = AMOUNT_PATTERN.exec(amount);
  if (match === null) {
    throw new RangeError(`invalid amount: ${input}`);
  }

  const [, whole = "", fraction = ""] = match;
  const digits = whole.replace(THOUSANDS_SEPARATORS, "");
  const minor = Number(digits) * MINOR_PER_AM + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(minor)) {
    throw new RangeError(`amount exceeds the safe minor-unit range: ${input}`);
  }

  return minor as MinorUnits;
}

export function formatAm(value: MinorUnits): string {
  return `${AM_FORMAT.format(value / 100)} AM`;
}

export function formatMad(value: MinorUnits): string {
  return `${AM_FORMAT.format(value / 100)} MAD`;
}

export function add(left: MinorUnits, right: MinorUnits): MinorUnits {
  return (left + right) as MinorUnits;
}

export function subtract(left: MinorUnits, right: MinorUnits): MinorUnits {
  return (left - right) as MinorUnits;
}

export function min(left: MinorUnits, right: MinorUnits): MinorUnits {
  return (left < right ? left : right) as MinorUnits;
}

export function max(left: MinorUnits, right: MinorUnits): MinorUnits {
  return (left > right ? left : right) as MinorUnits;
}

export function isZero(value: MinorUnits): boolean {
  return value === 0;
}

export function isPositive(value: MinorUnits): boolean {
  return value > 0;
}

export const MIN_ASK_AM = am(10);
export const MAX_ASK_AM = am(500_000);
export const MAX_SHIPPING_AM = am(500);
