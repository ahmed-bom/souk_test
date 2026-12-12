import { and, desc, eq, type SQL, sql } from "drizzle-orm";
import type { DbClient } from "../db/client.js";
import { auditLog, emailOutbox } from "../db/schema.js";

export type AdminAuditItem = {
  id: string;
  actor_id: string | null;
  action: string;
  entity_type: string;
  entity_id: string;
  metadata: Record<string, unknown> | null;
  ip: string | null;
  created_at: number;
};

export type AdminAuditPage = {
  data: AdminAuditItem[];
  page: number;
  limit: number;
  total: number;
};

export type AdminAuditQuery = {
  actor?: string;
  action?: string;
  entityType?: string;
  entityId?: string;
  page: number;
  limit: number;
};

export type AdminOutboxItem = {
  id: string;
  to_email: string;
  subject: string;
  body: string;
  token_link: string | null;
  read_at: number | null;
  created_at: number;
};

export type AdminOutboxPage = {
  data: AdminOutboxItem[];
  page: number;
  limit: number;
  total: number;
};

export type AdminOutboxQuery = {
  page: number;
  limit: number;
};

export type AdminLogsService = {
  listAudit(query: AdminAuditQuery): AdminAuditPage;
  listOutbox(query: AdminOutboxQuery): AdminOutboxPage;
};

function toAuditItem(row: typeof auditLog.$inferSelect): AdminAuditItem {
  return {
    id: row.id,
    actor_id: row.actorId,
    action: row.action,
    entity_type: row.entityType,
    entity_id: row.entityId,
    metadata:
      row.metadataJson === null ? null : (JSON.parse(row.metadataJson) as Record<string, unknown>),
    ip: row.ip,
    created_at: row.createdAt,
  };
}

function toOutboxItem(row: typeof emailOutbox.$inferSelect): AdminOutboxItem {
  return {
    id: row.id,
    to_email: row.toEmail,
    subject: row.subject,
    body: row.body,
    token_link: row.tokenLink,
    read_at: row.readAt,
    created_at: row.createdAt,
  };
}

export function createAdminLogsService(client: DbClient): AdminLogsService {
  return {
    listAudit(query) {
      const conditions: SQL[] = [];
      if (query.actor !== undefined && query.actor !== "") {
        conditions.push(eq(auditLog.actorId, query.actor));
      }
      if (query.action !== undefined && query.action !== "") {
        conditions.push(eq(auditLog.action, query.action));
      }
      if (query.entityType !== undefined && query.entityType !== "") {
        conditions.push(eq(auditLog.entityType, query.entityType));
      }
      if (query.entityId !== undefined && query.entityId !== "") {
        conditions.push(eq(auditLog.entityId, query.entityId));
      }
      const where = conditions.length === 0 ? undefined : and(...conditions);

      const totalRow = client.db
        .select({ total: sql<number>`count(*)` })
        .from(auditLog)
        .where(where)
        .get() as { total: number };

      const rows = client.db
        .select()
        .from(auditLog)
        .where(where)
        .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
        .limit(query.limit)
        .offset((query.page - 1) * query.limit)
        .all();

      return {
        data: rows.map(toAuditItem),
        page: query.page,
        limit: query.limit,
        total: totalRow.total,
      };
    },

    listOutbox(query) {
      const totalRow = client.db
        .select({ total: sql<number>`count(*)` })
        .from(emailOutbox)
        .get() as { total: number };

      const rows = client.db
        .select()
        .from(emailOutbox)
        .orderBy(desc(emailOutbox.createdAt), desc(emailOutbox.id))
        .limit(query.limit)
        .offset((query.page - 1) * query.limit)
        .all();

      return {
        data: rows.map(toOutboxItem),
        page: query.page,
        limit: query.limit,
        total: totalRow.total,
      };
    },
  };
}
