import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Config } from "../../src/config.js";
import type { DbClient } from "../../src/db/client.js";
import { kycSubmissions, users } from "../../src/db/schema.js";
import { AppError, type ErrorCode } from "../../src/domain/errors.js";
import { type Clock, createClock } from "../../src/lib/clock.js";
import { type Crypto, createCrypto } from "../../src/lib/crypto.js";
import {
  createKycService,
  type KycIdType,
  type KycService,
  type KycSubmissionView,
  type KycSubmitInput,
} from "../../src/services/kyc.service.js";
import {
  countRows,
  createAdmin,
  createTestConfig,
  createTestDb,
  createUser,
  REPOSITORY_DATA_DIR,
  type TestDb,
  type UserRow,
} from "../helpers/index.js";

// M2-06 fixed contract (manager-defined):
// - KYC documents are JPEG, PNG, or PDF detected from magic bytes only. Client filename and
//   MIME type are ignored. Empty, fake, SVG, unknown, and >10 MiB documents are rejected.
// - A valid submission stores a random UUID filename under config.uploadDir/kyc, keeps the
//   relative path and detected MIME in the database, creates a PENDING row, and moves the user
//   from NOT_SUBMITTED or REJECTED to PENDING atomically.
// - PENDING and APPROVED users cannot submit again. Rejected users may resubmit and keep their
//   history. Admin list/detail/getDocument are admin-only; owners never download their document.
// - Admin approve/reject records reviewedBy and reviewedAt from the injected clock. Only PENDING
//   submissions transition, and review reasons are trimmed 3-500 characters.
//
// Tests use a real temporary SQLite database, real migrations, real clock/crypto, and a real
// temporary upload root. No mocks of the domain, services, or database.

const MIB = 1024 * 1024;
const TEN_MIB = 10 * MIB;
const REAL_NOW = Date.UTC(2026, 1, 10, 9, 0, 0, 0);
const UUID_PATH_PATTERN =
  /^kyc\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|pdf)$/;

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const PUBLIC_DIR = path.resolve(repoRoot, "public");

const JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const PDF_BYTES = new TextEncoder().encode(
  "%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n",
);
const SVG_BYTES = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
const UNKNOWN_BYTES = new TextEncoder().encode("plain text pretending to be an identity document");

type Harness = {
  db: TestDb;
  client: DbClient;
  config: Config;
  clock: Clock;
  crypto: Crypto;
  service: KycService;
  uploadDir: string;
  setNow(epochMs: number): void;
};

function createHarness(): Harness {
  const db = createTestDb();

  try {
    const uploadDir = path.join(db.dir, "uploads");
    const config = createTestConfig(db.dbPath, uploadDir);
    let now = REAL_NOW;
    const clock = createClock(db.client, () => now);
    const crypto = createCrypto();
    const service = createKycService({ client: db.client, clock, config, crypto });

    return {
      db,
      client: db.client,
      config,
      clock,
      crypto,
      service,
      uploadDir,
      setNow(epochMs) {
        if (!Number.isSafeInteger(epochMs)) {
          throw new RangeError("epochMs must be a safe integer");
        }
        now = epochMs;
      },
    };
  } catch (error) {
    db.cleanup();
    throw error;
  }
}

let harness: Harness;

beforeEach(() => {
  harness = createHarness();
});

afterEach(() => {
  harness.db.cleanup();
});

function makeSubmitInput(overrides: Partial<KycSubmitInput> = {}): KycSubmitInput {
  return {
    fullName: "Karim Haddad",
    idType: "CIN",
    idNumber: "CIN-123456",
    document: {
      data: JPEG_BYTES,
      filename: "identite.jpg",
      mimeType: "image/jpeg",
    },
    ...overrides,
  };
}

function captureError(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("Expected the callback to throw");
}

function expectAppError(run: () => unknown, code: ErrorCode): AppError {
  const error = captureError(run);
  expect(error).toBeInstanceOf(AppError);
  if (!(error instanceof AppError)) {
    throw new Error("Expected an AppError");
  }
  expect(error.code).toBe(code);
  expect(error.message.length).toBeGreaterThan(0);
  return error;
}

