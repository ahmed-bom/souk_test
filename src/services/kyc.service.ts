import path from "node:path";
import { desc, eq } from "drizzle-orm";
import type { Config } from "../config.js";
import { type DbClient, type SoukDb, withTransaction } from "../db/client.js";
import { kycSubmissions, users } from "../db/schema.js";
import { appError } from "../domain/errors.js";
import {
  kycApprovedNotification,
  kycRejectedNotification,
  kycSubmittedNotification,
} from "../domain/notification.js";
import type { Clock } from "../lib/clock.js";
import type { Crypto } from "../lib/crypto.js";
import { createFiles, type Files } from "../lib/files.js";
import { notify } from "./notification.service.js";

const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
const FULL_NAME_MIN = 2;
const FULL_NAME_MAX = 120;
const ID_NUMBER_MIN = 3;
const ID_NUMBER_MAX = 40;
const REJECTION_REASON_MIN = 3;
const REJECTION_REASON_MAX = 500;

const JPEG_SIGNATURE = [0xff, 0xd8, 0xff] as const;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46] as const;

export type KycIdType = "CIN" | "PASSPORT";
export type KycSubmissionStatus = "PENDING" | "APPROVED" | "REJECTED";
export type UserKycStatus = "NOT_SUBMITTED" | KycSubmissionStatus;

export type KycDocumentInput = {
  data: Uint8Array;
  /** Ignored: the stored filename and document type come from the bytes. */
  filename?: string;
  /** Ignored: the MIME type is detected from the bytes. */
  mimeType?: string;
};

export type KycSubmitInput = {
  fullName: string;
  idType: KycIdType;
  idNumber: string;
  document: KycDocumentInput;
};

export type KycSubmissionView = {
  id: string;
  userId: string;
  /** Present only on admin views; the owner and public API responses omit it. */
  userEmail?: string | null;
  fullName: string;
  idType: KycIdType;
  idNumber: string;
  documentMime: string;
  status: KycSubmissionStatus;
  rejectionReason: string | null;
  reviewedBy: string | null;
  reviewedAt: number | null;
  submittedAt: number;
};

export type KycOwnerStatus = {
  status: UserKycStatus;
  latestSubmission: KycSubmissionView | null;
};

export type KycDocument = {
  data: Uint8Array;
  mimeType: string;
  filename: string;
};

export type KycService = {
  submit(userId: string, input: KycSubmitInput): KycSubmissionView;
  getOwnerStatus(userId: string): KycOwnerStatus;
  list(adminId: string, status?: KycSubmissionStatus): KycSubmissionView[];
  getDetail(adminId: string, id: string): KycSubmissionView;
  getDocument(adminId: string, id: string): KycDocument;
  approve(adminId: string, id: string): KycSubmissionView;
  reject(adminId: string, id: string, reason: string): KycSubmissionView;
};

type CreateKycServiceOptions = {
  client: DbClient;
  clock: Clock;
  config: Config;
  crypto: Crypto;
};

type KycSubmissionRow = typeof kycSubmissions.$inferSelect;

type DetectedDocument = {
  mimeType: string;
  extension: "jpg" | "png" | "pdf";
};

function startsWith(data: Uint8Array, signature: readonly number[]): boolean {
  if (data.length < signature.length) {
    return false;
  }
  return signature.every((byte, index) => data[index] === byte);
}

function detectDocument(data: Uint8Array): DetectedDocument | null {
  if (startsWith(data, JPEG_SIGNATURE)) {
    return { mimeType: "image/jpeg", extension: "jpg" };
  }
  if (startsWith(data, PNG_SIGNATURE)) {
    return { mimeType: "image/png", extension: "png" };
  }
  if (startsWith(data, PDF_SIGNATURE)) {
    return { mimeType: "application/pdf", extension: "pdf" };
  }
  return null;
}

