/**
 * Shared order read contract from `docs/API.md` §8. These helpers only describe the
 * documented JSON shape; they do not touch production code or the database.
 */

export const ORDER_LIST_ITEM_KEYS = [
  "buyer_id",
  "buyer_name",
  "created_at",
  "fee_am",
  "id",
  "item_price_am",
  "listing_id",
  "listing_title",
  "offer_id",
  "seller_id",
  "seller_name",
  "ship_by_at",
  "shipping_am",
  "status",
  "total_am",
].sort();

export const ORDER_DETAIL_KEYS = [
  ...ORDER_LIST_ITEM_KEYS,
  "auto_confirm_at",
  "buyer",
  "cancel_reason",
  "cancelled_at",
  "carrier",
  "completed_at",
  "delivered_at",
  "dispute",
  "dispute_window_ends_at",
  "escrow_am",
  "listing_image_path",
  "review",
  "seller",
  "shipped_at",
  "timeline",
  "tracking_number",
].sort();

export const ORDER_TIMELINE_EVENT_KEYS = ["actor_id", "at", "metadata", "type"].sort();

export type OrderListItem = {
  id: string;
  listing_id: string;
  listing_title: string;
  offer_id: string | null;
  buyer_id: string;
  seller_id: string;
  buyer_name: string;
  seller_name: string;
  item_price_am: number;
  shipping_am: number;
  total_am: number;
  fee_am: number;
  status: string;
  ship_by_at: number;
  created_at: number;
};

export type OrderParty = {
  id: string;
  name: string;
  email: string;
};

export type OrderDispute = {
  id: string;
  reason: string;
  description: string;
  status: string;
  resolution: string | null;
  resolution_note: string | null;
  opened_at: number;
  resolved_at: number | null;
};

export type OrderReview = {
  id: string;
  rating: number;
  comment: string | null;
  created_at: number;
};

export type OrderTimelineEvent = {
  type: string;
  at: number;
  actor_id: string | null;
  metadata: Record<string, unknown>;
};

export type OrderDetail = OrderListItem & {
  listing_image_path: string | null;
  buyer: OrderParty;
  seller: OrderParty;
  escrow_am: number;
  carrier: string | null;
  tracking_number: string | null;
  shipped_at: number | null;
  delivered_at: number | null;
  auto_confirm_at: number | null;
  dispute_window_ends_at: number | null;
  completed_at: number | null;
  cancelled_at: number | null;
  cancel_reason: string | null;
  dispute: OrderDispute | null;
  review: OrderReview | null;
  timeline: OrderTimelineEvent[];
};

export type OrderListPage = {
  data: OrderListItem[];
  page: number;
  limit: number;
  total: number;
};

/**
 * `docs/API.md` §8 pins the detail envelope to exactly `{ "data": { "order": { ... } } }`,
 * the same wrapper as the creation responses. A bare `{ "data": { ...order fields } }`
 * or any extra wrapper key is rejected so tests cannot drift from the contract.
 */
export function unwrapOrderDetail(body: unknown): OrderDetail {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Order detail response is not an object");
  }
  const record = body as Record<string, unknown>;
  if (Object.keys(record).length !== 1 || !("data" in record)) {
    throw new Error('Order detail response must be exactly { "data": ... }');
  }
  const data = record.data;
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new Error('Order detail response must contain { "order": ... }');
  }
  const dataRecord = data as Record<string, unknown>;
  if (Object.keys(dataRecord).length !== 1 || !("order" in dataRecord)) {
    throw new Error('Order detail response must be exactly { "data": { "order": ... } }');
  }
  const order = dataRecord.order;
  if (order === null || typeof order !== "object" || Array.isArray(order)) {
    throw new Error("Order detail response has no order object");
  }
  return order as OrderDetail;
}