function getUser(h: Harness, userId: string): UserRow {
  const row = h.client.db.select().from(users).where(eq(users.id, userId)).get();
  if (row === undefined) {
    throw new Error(`Expected user ${userId} in the database`);
  }
  return row;
}

function getSubmission(h: Harness, submissionId: string) {
  const row = h.client.db
    .select()
    .from(kycSubmissions)
    .where(eq(kycSubmissions.id, submissionId))
    .get();
  if (row === undefined) {
    throw new Error(`Expected KYC submission ${submissionId} in the database`);
  }
  return row;
}

function getAllSubmissions(h: Harness) {
  return h.client.db.select().from(kycSubmissions).orderBy(sql`rowid asc`).all();
}

function listFiles(root: string): string[] {
  if (!existsSync(root)) {
    return [];
  }

  const files: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const absolute = path.join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFiles(absolute));
    } else if (entry.isFile()) {
      files.push(absolute);
    }
  }
  return files.sort();
}

function listStoredFiles(h: Harness): string[] {
  return listFiles(h.uploadDir).map((file) => path.relative(h.uploadDir, file));
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function expectStoredFile(h: Harness, documentPath: string, bytes: Uint8Array): string {
  expect(path.isAbsolute(documentPath)).toBe(false);
  expect(documentPath).toMatch(UUID_PATH_PATTERN);

  const absolute = path.resolve(h.uploadDir, documentPath);
  expect(isInside(h.uploadDir, absolute)).toBe(true);
  expect(path.dirname(absolute)).toBe(path.join(path.resolve(h.uploadDir), "kyc"));
  expect(existsSync(absolute)).toBe(true);
  expect(Buffer.from(readFileSync(absolute)).equals(Buffer.from(bytes))).toBe(true);
  return absolute;
}

function expectViewHasNoDocumentData(view: KycSubmissionView, documentPath?: string): void {
  expect(view).not.toHaveProperty("document");
  expect(view).not.toHaveProperty("documentPath");
  expect(view).not.toHaveProperty("documentData");
  expect(view).not.toHaveProperty("data");
  expect(view).not.toHaveProperty("filename");

  for (const value of Object.values(view)) {
    const isPrimitive =
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean";
    expect(isPrimitive).toBe(true);
  }

  const serialized = JSON.stringify(view);
  expect(serialized).not.toContain("kyc/");
  if (documentPath !== undefined) {
    expect(serialized).not.toContain(documentPath);
    expect(serialized).not.toContain(path.basename(documentPath));
  }
}

function expectNoStateChange(
  h: Harness,
  userId: string,
  before: { rows: number; files: string[] },
): void {
  expect(countRows(h.client, "kyc_submissions")).toBe(before.rows);
  expect(listStoredFiles(h)).toEqual(before.files);
  expect(getUser(h, userId).kycStatus).toBe("NOT_SUBMITTED");
  expect(h.service.getOwnerStatus(userId)).toEqual({
    status: "NOT_SUBMITTED",
    latestSubmission: null,
  });
}

describe("submit", () => {
  it.each([
    { label: "JPEG", bytes: JPEG_BYTES, mimeType: "image/jpeg", extension: "jpg" },
    { label: "PNG", bytes: PNG_BYTES, mimeType: "image/png", extension: "png" },
    { label: "PDF", bytes: PDF_BYTES, mimeType: "application/pdf", extension: "pdf" },
  ])(
    "accepts a valid $label document detected from magic bytes and stores it privately",
    ({ bytes, mimeType, extension }) => {
      const user = createUser(harness.client, { email: `valid-${extension}@example.com` });
      const submittedAt = harness.clock.now();

      const view = harness.service.submit(
        user.id,
        makeSubmitInput({
          idType: "PASSPORT",
          idNumber: "P-987654",
          document: {
            data: bytes,
            filename: `original.${extension}`,
            mimeType: "application/octet-stream",
          },
        }),
      );

      expect(view.id.length).toBeGreaterThan(0);
      expect(view).toMatchObject({
        userId: user.id,
        fullName: "Karim Haddad",
        idType: "PASSPORT",
        idNumber: "P-987654",
        documentMime: mimeType,
        status: "PENDING",
        rejectionReason: null,
        reviewedBy: null,
        reviewedAt: null,
        submittedAt,
      });
      expect(Number.isSafeInteger(view.submittedAt)).toBe(true);

      const row = getSubmission(harness, view.id);
      expect(row).toMatchObject({
        userId: user.id,
        fullName: "Karim Haddad",
        idType: "PASSPORT",
        idNumber: "P-987654",
        documentMime: mimeType,
        status: "PENDING",
        rejectionReason: null,
        reviewedBy: null,
        reviewedAt: null,
        createdAt: submittedAt,
      });
      expect(row.documentPath).toMatch(UUID_PATH_PATTERN);
      expect(row.documentPath).toMatch(new RegExp(`\\.${extension}$`));
      expect(row.documentPath).not.toContain("original");
      expect(path.basename(row.documentPath)).not.toBe(`original.${extension}`);

      expectStoredFile(harness, row.documentPath, bytes);
      expectViewHasNoDocumentData(view, row.documentPath);

      expect(getUser(harness, user.id).kycStatus).toBe("PENDING");
      const ownerStatus = harness.service.getOwnerStatus(user.id);
      expect(ownerStatus.status).toBe("PENDING");
      expect(ownerStatus.latestSubmission).toEqual(view);
      if (ownerStatus.latestSubmission === null) {
        throw new Error("Expected the latest submission");
      }
      expectViewHasNoDocumentData(ownerStatus.latestSubmission, row.documentPath);

      const other = createUser(harness.client, { email: `random-${extension}@example.com` });
      const otherView = harness.service.submit(
        other.id,
        makeSubmitInput({ document: { data: bytes, filename: `same.${extension}` } }),
      );
      const otherRow = getSubmission(harness, otherView.id);
      expect(path.basename(otherRow.documentPath)).not.toBe(path.basename(row.documentPath));
      expect(readdirSync(path.join(harness.uploadDir, "kyc"))).toHaveLength(2);
    },
  );

  it("ignores client filename and MIME type and rejects bytes with no allowed signature", () => {
    const svgNamedUser = createUser(harness.client, { email: "spoof-jpeg@example.com" });
    const jpegAsSvg = harness.service.submit(
      svgNamedUser.id,
      makeSubmitInput({
        document: {
          data: JPEG_BYTES,
          filename: "identity.svg",
          mimeType: "image/svg+xml",
        },
      }),
    );
    const jpegRow = getSubmission(harness, jpegAsSvg.id);
    expect(jpegAsSvg.documentMime).toBe("image/jpeg");
    expect(jpegRow.documentPath).toMatch(/\.jpg$/);
    expect(jpegRow.documentPath).not.toContain(".svg");
    expectStoredFile(harness, jpegRow.documentPath, JPEG_BYTES);

    const pdfNamedUser = createUser(harness.client, { email: "spoof-pdf@example.com" });
    const pdfAsJpeg = harness.service.submit(
      pdfNamedUser.id,
      makeSubmitInput({
        document: {
          data: PDF_BYTES,
          filename: "scan.jpg",
          mimeType: "image/jpeg",
        },
      }),
    );
    const pdfRow = getSubmission(harness, pdfAsJpeg.id);
    expect(pdfAsJpeg.documentMime).toBe("application/pdf");
    expect(pdfRow.documentPath).toMatch(/\.pdf$/);
    expect(pdfRow.documentPath).not.toContain("scan.jpg");
    expectStoredFile(harness, pdfRow.documentPath, PDF_BYTES);

    const fakeUser = createUser(harness.client, { email: "spoof-text@example.com" });
    const rowsBefore = countRows(harness.client, "kyc_submissions");
    const filesBefore = listStoredFiles(harness);

    expectAppError(
      () =>
        harness.service.submit(
          fakeUser.id,
          makeSubmitInput({
            document: {
              data: UNKNOWN_BYTES,
              filename: "identity.jpg",
              mimeType: "image/jpeg",
            },
          }),
        ),
      "VALIDATION_ERROR",
    );

    expect(countRows(harness.client, "kyc_submissions")).toBe(rowsBefore);
    expect(listStoredFiles(harness)).toEqual(filesBefore);
    expect(getUser(harness, fakeUser.id).kycStatus).toBe("NOT_SUBMITTED");
  });

  it("throws NOT_FOUND for an unknown user and reports NOT_SUBMITTED without a submission", () => {
    const user = createUser(harness.client, { email: "no-submission@example.com" });

    expect(harness.service.getOwnerStatus(user.id)).toEqual({
      status: "NOT_SUBMITTED",
      latestSubmission: null,
    });

    expectAppError(() => harness.service.submit("missing-user", makeSubmitInput()), "NOT_FOUND");
    expectAppError(() => harness.service.getOwnerStatus("missing-user"), "NOT_FOUND");

    expect(countRows(harness.client, "kyc_submissions")).toBe(0);
    expect(listStoredFiles(harness)).toEqual([]);
  });

  it("rejects a duplicate pending submission without writing another row or file", () => {
    const user = createUser(harness.client, { email: "duplicate@example.com" });
    const first = harness.service.submit(user.id, makeSubmitInput());
    const rowsBefore = countRows(harness.client, "kyc_submissions");
    const filesBefore = listStoredFiles(harness);

    expectAppError(
      () =>
        harness.service.submit(
          user.id,
          makeSubmitInput({ document: { data: PNG_BYTES, filename: "second.png" } }),
        ),
      "CONFLICT",
    );

    expect(countRows(harness.client, "kyc_submissions")).toBe(rowsBefore);
    expect(listStoredFiles(harness)).toEqual(filesBefore);
    expect(getUser(harness, user.id).kycStatus).toBe("PENDING");
    expect(harness.service.getOwnerStatus(user.id)).toMatchObject({
      status: "PENDING",
      latestSubmission: { id: first.id, status: "PENDING" },
    });
  });

  it("lets a rejected user resubmit and keeps the old rejected history", () => {
    const user = createUser(harness.client, { email: "resubmit@example.com" });
    const admin = createAdmin(harness.client, { email: "resubmit-admin@example.com" });
    const first = harness.service.submit(user.id, makeSubmitInput());
    const rejectedAt = REAL_NOW + 5_000;
    harness.setNow(rejectedAt);

    const rejected = harness.service.reject(admin.id, first.id, "Document illisible");
    expect(rejected).toMatchObject({
      id: first.id,
      status: "REJECTED",
      rejectionReason: "Document illisible",
      reviewedBy: admin.id,
      reviewedAt: rejectedAt,
    });
    expect(getUser(harness, user.id).kycStatus).toBe("REJECTED");
    expect(harness.service.getOwnerStatus(user.id)).toMatchObject({
      status: "REJECTED",
      latestSubmission: {
        id: first.id,
        status: "REJECTED",
        rejectionReason: "Document illisible",
      },
    });

    const resubmittedAt = rejectedAt + 5_000;
    harness.setNow(resubmittedAt);
    const second = harness.service.submit(
      user.id,
      makeSubmitInput({ document: { data: PNG_BYTES, filename: "second.png" } }),
    );

    expect(second.id).not.toBe(first.id);
    expect(second.status).toBe("PENDING");
    expect(second.submittedAt).toBe(resubmittedAt);
    expect(getUser(harness, user.id).kycStatus).toBe("PENDING");
    expect(harness.service.getOwnerStatus(user.id)).toMatchObject({
      status: "PENDING",
      latestSubmission: { id: second.id, status: "PENDING" },
    });

    const rows = getAllSubmissions(harness);
    expect(rows.map((row) => row.id)).toEqual([first.id, second.id]);
    expect(rows[0]).toMatchObject({
      id: first.id,
      status: "REJECTED",
      rejectionReason: "Document illisible",
      reviewedBy: admin.id,
      reviewedAt: rejectedAt,
    });
    expect(rows[1]).toMatchObject({
      id: second.id,
      status: "PENDING",
      rejectionReason: null,
      reviewedBy: null,
      reviewedAt: null,
    });
    expect(readdirSync(path.join(harness.uploadDir, "kyc"))).toHaveLength(2);
  });

  it("rejects resubmission by an approved user without writing another row or file", () => {
    const user = createUser(harness.client, { email: "approved-resubmit@example.com" });
    const admin = createAdmin(harness.client, { email: "approved-admin@example.com" });
    const first = harness.service.submit(user.id, makeSubmitInput());
    harness.setNow(REAL_NOW + 5_000);
    harness.service.approve(admin.id, first.id);

    const rowsBefore = countRows(harness.client, "kyc_submissions");
    const filesBefore = listStoredFiles(harness);

    expectAppError(
      () =>
        harness.service.submit(
          user.id,
          makeSubmitInput({ document: { data: PDF_BYTES, filename: "third.pdf" } }),
        ),
      "CONFLICT",
    );

    expect(countRows(harness.client, "kyc_submissions")).toBe(rowsBefore);
    expect(listStoredFiles(harness)).toEqual(filesBefore);
    expect(getUser(harness, user.id).kycStatus).toBe("APPROVED");
  });

  const INVALID_CASES: Array<{
    name: string;
    mutate: (input: KycSubmitInput) => KycSubmitInput;
  }> = [
    {
      name: "a full name shorter than 2 characters after trimming",
      mutate: (input) => ({ ...input, fullName: " A " }),
    },
    {
      name: "a full name longer than 120 characters",
      mutate: (input) => ({ ...input, fullName: "A".repeat(121) }),
    },
    {
      name: "an id type outside CIN and PASSPORT",
      mutate: (input) => ({ ...input, idType: "DRIVING_LICENCE" as KycIdType }),
    },
    {
      name: "an id number shorter than 3 characters after trimming",
      mutate: (input) => ({ ...input, idNumber: " AB " }),
    },
    {
      name: "an id number longer than 40 characters",
      mutate: (input) => ({ ...input, idNumber: "B".repeat(41) }),
    },
    {
      name: "an empty document",
      mutate: (input) => ({
        ...input,
        document: { data: new Uint8Array(0), filename: "empty.jpg", mimeType: "image/jpeg" },
      }),
    },
    {
      name: "an unknown document signature",
      mutate: (input) => ({
        ...input,
        document: {
          data: UNKNOWN_BYTES,
          filename: "unknown.jpg",
          mimeType: "image/jpeg",
        },
      }),
    },
    {
      name: "a document shorter than every allowed signature",
      mutate: (input) => ({
        ...input,
        document: {
          data: new Uint8Array([0x00]),
          filename: "tiny.jpg",
          mimeType: "image/jpeg",
        },
      }),
    },
    {
      name: "an SVG document labelled as PNG",
      mutate: (input) => ({
        ...input,
        document: { data: SVG_BYTES, filename: "identity.png", mimeType: "image/png" },
      }),
    },
    {
      name: "a document larger than 10 MiB",
      mutate: (input) => {
        const oversized = new Uint8Array(TEN_MIB + 1);
        oversized.set([0xff, 0xd8, 0xff]);
        return {
          ...input,
          document: { data: oversized, filename: "large.jpg", mimeType: "image/jpeg" },
        };
      },
    },
  ];

  it.each(INVALID_CASES)(
    "rejects $name with VALIDATION_ERROR and no side effects",
    ({ mutate }) => {
      const user = createUser(harness.client, { email: "invalid@example.com" });
      const before = {
        rows: countRows(harness.client, "kyc_submissions"),
        files: listStoredFiles(harness),
      };

      expectAppError(
        () => harness.service.submit(user.id, mutate(makeSubmitInput())),
        "VALIDATION_ERROR",
      );

      expectNoStateChange(harness, user.id, before);
    },
  );

  it("accepts the inclusive full name and id number length boundaries", () => {
    const minimumUser = createUser(harness.client, { email: "minimum@example.com" });
    const maximumUser = createUser(harness.client, { email: "maximum@example.com" });

    const minimum = harness.service.submit(
      minimumUser.id,
      makeSubmitInput({ fullName: "AB", idNumber: "ABC" }),
    );
    const maximum = harness.service.submit(
      maximumUser.id,
      makeSubmitInput({ fullName: "A".repeat(120), idNumber: "B".repeat(40) }),
    );

    expect(minimum.status).toBe("PENDING");
    expect(maximum.status).toBe("PENDING");
    expect(getUser(harness, minimumUser.id).kycStatus).toBe("PENDING");
    expect(getUser(harness, maximumUser.id).kycStatus).toBe("PENDING");
  });
});

describe("admin authorization", () => {
  it("forbids non-admin and unknown admin callers for every admin operation", () => {
    const owner = createUser(harness.client, { email: "authz-owner@example.com" });
    const otherUser = createUser(harness.client, { email: "authz-user@example.com" });
    const submission = harness.service.submit(owner.id, makeSubmitInput());

    const operations: Array<[string, (callerId: string) => unknown]> = [
      ["list", (callerId) => harness.service.list(callerId)],
      ["getDetail", (callerId) => harness.service.getDetail(callerId, submission.id)],
      ["getDocument", (callerId) => harness.service.getDocument(callerId, submission.id)],
      ["approve", (callerId) => harness.service.approve(callerId, submission.id)],
      ["reject", (callerId) => harness.service.reject(callerId, submission.id, "Motif valide")],
    ];

    for (const callerId of [otherUser.id, "unknown-admin"]) {
      for (const [, operation] of operations) {
        expectAppError(() => operation(callerId), "FORBIDDEN");
      }
    }

    expect(getSubmission(harness, submission.id).status).toBe("PENDING");
    expect(getUser(harness, owner.id).kycStatus).toBe("PENDING");
  });

  it("forbids the owner from downloading the document", () => {
    const owner = createUser(harness.client, { email: "owner-download@example.com" });
    const submission = harness.service.submit(owner.id, makeSubmitInput());

    expectAppError(() => harness.service.getDocument(owner.id, submission.id), "FORBIDDEN");
  });

  it("lets an admin download the exact stored bytes, detected MIME, and random filename", () => {
    const owner = createUser(harness.client, { email: "admin-download@example.com" });
    const admin = createAdmin(harness.client, { email: "admin-downloader@example.com" });
    const submission = harness.service.submit(
      owner.id,
      makeSubmitInput({
        document: {
          data: PNG_BYTES,
          filename: "original-name.png",
          mimeType: "image/svg+xml",
        },
      }),
    );
    const row = getSubmission(harness, submission.id);
    const storedName = path.basename(row.documentPath);

    const document = harness.service.getDocument(admin.id, submission.id);

    expect(Buffer.from(document.data).equals(Buffer.from(PNG_BYTES))).toBe(true);
    expect(document.mimeType).toBe("image/png");
    expect(document.filename).toBe(storedName);
    expect(document.filename).not.toBe("original-name.png");
    expect(document.filename).not.toContain("original");
    expect(document.filename).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/,
    );

    rmSync(path.resolve(harness.uploadDir, row.documentPath));
    expectAppError(() => harness.service.getDocument(admin.id, submission.id), "NOT_FOUND");
    expectAppError(() => harness.service.getDocument(admin.id, "missing-submission"), "NOT_FOUND");
  });
});

