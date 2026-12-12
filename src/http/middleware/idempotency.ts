import { createHash, randomUUID } from "node:crypto";
import { and, eq, lte } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { DbClient } from "../../db/client.js";
import { idempotencyKeys } from "../../db/schema.js";
import { appError } from "../../domain/errors.js";
import type { Clock } from "../../lib/clock.js";

const TTL_MS = 24 * 60 * 60 * 1000;
const POLL_INTERVAL_MS = 25;
const POLL_TIMEOUT_MS = 2_000;
const PENDING_STATUS = 0;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FORM_MEDIA_TYPES = new Set(["application/x-www-form-urlencoded", "multipart/form-data"]);

export type IdempotencyOptions = {
  client: DbClient;
  clock: Clock;
  endpoint: string;
  ttlNow?: () => number;
};

type IdempotencyRow = typeof idempotencyKeys.$inferSelect;

type PollResult =
  | { kind: "completed"; row: IdempotencyRow }
  | { kind: "released" }
  | { kind: "pending" };

type StoredResponse = {
  content_type: string;
  body: string;
};

type FormValue = string | File | (string | File)[];
type FormBody = Record<string, FormValue>;

const HASHED_FORM_FIELDS_TO_SKIP = new Set(["idempotency_key", "csrf_token"]);

function isStoredResponse(value: unknown): value is StoredResponse {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.content_type === "string" && typeof record.body === "string";
}

function mediaType(c: Context): string | undefined {
  return c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase();
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicalize(record[key]);
    }
    return sorted;
  }
  return value;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function hashFormBody(form: FormBody): Promise<string> {
  const entries: Array<readonly [string, string]> = [];
  for (const key of Object.keys(form).sort()) {
    if (HASHED_FORM_FIELDS_TO_SKIP.has(key)) {
      continue;
    }
    const value = form[key];
    if (value === undefined) {
      continue;
    }
    const values = Array.isArray(value) ? value : [value];
    for (const entry of values) {
      if (typeof entry === "string") {
        entries.push([key, `text:${entry}`]);
      } else {
        const digest = createHash("sha256")
          .update(new Uint8Array(await entry.arrayBuffer()))
          .digest("hex");
        entries.push([key, `file:${entry.size}:${digest}`]);
      }
    }
  }
  return sha256(JSON.stringify(entries));
}

function formIdempotencyKey(form: FormBody): string | undefined {
  const value = form.idempotency_key;
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    const first = value[0];
    return typeof first === "string" ? first : undefined;
  }
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function replay(c: Context, row: IdempotencyRow): Response {
  const status = row.statusCode as ContentfulStatusCode;
  if (row.responseJson === null) {
    throw appError("CONFLICT", undefined, "Requête identique en cours.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.responseJson);
  } catch {
    return c.body(row.responseJson, status);
  }
  if (isStoredResponse(parsed)) {
    return c.body(parsed.body, status, { "Content-Type": parsed.content_type });
  }
  return c.json(parsed, status);
}

export function idempotencyMiddleware({
  client,
  clock,
  endpoint,
  ttlNow,
}: IdempotencyOptions): MiddlewareHandler {
  const resolveTtlNow = ttlNow ?? (() => clock.now());
  return async (c, next) => {
    const user = c.get("user");
    if (user === null) {
      throw appError("UNAUTHENTICATED");
    }

    const type = mediaType(c);
    const isJson = type !== undefined && (type === "application/json" || type.endsWith("+json"));
    const isForm = type !== undefined && FORM_MEDIA_TYPES.has(type);

    let key = c.req.header("Idempotency-Key");
    let requestHash: string;

    if (isForm) {
      let form: FormBody;
      try {
        form = (await c.req.parseBody({ all: true })) as FormBody;
      } catch {
        throw appError("MALFORMED_REQUEST");
      }
      if (key === undefined || key.trim() === "") {
        key = formIdempotencyKey(form);
      }
      requestHash = await hashFormBody(form);
    } else {
      const rawText = await c.req.text();
      if (isJson) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          throw appError("MALFORMED_REQUEST");
        }
        requestHash = sha256(JSON.stringify(canonicalize(parsed)));
      } else {
        requestHash = sha256(rawText);
      }
    }

    const normalizedKey = key?.trim();
    if (normalizedKey === undefined || normalizedKey === "") {
      throw appError("VALIDATION_ERROR", undefined, "Clé d'idempotence requise.");
    }
    if (!UUID_PATTERN.test(normalizedKey)) {
      throw appError("VALIDATION_ERROR", undefined, "Clé d'idempotence invalide.");
    }

    const lookup = (): IdempotencyRow | undefined =>
      client.db
        .select()
        .from(idempotencyKeys)
        .where(
          and(
            eq(idempotencyKeys.userId, user.id),
            eq(idempotencyKeys.key, normalizedKey),
            eq(idempotencyKeys.endpoint, endpoint),
          ),
        )
        .get();

    const poll = async (): Promise<PollResult> => {
      const deadline = Date.now() + POLL_TIMEOUT_MS;
      while (Date.now() < deadline) {
        await sleep(POLL_INTERVAL_MS);
        const row = lookup();
        if (row === undefined) {
          return { kind: "released" };
        }
        if (row.requestHash !== requestHash) {
          throw appError("IDEMPOTENCY_CONFLICT");
        }
        if (row.statusCode !== PENDING_STATUS) {
          return { kind: "completed", row };
        }
      }
      return { kind: "pending" };
    };

    const now = resolveTtlNow();
    client.db.delete(idempotencyKeys).where(lte(idempotencyKeys.expiresAt, now)).run();

    const existing = lookup();
    if (existing !== undefined) {
      if (existing.requestHash !== requestHash) {
        throw appError("IDEMPOTENCY_CONFLICT");
      }
      if (existing.statusCode !== PENDING_STATUS) {
        return replay(c, existing);
      }
      const result = await poll();
      if (result.kind === "completed") {
        return replay(c, result.row);
      }
      if (result.kind === "pending") {
        throw appError("CONFLICT", undefined, "Requête identique en cours.");
      }
    }

    const reservationId = randomUUID();
    client.db
      .insert(idempotencyKeys)
      .values({
        id: reservationId,
        userId: user.id,
        key: normalizedKey,
        endpoint,
        requestHash,
        statusCode: PENDING_STATUS,
        responseJson: null,
        expiresAt: now + TTL_MS,
      })
      .run();

    try {
      await next();
    } catch (error) {
      client.db.delete(idempotencyKeys).where(eq(idempotencyKeys.id, reservationId)).run();
      throw error;
    }

    if (c.res.status >= 400) {
      client.db.delete(idempotencyKeys).where(eq(idempotencyKeys.id, reservationId)).run();
      return;
    }

    const responseJson = JSON.stringify({
      content_type: c.res.headers.get("content-type") ?? "text/plain; charset=UTF-8",
      body: await c.res.clone().text(),
    });
    client.db
      .update(idempotencyKeys)
      .set({ statusCode: c.res.status, responseJson })
      .where(eq(idempotencyKeys.id, reservationId))
      .run();
  };
}