function validateSubmission(input: KycSubmitInput): {
  fullName: string;
  idNumber: string;
  document: DetectedDocument;
} {
  const fullName = input.fullName.trim();
  if (fullName.length < FULL_NAME_MIN || fullName.length > FULL_NAME_MAX) {
    throw appError(
      "VALIDATION_ERROR",
      undefined,
      `Le nom complet doit contenir entre ${FULL_NAME_MIN} et ${FULL_NAME_MAX} caractères.`,
    );
  }

  if (input.idType !== "CIN" && input.idType !== "PASSPORT") {
    throw appError(
      "VALIDATION_ERROR",
      undefined,
      "Le type de pièce d'identité doit être CIN ou PASSPORT.",
    );
  }

  const idNumber = input.idNumber.trim();
  if (idNumber.length < ID_NUMBER_MIN || idNumber.length > ID_NUMBER_MAX) {
    throw appError(
      "VALIDATION_ERROR",
      undefined,
      `Le numéro de pièce doit contenir entre ${ID_NUMBER_MIN} et ${ID_NUMBER_MAX} caractères.`,
    );
  }

  const bytes = input.document.data;
  if (bytes.length === 0) {
    throw appError("VALIDATION_ERROR", undefined, "Le document est obligatoire.");
  }
  if (bytes.length > MAX_DOCUMENT_BYTES) {
    throw appError("VALIDATION_ERROR", undefined, "Le document ne doit pas dépasser 10 Mo.");
  }

  const document = detectDocument(bytes);
  if (document === null) {
    throw appError(
      "VALIDATION_ERROR",
      undefined,
      "Le document doit être un fichier JPEG, PNG ou PDF.",
    );
  }

  return { fullName, idNumber, document };
}

function toView(row: KycSubmissionRow, userEmail?: string | null): KycSubmissionView {
  const view: KycSubmissionView = {
    id: row.id,
    userId: row.userId,
    fullName: row.fullName,
    idType: row.idType as KycIdType,
    idNumber: row.idNumber,
    documentMime: row.documentMime,
    status: row.status as KycSubmissionStatus,
    rejectionReason: row.rejectionReason,
    reviewedBy: row.reviewedBy,
    reviewedAt: row.reviewedAt,
    submittedAt: row.createdAt,
  };
  if (userEmail !== undefined) {
    view.userEmail = userEmail;
  }
  return view;
}

function requireAdmin(db: SoukDb, adminId: string): void {
  const admin = db.select({ role: users.role }).from(users).where(eq(users.id, adminId)).get();
  if (admin === undefined || admin.role !== "ADMIN") {
    throw appError("FORBIDDEN");
  }
}

function requireSubmission(db: SoukDb, id: string): KycSubmissionRow {
  const row = db.select().from(kycSubmissions).where(eq(kycSubmissions.id, id)).get();
  if (row === undefined) {
    throw appError("NOT_FOUND");
  }
  return row;
}

function requirePending(row: KycSubmissionRow): void {
  if (row.status !== "PENDING") {
    throw appError("CONFLICT");
  }
}