describe("admin list and detail", () => {
  it("returns views newest first, filters by status, and hides document data", () => {
    const firstUser = createUser(harness.client, { email: "list-first@example.com" });
    const secondUser = createUser(harness.client, { email: "list-second@example.com" });
    const thirdUser = createUser(harness.client, { email: "list-third@example.com" });
    const admin = createAdmin(harness.client, { email: "list-admin@example.com" });

    harness.setNow(REAL_NOW);
    const first = harness.service.submit(firstUser.id, makeSubmitInput());
    harness.setNow(REAL_NOW + 1_000);
    const second = harness.service.submit(
      secondUser.id,
      makeSubmitInput({ document: { data: PNG_BYTES, filename: "second.png" } }),
    );
    harness.setNow(REAL_NOW + 2_000);
    const third = harness.service.submit(
      thirdUser.id,
      makeSubmitInput({ document: { data: PDF_BYTES, filename: "third.pdf" } }),
    );

    const all = harness.service.list(admin.id);
    expect(all.map((view) => view.id)).toEqual([third.id, second.id, first.id]);
    expect(all.map((view) => view.submittedAt).sort((a, b) => b - a)).toEqual([
      REAL_NOW + 2_000,
      REAL_NOW + 1_000,
      REAL_NOW,
    ]);
    for (const view of all) {
      expectViewHasNoDocumentData(view, getSubmission(harness, view.id).documentPath);
    }

    expect(harness.service.list(admin.id, "PENDING").map((view) => view.id)).toEqual([
      third.id,
      second.id,
      first.id,
    ]);
    expect(harness.service.list(admin.id, "APPROVED")).toEqual([]);
    expect(harness.service.list(admin.id, "REJECTED")).toEqual([]);

    harness.setNow(REAL_NOW + 3_000);
    harness.service.approve(admin.id, second.id);

    expect(harness.service.list(admin.id, "APPROVED").map((view) => view.id)).toEqual([second.id]);
    expect(harness.service.list(admin.id, "PENDING").map((view) => view.id)).toEqual([
      third.id,
      first.id,
    ]);
    expect(harness.service.list(admin.id).map((view) => view.id)).toEqual([
      third.id,
      second.id,
      first.id,
    ]);

    const detail = harness.service.getDetail(admin.id, second.id);
    expect(detail).toMatchObject({
      id: second.id,
      userId: secondUser.id,
      status: "APPROVED",
      reviewedBy: admin.id,
      reviewedAt: REAL_NOW + 3_000,
    });
    expectViewHasNoDocumentData(detail, getSubmission(harness, second.id).documentPath);

    expectAppError(() => harness.service.getDetail(admin.id, "missing-submission"), "NOT_FOUND");
  });
});

