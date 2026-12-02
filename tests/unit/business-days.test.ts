import { describe, expect, it } from "vitest";
import {
  addBusinessDays,
  CASABLANCA_TIME_ZONE,
  isBusinessDay,
  isWeekend,
} from "../../src/domain/business-days.js";

// M1-07 fixed contract (manager-defined):
// - Saturday and Sunday are non-business days in Africa/Casablanca; Monday-Friday are business days.
// - addBusinessDays advances by calendar days (24h each) and counts business days only.
// - The instant's clock time is preserved except across real timezone changes.
// - days must be a non-negative integer; negatives, fractions, and NaN are rejected.
//
// All fixed dates are outside Ramadan, so Africa/Casablanca is UTC+1 and the results are stable.
// The fixed week is Monday 2026-01-12 through Sunday 2026-01-18.

const DAY_MS = 24 * 60 * 60 * 1000;

const MONDAY = Date.UTC(2026, 0, 12, 12);
const TUESDAY = Date.UTC(2026, 0, 13, 12);
const WEDNESDAY = Date.UTC(2026, 0, 14, 12);
const THURSDAY = Date.UTC(2026, 0, 15, 12);
const FRIDAY = Date.UTC(2026, 0, 16, 12);
const SATURDAY = Date.UTC(2026, 0, 17, 12);
const SUNDAY = Date.UTC(2026, 0, 18, 12);
const NEXT_MONDAY = Date.UTC(2026, 0, 19, 12);
const NEXT_WEDNESDAY = Date.UTC(2026, 0, 21, 12);
const NEXT_FRIDAY = Date.UTC(2026, 0, 23, 12);

const WEEK = [
  { label: "Monday", epochMs: MONDAY, weekend: false },
  { label: "Tuesday", epochMs: TUESDAY, weekend: false },
  { label: "Wednesday", epochMs: WEDNESDAY, weekend: false },
  { label: "Thursday", epochMs: THURSDAY, weekend: false },
  { label: "Friday", epochMs: FRIDAY, weekend: false },
  { label: "Saturday", epochMs: SATURDAY, weekend: true },
  { label: "Sunday", epochMs: SUNDAY, weekend: true },
] as const;

describe("isWeekend and isBusinessDay", () => {
  it("exports the fixed Casablanca time zone identifier", () => {
    expect(CASABLANCA_TIME_ZONE).toBe("Africa/Casablanca");
  });

  it.each(WEEK)("classifies $label in the fixed week", ({ epochMs, weekend }) => {
    expect(isWeekend(epochMs)).toBe(weekend);
    expect(isBusinessDay(epochMs)).toBe(!weekend);
  });

  it("classifies the local weekday in Casablanca, not the UTC weekday", () => {
    // 2026-01-17 23:30 UTC is Sunday 00:30 in Casablanca (UTC+1 outside Ramadan).
    // A UTC-based implementation would wrongly call this a business day.
    const casablancaSunday = Date.UTC(2026, 0, 17, 23, 30);
    expect(isWeekend(casablancaSunday)).toBe(true);
    expect(isBusinessDay(casablancaSunday)).toBe(false);

    // 2026-01-18 23:30 UTC is Monday 00:30 in Casablanca.
    // A UTC-based implementation would wrongly call this a weekend.
    const casablancaMonday = Date.UTC(2026, 0, 18, 23, 30);
    expect(isWeekend(casablancaMonday)).toBe(false);
    expect(isBusinessDay(casablancaMonday)).toBe(true);
  });
});

describe("addBusinessDays", () => {
  it("returns the same instant when adding zero business days", () => {
    expect(addBusinessDays(FRIDAY, 0)).toBe(FRIDAY);
  });

  it("moves Thursday to Friday for one business day", () => {
    expect(addBusinessDays(THURSDAY, 1)).toBe(FRIDAY);
  });

  it("moves Friday to Monday for one business day", () => {
    expect(addBusinessDays(FRIDAY, 1)).toBe(NEXT_MONDAY);
    expect(addBusinessDays(FRIDAY, 1) - FRIDAY).toBe(3 * DAY_MS);
  });

  it("moves Friday to Wednesday for three business days", () => {
    expect(addBusinessDays(FRIDAY, 3)).toBe(NEXT_WEDNESDAY);
  });

  it("moves Saturday to Monday for one business day", () => {
    expect(addBusinessDays(SATURDAY, 1)).toBe(NEXT_MONDAY);
  });

  it("moves Sunday to Monday for one business day", () => {
    expect(addBusinessDays(SUNDAY, 1)).toBe(NEXT_MONDAY);
  });

  it("counts multiple business days across weekends", () => {
    expect(addBusinessDays(FRIDAY, 5)).toBe(NEXT_FRIDAY);
    expect(addBusinessDays(MONDAY, 5)).toBe(NEXT_MONDAY);
    expect(addBusinessDays(SATURDAY, 5)).toBe(NEXT_FRIDAY);
  });

  it("preserves the time of day", () => {
    // Friday 2026-01-16 09:30:45.123 UTC = 10:30:45.123 in Casablanca.
    const fridayWithTime = Date.UTC(2026, 0, 16, 9, 30, 45, 123);
    const expectedMonday = Date.UTC(2026, 0, 19, 9, 30, 45, 123);

    expect(addBusinessDays(fridayWithTime, 1)).toBe(expectedMonday);
    expect(addBusinessDays(fridayWithTime, 1) - fridayWithTime).toBe(3 * DAY_MS);
  });

  it.each([-1, -3, 1.5, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "rejects the invalid day count %s",
    (days) => {
      expect(() => addBusinessDays(FRIDAY, days)).toThrow();
    },
  );
});
