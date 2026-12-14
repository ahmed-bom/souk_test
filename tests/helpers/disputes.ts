/**
 * Shared dispute read contract from `docs/API.md` §9. These helpers only describe the
 * documented JSON shape; they do not touch production code or the database.
 */

import type { OrderDetail } from "./orders.js";

export const DISPUTE_KEYS = [
  "description",
  "id",
  "opened_at",
  "opened_by",
  "order",
  "order_id",
  "reason",
  "resolution",
  "resolution_note",
  "resolved_at",
  "resolved_by",
  "resolved_by_name",
  "status",
].sort();

export const DISPUTE_ORDER_KEYS = [
  "buyer_id",
  "buyer_name",
  "created_at",
  "delivered_at",
  "dispute_window_ends_at",
  "fee_am",
  "id",
  "item_price_am",
  "listing_id",
  "listing_title",
  "seller_id",
  "seller_name",
  "shipping_am",
  "status",
  "total_am",
].sort();

/** The smaller dispute object embedded in an order detail (`docs/API.md` §8). */
export const ORDER_DETAIL_DISPUTE_KEYS = [
  "description",
  "id",
  "opened_at",
  "reason",
  "resolution",
  "resolution_note",
  "resolved_at",
  "status",
].sort();

export type DisputeOrderSummary = {
  id: string;
  listing_id: string;
  listing_title: string;
  buyer_id: string;
  seller_id: string;
  buyer_name: string;
  seller_name: string;
  item_price_am: number;
  shipping_am: number;
  total_am: number;
  fee_am: number;
  status: string;
  created_at: number;
  delivered_at: number | null;
  dispute_window_ends_at: number | null;
};

export type Dispute = {
  id: string;
  order_id: string;
  reason: string;
  description: string;
  status: string;
  resolution: string | null;
  resolution_note: string | null;
  opened_by: string;
  opened_at: number;
  resolved_by: string | null;
  resolved_by_name: string | null;
  resolved_at: number | null;
  order: DisputeOrderSummary;
};

export type DisputeListPage = {
  data: Dispute[];
  page: number;
  limit: number;
  total: number;
};

export type DisputeResolution = {
  dispute: Dispute;
  order: OrderDetail;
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

function asDispute(value: unknown, label: string): Dispute {
  const dispute = asRecord(value, label);
  asRecord(dispute.order, `${label}.order`);
  return dispute as Dispute;
}

/**
 * `docs/API.md` §9 pins the create and detail envelopes to exactly
 * `{ "data": { "dispute": { ... } } }`.
 */
export function unwrapDispute(body: unknown): Dispute {
  const root = asRecord(body, "Dispute response");
  const data = asRecord(onlyKey(root, "data", "Dispute response"), "Dispute response data");
  return asDispute(onlyKey(data, "dispute", "Dispute response data"), "Dispute response dispute");
}

/** `docs/API.md` §9 list response: `{ data, page, limit, total }`. */
export function unwrapDisputeList(body: unknown): DisputeListPage {
  const root = asRecord(body, "Dispute list response");
  if (Object.keys(root).sort().join(",") !== "data,limit,page,total") {
    throw new Error('Dispute list response must be exactly { "data", "page", "limit", "total" }');
  }
  if (!Array.isArray(root.data)) {
    throw new Error("Dispute list data must be an array");
  }
  if (typeof root.page !== "number" || typeof root.limit !== "number") {
    throw new Error("Dispute list page and limit must be numbers");
  }
  if (typeof root.total !== "number") {
    throw new Error("Dispute list total must be a number");
  }
  return {
    data: root.data.map((item, index) => asDispute(item, `Dispute list item ${index}`)),
    page: root.page,
    limit: root.limit,
    total: root.total,
  };
}

/**
 * `docs/API.md` §9 resolve response: exactly
 * `{ "data": { "dispute": { ... }, "order": { ...order detail... } } }`.
 */
export function unwrapDisputeResolution(body: unknown): DisputeResolution {
  const root = asRecord(body, "Dispute resolution response");
  const data = asRecord(
    onlyKey(root, "data", "Dispute resolution response"),
    "Dispute resolution response data",
  );
  if (Object.keys(data).sort().join(",") !== "dispute,order") {
    throw new Error(
      'Dispute resolution response data must be exactly { "dispute": ..., "order": ... }',
    );
  }
  return {
    dispute: asDispute(data.dispute, "Dispute resolution dispute"),
    order: data.order as OrderDetail,
  };
}