describe("approve", () => {
  it("moves a pending submission and its user to APPROVED with the injected review time", () => {
    const owner = createUser(harness.client, { email: "approve-owner@example.com" });
    const admin = createAdmin(harness.client, { email: "approve-admin@example.com" });
    const submission = harness.service.submit(owner.id, makeSubmitInput());
    const reviewedAt = REAL_NOW + 10_000;
    harness.setNow(reviewedAt);

    const approved = harness.service.approve(admin.id, submission.id);

    expect(approved).toMatchObject({
      id: submission.id,
      userId: owner.id,
      status: "APPROVED",
      rejectionReason: null,
      reviewedBy: admin.id,
      reviewedAt,
    });
    expect(Number.isSafeInteger(approved.reviewedAt)).toBe(true);
    expect(approved.submittedAt).toBe(submission.submittedAt);
    expect(getSubmission(harness, submission.id)).toMatchObject({
      status: "APPROVED",
      reviewedBy: admin.id,
      reviewedAt,
      rejectionReason: null,
    });
    expect(getUser(harness, owner.id).kycStatus).toBe("APPROVED");
    expect(harness.service.getOwnerStatus(owner.id)).toMatchObject({
      status: "APPROVED",
      latestSubmission: { id: submission.id, status: "APPROVED", reviewedBy: admin.id },
    });

    expectAppError(() => harness.service.approve(admin.id, submission.id), "CONFLICT");
    expect(getSubmission(harness, submission.id).reviewedAt).toBe(reviewedAt);
    expect(getUser(harness, owner.id).kycStatus).toBe("APPROVED");

    expectAppError(() => harness.service.approve(admin.id, "missing-submission"), "NOT_FOUND");
  });
});

