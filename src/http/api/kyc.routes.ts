import type { Hono } from "hono";
import type { Config } from "../../config.js";
import { appError } from "../../domain/errors.js";
import type { RateLimiter } from "../../lib/rate-limit.js";
import type {
  KycService,
  KycSubmissionStatus,
  KycSubmissionView,
} from "../../services/kyc.service.js";
import {
  currentUser,
  requireAdmin,
  requireAuth,
  requireVerifiedEmail,
} from "../middleware/authz.js";
import { rateLimitMiddleware } from "../middleware/rate-limit.js";
import {
  ADMIN_KYC_DEFAULT_LIMIT,
  ADMIN_KYC_DEFAULT_PAGE,
  AdminKycQuerySchema,
  decodeInput,
  KycFormSchema,
  RejectKycSchema,
} from "../validators.js";
import { readJsonBody } from "./helpers.js";

export type KycRouteDeps = {
  config: Config;
  kyc: KycService;
  rateLimiter: RateLimiter;
};

export function toKycView(view: KycSubmissionView): {
  id: string;
  user_id: string;
  full_name: string;
  id_type: string;
  id_number: string;
  document_mime: string;
  status: string;
  rejection_reason: string | null;
  reviewed_by: string | null;
  reviewed_at: number | null;
  submitted_at: number;
} {
  return {
    id: view.id,
    user_id: view.userId,
    full_name: view.fullName,
    id_type: view.idType,
    id_number: view.idNumber,
    document_mime: view.documentMime,
    status: view.status,
    rejection_reason: view.rejectionReason,
    reviewed_by: view.reviewedBy,
    reviewed_at: view.reviewedAt,
    submitted_at: view.submittedAt,
  };
}

function toOwnerSubmission(view: KycSubmissionView): {
  id: string;
  status: string;
  submitted_at: number;
  reviewed_at: number | null;
  rejection_reason: string | null;
} {
  return {
    id: view.id,
    status: view.status.toLowerCase(),
    submitted_at: view.submittedAt,
    reviewed_at: view.reviewedAt,
    rejection_reason: view.rejectionReason,
  };
}

function documentFile(value: string | File | undefined): File {
  if (value === undefined || typeof value === "string") {
    throw appError("VALIDATION_ERROR");
  }
  return value;
}

export function registerKycRoutes(app: Hono, deps: KycRouteDeps): void {
  const { config, kyc, rateLimiter } = deps;

  app.post(
    "/api/v1/kyc",
    rateLimitMiddleware({ action: "UPLOAD", limiter: rateLimiter, config }),
    requireAuth(),
    requireVerifiedEmail(),
    async (c) => {
      const user = currentUser(c);

      let form: Record<string, string | File>;
      try {
        form = await c.req.parseBody();
      } catch {
        throw appError("MALFORMED_REQUEST");
      }

      const fields = decodeInput(KycFormSchema, {
        full_name: form.full_name,
        id_type: form.id_type,
        id_number: form.id_number,
      });
      const file = documentFile(form.document);
      const bytes = new Uint8Array(await file.arrayBuffer());

      const view = kyc.submit(user.id, {
        fullName: fields.full_name,
        idType: fields.id_type,
        idNumber: fields.id_number,
        document: { data: bytes, filename: file.name, mimeType: file.type },
      });

      return c.json(
        {
          data: {
            id: view.id,
            status: view.status.toLowerCase(),
            submitted_at: view.submittedAt,
          },
        },
        201,
      );
    },
  );

  app.get("/api/v1/kyc", requireAuth(), (c) => {
    const user = currentUser(c);
    const status = kyc.getOwnerStatus(user.id);
    return c.json({
      data: {
        status: status.status.toLowerCase(),
        latest_submission:
          status.latestSubmission === null ? null : toOwnerSubmission(status.latestSubmission),
      },
    });
  });

  app.get("/api/v1/admin/kyc", requireAuth(), requireAdmin(), (c) => {
    const user = currentUser(c);
    const query = decodeInput(AdminKycQuerySchema, c.req.query());
    const page = query.page ?? ADMIN_KYC_DEFAULT_PAGE;
    const limit = query.limit ?? ADMIN_KYC_DEFAULT_LIMIT;
    const status =
      query.status === undefined ? undefined : (query.status.toUpperCase() as KycSubmissionStatus);

    const rows = kyc.list(user.id, status);
    const start = (page - 1) * limit;
    return c.json({
      data: rows.slice(start, start + limit).map(toKycView),
      page,
      limit,
      total: rows.length,
    });
  });

  app.get("/api/v1/admin/kyc/:id/document", requireAuth(), requireAdmin(), (c) => {
    const user = currentUser(c);
    const document = kyc.getDocument(user.id, c.req.param("id"));
    const bytes = new Uint8Array(document.data.byteLength);
    bytes.set(document.data);
    return c.body(bytes, 200, {
      "Content-Type": document.mimeType,
      "Content-Disposition": `attachment; filename="${document.filename}"`,
    });
  });

  app.post("/api/v1/admin/kyc/:id/approve", requireAuth(), requireAdmin(), (c) => {
    const user = currentUser(c);
    return c.json({ data: toKycView(kyc.approve(user.id, c.req.param("id"))) });
  });

  app.post("/api/v1/admin/kyc/:id/reject", requireAuth(), requireAdmin(), async (c) => {
    const user = currentUser(c);
    const input = decodeInput(RejectKycSchema, await readJsonBody(c));
    return c.json({ data: toKycView(kyc.reject(user.id, c.req.param("id"), input.reason)) });
  });

  app.get("/api/v1/admin/kyc/:id", requireAuth(), requireAdmin(), (c) => {
    const user = currentUser(c);
    const view = kyc.getDetail(user.id, c.req.param("id"));
    return c.json({
      data: {
        ...toKycView(view),
        document_url: `/api/v1/admin/kyc/${view.id}/document`,
      },
    });
  });
}
