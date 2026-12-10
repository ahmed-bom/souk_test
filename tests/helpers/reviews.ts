/**
 * Shared review read contract from `docs/API.md` §8. These helpers only describe the
 * documented JSON shape; they do not touch production code or the database.
 */

export const REVIEW_KEYS = ["comment", "created_at", "id", "rating"].sort();

export type Review = {
  id: string;
  rating: number;
  comment: string | null;
  created_at: number;
};

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function onlyKey(record: Record<string, unknown>, key: string, label: string): unknown {
  if (Object.keys(record).length !== 1 || !(key in record)) {
    throw new Error(`${label} must be exactly { "${key}": ... }`);
  }
  return record[key];
}

/**
 * `docs/API.md` §8 pins the create response to exactly
 * `{ "data": { "review": { "id", "rating", "comment", "created_at" } } }`.
 */
export function unwrapReview(body: unknown): Review {
  const root = asRecord(body, "Review response");
  const data = asRecord(onlyKey(root, "data", "Review response"), "Review response data");
  const review = asRecord(
    onlyKey(data, "review", "Review response data"),
    "Review response review",
  );
  return review as Review;
}