describe("reject", () => {
  it("validates the reason, then moves a pending submission and its user to REJECTED", () => {
    const owner = createUser(harness.client, { email: "reject-owner@example.com" });
    const admin = createAdmin(harness.client, { email: "reject-admin@example.com" });
    const submission = harness.service.submit(owner.id, makeSubmitInput());
    const reviewedAt = REAL_NOW + 20_000;
    harness.setNow(reviewedAt);

    for (const reason of ["", "   ", "ab", "a".repeat(501)]) {
      expectAppError(
        () => harness.service.reject(admin.id, submission.id, reason),
        "VALIDATION_ERROR",
      );
      expect(getSubmission(harness, submission.id)).toMatchObject({
        status: "PENDING",
        rejectionReason: null,
        reviewedBy: null,
        reviewedAt: null,
      });
      expect(getUser(harness, owner.id).kycStatus).toBe("PENDING");
    }

    const rejected = harness.service.reject(admin.id, submission.id, "Document expiré");

    expect(rejected).toMatchObject({
      id: submission.id,
      userId: owner.id,
      status: "REJECTED",
      rejectionReason: "Document expiré",
      reviewedBy: admin.id,
      reviewedAt,
    });
    expect(Number.isSafeInteger(rejected.reviewedAt)).toBe(true);
    expect(getSubmission(harness, submission.id)).toMatchObject({
      status: "REJECTED",
      rejectionReason: "Document expiré",
      reviewedBy: admin.id,
      reviewedAt,
    });
    expect(getUser(harness, owner.id).kycStatus).toBe("REJECTED");
    expect(harness.service.getOwnerStatus(owner.id)).toMatchObject({
      status: "REJECTED",
      latestSubmission: {
        id: submission.id,
        status: "REJECTED",
        rejectionReason: "Document expiré",
      },
    });

    expectAppError(
      () => harness.service.reject(admin.id, submission.id, "Autre motif"),
      "CONFLICT",
    );
    expect(getSubmission(harness, submission.id).rejectionReason).toBe("Document expiré");
    expectAppError(() => harness.service.approve(admin.id, submission.id), "CONFLICT");
    expectAppError(
      () => harness.service.reject(admin.id, "missing-submission", "Motif valide"),
      "NOT_FOUND",
    );
  });
});