export function createKycService({
  client,
  clock,
  config,
  crypto,
}: CreateKycServiceOptions): KycService {
  const files: Files = createFiles(config.uploadDir);

  return {
    submit(userId, input) {
      const user = client.db.select().from(users).where(eq(users.id, userId)).get();
      if (user === undefined) {
        throw appError("NOT_FOUND");
      }
      if (user.kycStatus === "PENDING" || user.kycStatus === "APPROVED") {
        throw appError("CONFLICT");
      }

      const { fullName, idNumber, document } = validateSubmission(input);
      const documentPath = `kyc/${crypto.randomUuid()}.${document.extension}`;
      files.save(documentPath, input.document.data);

      try {
        return withTransaction(client, (db) => {
          const current = db.select().from(users).where(eq(users.id, userId)).get();
          if (current === undefined) {
            throw appError("NOT_FOUND");
          }
          if (current.kycStatus === "PENDING" || current.kycStatus === "APPROVED") {
            throw appError("CONFLICT");
          }

          const now = clock.now();
          const inserted = db
            .insert(kycSubmissions)
            .values({
              id: crypto.randomUuid(),
              userId,
              fullName,
              idType: input.idType,
              idNumber,
              documentPath,
              documentMime: document.mimeType,
              status: "PENDING",
              rejectionReason: null,
              reviewedBy: null,
              reviewedAt: null,
              createdAt: now,
            })
            .returning()
            .get();
          if (inserted === undefined) {
            throw appError("INTERNAL_ERROR");
          }

          db.update(users)
            .set({ kycStatus: "PENDING", updatedAt: now })
            .where(eq(users.id, userId))
            .run();

          notify(db, crypto, {
            userId,
            link: "/kyc",
            now,
            content: kycSubmittedNotification(),
          });

          return toView(inserted);
        });
      } catch (error) {
        files.remove(documentPath);
        throw error;
      }
    },

    getOwnerStatus(userId) {
      const user = client.db.select().from(users).where(eq(users.id, userId)).get();
      if (user === undefined) {
        throw appError("NOT_FOUND");
      }

      const latest = client.db
        .select()
        .from(kycSubmissions)
        .where(eq(kycSubmissions.userId, userId))
        .orderBy(desc(kycSubmissions.createdAt))
        .limit(1)
        .get();

      return {
        status: user.kycStatus as UserKycStatus,
        latestSubmission: latest === undefined ? null : toView(latest),
      };
    },

    list(adminId, status) {
      requireAdmin(client.db, adminId);

      const rows = client.db
        .select({ submission: kycSubmissions, userEmail: users.email })
        .from(kycSubmissions)
        .innerJoin(users, eq(users.id, kycSubmissions.userId))
        .where(status === undefined ? undefined : eq(kycSubmissions.status, status))
        .orderBy(desc(kycSubmissions.createdAt))
        .all();

      return rows.map((row) => toView(row.submission, row.userEmail));
    },

    getDetail(adminId, id) {
      requireAdmin(client.db, adminId);
      const row = client.db
        .select({ submission: kycSubmissions, userEmail: users.email })
        .from(kycSubmissions)
        .innerJoin(users, eq(users.id, kycSubmissions.userId))
        .where(eq(kycSubmissions.id, id))
        .get();
      if (row === undefined) {
        throw appError("NOT_FOUND");
      }
      return toView(row.submission, row.userEmail);
    },

    getDocument(adminId, id) {
      requireAdmin(client.db, adminId);
      const row = requireSubmission(client.db, id);

      let data: Uint8Array;
      try {
        data = files.read(row.documentPath);
      } catch {
        throw appError("NOT_FOUND");
      }

      return {
        data,
        mimeType: row.documentMime,
        filename: path.basename(row.documentPath),
      };
    },

    approve(adminId, id) {
      requireAdmin(client.db, adminId);

      return withTransaction(client, (db) => {
        const row = requireSubmission(db, id);
        requirePending(row);
        const now = clock.now();

        const updated = db
          .update(kycSubmissions)
          .set({
            status: "APPROVED",
            rejectionReason: null,
            reviewedBy: adminId,
            reviewedAt: now,
          })
          .where(eq(kycSubmissions.id, id))
          .returning()
          .get();
        if (updated === undefined) {
          throw appError("NOT_FOUND");
        }

        db.update(users)
          .set({ kycStatus: "APPROVED", updatedAt: now })
          .where(eq(users.id, row.userId))
          .run();

        notify(db, crypto, {
          userId: row.userId,
          link: "/kyc",
          now,
          content: kycApprovedNotification(),
        });

        return toView(updated);
      });
    },

    reject(adminId, id, reason) {
      requireAdmin(client.db, adminId);

      return withTransaction(client, (db) => {
        const row = requireSubmission(db, id);
        requirePending(row);

        const rejectionReason = reason.trim();
        if (
          rejectionReason.length < REJECTION_REASON_MIN ||
          rejectionReason.length > REJECTION_REASON_MAX
        ) {
          throw appError(
            "VALIDATION_ERROR",
            undefined,
            `Le motif doit contenir entre ${REJECTION_REASON_MIN} et ${REJECTION_REASON_MAX} caractères.`,
          );
        }

        const now = clock.now();
        const updated = db
          .update(kycSubmissions)
          .set({
            status: "REJECTED",
            rejectionReason,
            reviewedBy: adminId,
            reviewedAt: now,
          })
          .where(eq(kycSubmissions.id, id))
          .returning()
          .get();
        if (updated === undefined) {
          throw appError("NOT_FOUND");
        }

        db.update(users)
          .set({ kycStatus: "REJECTED", updatedAt: now })
          .where(eq(users.id, row.userId))
          .run();

        notify(db, crypto, {
          userId: row.userId,
          link: "/kyc",
          now,
          content: kycRejectedNotification(rejectionReason),
        });

        return toView(updated);
      });
    },
  };
}
