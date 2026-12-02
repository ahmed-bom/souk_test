export const CASABLANCA_TIME_ZONE = "Africa/Casablanca";

const DAY_MS = 24 * 60 * 60 * 1000;

const WEEKDAY_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: CASABLANCA_TIME_ZONE,
  weekday: "short",
});

function localWeekday(epochMs: number): string {
  const part = WEEKDAY_FORMAT.formatToParts(epochMs).find((value) => value.type === "weekday");
  if (part === undefined) {
    throw new Error("Unable to determine the Casablanca weekday");
  }
  return part.value;
}

export function isWeekend(epochMs: number): boolean {
  const weekday = localWeekday(epochMs);
  return weekday === "Sat" || weekday === "Sun";
}

export function isBusinessDay(epochMs: number): boolean {
  return !isWeekend(epochMs);
}

export function addBusinessDays(epochMs: number, days: number): number {
  if (!Number.isSafeInteger(days) || days < 0) {
    throw new RangeError("days must be a non-negative safe integer");
  }

  if (days === 0) {
    return epochMs;
  }

  let cursor = epochMs;
  let remaining = days;
  while (remaining > 0) {
    cursor += DAY_MS;
    if (isBusinessDay(cursor)) {
      remaining -= 1;
    }
  }

  return cursor;
}