describe("storage privacy and timestamps", () => {
  it("uses path-safe random names outside public/ and data/ and cleans up its temp root", () => {
    const owner = createUser(harness.client, { email: "privacy-owner@example.com" });
    const submittedAt = REAL_NOW + 30_000;
    harness.setNow(submittedAt);

    const view = harness.service.submit(
      owner.id,
      makeSubmitInput({
        document: {
          data: JPEG_BYTES,
          filename: "../../public/uploads/evil.jpg",
          mimeType: "image/jpeg",
        },
      }),
    );
    const row = getSubmission(harness, view.id);
    const absolute = expectStoredFile(harness, row.documentPath, JPEG_BYTES);

    expect(view.submittedAt).toBe(submittedAt);
    expect(Number.isSafeInteger(view.submittedAt)).toBe(true);
    expect(row.createdAt).toBe(submittedAt);
    expect(Number.isSafeInteger(row.createdAt)).toBe(true);

    expect(row.documentPath).not.toContain("..");
    expect(row.documentPath).not.toContain("public");
    expect(row.documentPath).not.toContain("evil.jpg");
    expect(JSON.stringify(view)).not.toContain("evil.jpg");
    expect(isInside(PUBLIC_DIR, absolute)).toBe(false);
    expect(isInside(REPOSITORY_DATA_DIR, absolute)).toBe(false);
    expect(absolute.startsWith(`${path.resolve(harness.uploadDir)}${path.sep}`)).toBe(true);
    expect(existsSync(path.resolve(harness.uploadDir, "..", "public", "uploads", "evil.jpg"))).toBe(
      false,
    );

    const tempDir = harness.db.dir;
    expect(existsSync(tempDir)).toBe(true);
    harness.db.cleanup();
    expect(existsSync(tempDir)).toBe(false);
  });
});
