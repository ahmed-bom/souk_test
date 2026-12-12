import { eq } from "drizzle-orm";
import { type DbClient, withTransaction } from "../db/client.js";
import { auditLog, orders, reviews } from "../db/schema.js";
import { appError } from "../domain/errors.js";
import { reviewReceivedNotification } from "../domain/notification.js";
import type { Clock } from "../lib/clock.js";
import type { Crypto } from "../lib/crypto.js";
import { notify } from "./notification.service.js";
import { listingTitle } from "./order.service.js";

export type ReviewViewer = {
  id: string;
};

export type CreateReviewInput = {
  rating: number;
  comment: string | null;
};

export type ReviewDto = {
  id: string;
  rating: number;
  comment: string | null;
  created_at: number;
};

export type ReviewService = {
  create(viewer: ReviewViewer, orderId: string, input: CreateReviewInput): ReviewDto;
};

export type CreateReviewServiceOptions = {
  client: DbClient;
  clock: Clock;
  crypto: Crypto;
};

function normalizeComment(comment: string | null): string | null {
  if (comment === null) {
    return null;
  }
  const trimmed = comment.trim();
  return trimmed === "" ? null : trimmed;
}

export function createReviewService({
  client,
  clock,
  crypto,
}: CreateReviewServiceOptions): ReviewService {
  return {
    create(viewer, orderId, input) {
      const now = clock.now();
      const comment = normalizeComment(input.comment);

      const id = withTransaction(client, (db) => {
        const order = db
          .select({
            buyerId: orders.buyerId,
            sellerId: orders.sellerId,
            listingId: orders.listingId,
            status: orders.status,
          })
          .from(orders)
          .where(eq(orders.id, orderId))
          .get();
        if (order === undefined) {
          throw appError("NOT_FOUND");
        }
        if (order.buyerId !== viewer.id) {
          throw appError("FORBIDDEN");
        }
        if (order.status !== "COMPLETED" && order.status !== "SPLIT") {
          throw appError("CONFLICT");
        }

        const existing = db
          .select({ id: reviews.id })
          .from(reviews)
          .where(eq(reviews.orderId, orderId))
          .get();
        if (existing !== undefined) {
          throw appError("CONFLICT");
        }

        const reviewId = crypto.randomUuid();
        db.insert(reviews)
          .values({
            id: reviewId,
            orderId,
            buyerId: order.buyerId,
            sellerId: order.sellerId,
            rating: input.rating,
            comment,
            createdAt: now,
          })
          .run();

        db.insert(auditLog)
          .values({
            id: crypto.randomUuid(),
            actorId: viewer.id,
            action: "REVIEW_RECEIVED",
            entityType: "ORDER",
            entityId: orderId,
            metadataJson: JSON.stringify({ rating: input.rating }),
            createdAt: now,
          })
          .run();

        notify(db, crypto, {
          userId: order.sellerId,
          link: `/commandes/${orderId}`,
          now,
          content: reviewReceivedNotification(listingTitle(db, order.listingId), input.rating),
        });

        return reviewId;
      });

      return { id, rating: input.rating, comment, created_at: now };
    },
  };
}
