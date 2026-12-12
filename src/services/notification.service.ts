import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { type DbClient, type SoukDb, withTransaction } from "../db/client.js";
import { emailOutbox, notifications, users } from "../db/schema.js";
import { appError } from "../domain/errors.js";
import type { NotificationContent, NotificationType } from "../domain/notification.js";
import type { Clock } from "../lib/clock.js";
import type { Crypto } from "../lib/crypto.js";

export type NotifyInput = {
  userId: string;
  link: string | null;
  now: number;
  content: NotificationContent;
};

/**
 * Insert one in-app notification and its mirrored outbox email. Callers invoke
 * this inside the transaction of the triggering mutation, so both rows roll
 * back together when the mutation fails.
 */
export function notify(db: SoukDb, crypto: Crypto, input: NotifyInput): void {
  // The notifications foreign key guarantees the recipient row exists.
  const recipient = db
    .select({ email: users.email })
    .from(users)
    .where(eq(users.id, input.userId))
    .get() as { email: string };

  db.insert(notifications)
    .values({
      id: crypto.randomUuid(),
      userId: input.userId,
      type: input.content.type,
      title: input.content.title,
      body: input.content.body,
      link: input.link,
      readAt: null,
      createdAt: input.now,
    })
    .run();

  db.insert(emailOutbox)
    .values({
      id: crypto.randomUuid(),
      toEmail: recipient.email,
      subject: input.content.title,
      body: input.content.body,
      tokenLink: null,
      createdAt: input.now,
    })
    .run();
}

export type NotificationDto = {
  id: string;
  user_id: string;
  type: NotificationType;
  title: string;
  body: string;
  link: string | null;
  read_at: number | null;
  created_at: number;
};

export type NotificationListQuery = {
  unread?: boolean;
  page: number;
  limit: number;
};

export type NotificationListPage = {
  data: NotificationDto[];
  page: number;
  limit: number;
  total: number;
};

export type NotificationService = {
  list(userId: string, query: NotificationListQuery): NotificationListPage;
  markRead(userId: string, notificationId: string): NotificationDto;
  markAllRead(userId: string): { updated: number };
};

export type CreateNotificationServiceOptions = {
  client: DbClient;
  clock: Clock;
};

type NotificationRow = typeof notifications.$inferSelect;

function toDto(row: NotificationRow): NotificationDto {
  return {
    id: row.id,
    user_id: row.userId,
    type: row.type as NotificationType,
    title: row.title,
    body: row.body,
    link: row.link,
    read_at: row.readAt,
    created_at: row.createdAt,
  };
}

export function createNotificationService({
  client,
  clock,
}: CreateNotificationServiceOptions): NotificationService {
  return {
    list(userId, query) {
      const conditions = [eq(notifications.userId, userId)];
      if (query.unread === true) {
        conditions.push(isNull(notifications.readAt));
      } else if (query.unread === false) {
        conditions.push(isNotNull(notifications.readAt));
      }
      const where = and(...conditions);

      // A count aggregate always returns exactly one row.
      const totalRow = client.db
        .select({ total: sql<number>`count(*)` })
        .from(notifications)
        .where(where)
        .get() as { total: number };

      const rows = client.db
        .select()
        .from(notifications)
        .where(where)
        .orderBy(desc(notifications.createdAt), desc(notifications.id))
        .limit(query.limit)
        .offset((query.page - 1) * query.limit)
        .all();

      return {
        data: rows.map(toDto),
        page: query.page,
        limit: query.limit,
        total: totalRow.total,
      };
    },

    markRead(userId, notificationId) {
      const now = clock.now();

      return withTransaction(client, (db) => {
        const row = db
          .select()
          .from(notifications)
          .where(eq(notifications.id, notificationId))
          .get();
        if (row === undefined) {
          throw appError("NOT_FOUND");
        }
        if (row.userId !== userId) {
          throw appError("FORBIDDEN");
        }
        if (row.readAt !== null) {
          return toDto(row);
        }

        const updated = db
          .update(notifications)
          .set({ readAt: now })
          .where(eq(notifications.id, row.id))
          .returning()
          .get() as NotificationRow;
        return toDto(updated);
      });
    },

    markAllRead(userId) {
      const now = clock.now();
      const result = client.db
        .update(notifications)
        .set({ readAt: now })
        .where(and(eq(notifications.userId, userId), isNull(notifications.readAt)))
        .run();
      return { updated: result.changes };
    },
  };
}
