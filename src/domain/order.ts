export const ORDER_STATUS_LABELS = [
  "funded",
  "shipped",
  "delivered",
  "disputed",
  "refunded",
  "completed",
  "split",
  "cancelled",
] as const;

export type OrderStatusLabel = (typeof ORDER_STATUS_LABELS)[number];

const STORED_ORDER_STATUS = {
  funded: "FUNDED",
  shipped: "SHIPPED",
  delivered: "DELIVERED",
  disputed: "DISPUTED",
  refunded: "REFUNDED",
  completed: "COMPLETED",
  split: "SPLIT",
  cancelled: "CANCELLED",
} as const satisfies Record<OrderStatusLabel, string>;

/** The stored status is uppercase; the API and all query filters are lowercase. */
export function storedOrderStatus(label: OrderStatusLabel): string {
  return STORED_ORDER_STATUS[label];
}

export function orderStatusLabel(status: string): OrderStatusLabel {
  return status.toLowerCase() as OrderStatusLabel;
}

const ESCROW_ORDER_STATUSES: ReadonlySet<string> = new Set([
  "FUNDED",
  "SHIPPED",
  "DELIVERED",
  "DISPUTED",
]);

/** Escrow is held only while the order is still open. */
export function orderEscrowAm(status: string, totalAm: number): number {
  return ESCROW_ORDER_STATUSES.has(status) ? totalAm : 0;
}
