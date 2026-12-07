import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listingImages } from "../../src/db/schema.js";
import {
  type AuthSessionCookies,
  createAuthSession,
  createKycUser,
  createListing as createListingRow,
  createTestHttpApp,
  type ListingRow,
  request,
  type TestHttpApp,
  type UserRow,
  UUID_RE,
} from "../helpers/index.js";

// M4-04 listing images contract (manager-defined, PLAN.md §8.1, §9, §10.6;
// docs/API.md §6, §14):
// - POST /api/v1/listings/:id/images is KYC-owner multipart on field `image`, no
//   idempotency key. It accepts JPEG, PNG, and WebP by magic bytes only, ignores the
//   client filename and MIME type, enforces 5 * 1024 * 1024 bytes and three images
//   total, stores random UUID filenames, and returns { id, url, mime, size_bytes,
//   sort_order }.
// - SVG and unknown bytes -> 422; non-editable listings -> 409 CONFLICT; unknown
//   listing -> 404; another seller -> 403; a fourth image -> 409 CONFLICT.
// - DELETE /api/v1/listings/:id/images/:imageId removes the row and the file and
//   returns 204. The last image -> 409 CONFLICT; unknown image -> 404; another
//   seller -> 403.
// - GET /media/listings/:file is public and serves only uploaded listing images with
//   the stored MIME, the exact bytes, and X-Content-Type-Options: nosniff. Unknown
//   names and traversal attempts -> 404; KYC files under the upload root are never
//   served through it.
//
// Tests use the real Hono app, real services, real temporary SQLite, real files, real
// sessions, and the injected clock. No domain, service, or database mock.

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const UUID_FILE_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/i;
const IMAGE_URL_RE =
  /^\/media\/listings\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/i;
const IMAGE_KEYS = ["id", "mime", "size_bytes", "sort_order", "url"];

const JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);
const SVG_BYTES = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
);
const PDF_BYTES = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n");
const FAKE_BYTES = new TextEncoder().encode("plain text pretending to be a listing image");

type ListingImageDto = {
  id: string;
  url: string;
  mime: string;
  size_bytes: number;
  sort_order: number;
};

type ImageBody = { data: ListingImageDto };

type ErrorEnvelope = {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

let harness: TestHttpApp;
let owner: UserRow;
let ownerSession: AuthSessionCookies;
let otherSeller: UserRow;
let otherSession: AuthSessionCookies;
let listing: ListingRow;

beforeEach(() => {
  harness = createTestHttpApp();
  owner = createKycUser(harness.client, { email: "images-owner@example.com" });
  ownerSession = createAuthSession(harness, owner);
  otherSeller = createKycUser(harness.client, { email: "images-other@example.com" });
  otherSession = createAuthSession(harness, otherSeller);
  listing = createListingRow(harness.client, { seller: owner });
});

afterEach(() => {
  harness.cleanup();
});

function imageFile(bytes: Uint8Array<ArrayBuffer>, name: string, type: string): File {
  return new File([bytes], name, { type });
}

function newListing(
  ownerUser: UserRow = owner,
  status: ListingRow["status"] = "ACTIVE",
): ListingRow {
  return createListingRow(harness.client, { seller: ownerUser, status });
}

function filesUnderUploads(): string[] {
  if (!existsSync(harness.uploadDir)) {
    return [];
  }
  return (readdirSync(harness.uploadDir, { recursive: true, encoding: "utf8" }) as string[])
    .filter((entry) => statSync(path.join(harness.uploadDir, entry)).isFile())
    .sort();
}

async function expectError(
  response: Response,
  status: number,
  code: string,
): Promise<ErrorEnvelope> {
  expect(response.status).toBe(status);
  const requestId = response.headers.get("x-request-id");
  expect(requestId).toMatch(UUID_RE);

  const body = (await response.json()) as ErrorEnvelope;
  expect(body.error.code).toBe(code);
  expect(body.error.request_id).toBe(requestId);
  expect(body.error.details).toEqual({});
  expect(typeof body.error.message).toBe("string");
  expect(body.error.message.length).toBeGreaterThan(0);
  return body;
}

async function uploadImage(
  listingId: string,
  session: AuthSessionCookies,
  file: File,
): Promise<Response> {
  harness.rateLimiter.reset();
  const form = new FormData();
  form.set("image", file);
  return request(harness.app, `/api/v1/listings/${listingId}/images`, {
    cookies: session.cookies,
    csrf: session.csrfToken,
    form,
  });
}

async function deleteImage(
  listingId: string,
  imageId: string,
  session: AuthSessionCookies,
): Promise<Response> {
  return request(harness.app, `/api/v1/listings/${listingId}/images/${imageId}`, {
    method: "DELETE",
    cookies: session.cookies,
    csrf: session.csrfToken,
  });
}

function readImageRow(id: string): typeof listingImages.$inferSelect | undefined {
  return harness.client.db.select().from(listingImages).where(eq(listingImages.id, id)).get();
}

function imageCount(listingId: string): number {
  return harness.client.db
    .select()
    .from(listingImages)
    .where(eq(listingImages.listingId, listingId))
    .all().length;
}

function expectImageShape(image: ListingImageDto): void {
  expect(Object.keys(image).sort()).toEqual(IMAGE_KEYS);
  expect(typeof image.id).toBe("string");
  expect(image.id.length).toBeGreaterThan(0);
  expect(image.url).toMatch(IMAGE_URL_RE);
  expect(Number.isInteger(image.size_bytes)).toBe(true);
  expect(Number.isInteger(image.sort_order)).toBe(true);
}

async function fetchMedia(url: string): Promise<Response> {
  return request(harness.app, url);
}

function expectBytes(actual: Uint8Array, expected: Uint8Array): void {
  expect(Array.from(actual)).toEqual(Array.from(expected));
}

describe("POST /api/v1/listings/:id/images", () => {
  it("accepts JPEG, PNG, and WebP by magic bytes and serves the exact bytes", async () => {
    const cases = [
      { bytes: JPEG_BYTES, mime: "image/jpeg", extension: "jpg", name: "photo.jpg" },
      { bytes: PNG_BYTES, mime: "image/png", extension: "png", name: "photo.png" },
      { bytes: WEBP_BYTES, mime: "image/webp", extension: "webp", name: "photo.webp" },
    ] as const;

    for (const [index, testCase] of cases.entries()) {
      const response = await uploadImage(
        listing.id,
        ownerSession,
        imageFile(testCase.bytes, testCase.name, testCase.mime),
      );
      expect(response.status).toBe(201);
      const body = (await response.json()) as ImageBody;
      expectImageShape(body.data);
      expect(body.data.mime).toBe(testCase.mime);
      expect(body.data.size_bytes).toBe(testCase.bytes.length);
      expect(body.data.sort_order).toBe(index);
      expect(body.data.url.endsWith(`.${testCase.extension}`)).toBe(true);

      const media = await fetchMedia(body.data.url);
      expect(media.status).toBe(200);
      expect(media.headers.get("content-type")?.split(";")[0]).toBe(testCase.mime);
      expect(media.headers.get("x-content-type-options")).toBe("nosniff");
      expectBytes(new Uint8Array(await media.arrayBuffer()), testCase.bytes);
    }

    expect(imageCount(listing.id)).toBe(3);
  });

  it("detects the format from bytes and ignores client filename and MIME", async () => {
    const pngAsJpeg = await uploadImage(
      listing.id,
      ownerSession,
      imageFile(PNG_BYTES, "photo.jpg", "image/jpeg"),
    );
    expect(pngAsJpeg.status).toBe(201);
    const pngBody = (await pngAsJpeg.json()) as ImageBody;
    expectImageShape(pngBody.data);
    expect(pngBody.data.mime).toBe("image/png");
    expect(pngBody.data.url.endsWith(".png")).toBe(true);

    const jpegAsPdf = await uploadImage(
      listing.id,
      ownerSession,
      imageFile(JPEG_BYTES, "facture.pdf", "application/pdf"),
    );
    expect(jpegAsPdf.status).toBe(201);
    const jpegBody = (await jpegAsPdf.json()) as ImageBody;
    expectImageShape(jpegBody.data);
    expect(jpegBody.data.mime).toBe("image/jpeg");
    expect(jpegBody.data.url.endsWith(".jpg")).toBe(true);
  });

  it("accepts the real JPEG fixture", async () => {
    const fixture = new Uint8Array(
      readFileSync(new URL("../fixtures/kyc-document.jpg", import.meta.url)),
    );
    const response = await uploadImage(
      listing.id,
      ownerSession,
      imageFile(fixture, "document.jpg", "image/jpeg"),
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as ImageBody;
    expectImageShape(body.data);
    expect(body.data.mime).toBe("image/jpeg");
    expect(body.data.size_bytes).toBe(fixture.length);

    const media = await fetchMedia(body.data.url);
    expect(media.status).toBe(200);
    expect(media.headers.get("content-type")?.split(";")[0]).toBe("image/jpeg");
    expectBytes(new Uint8Array(await media.arrayBuffer()), fixture);
  });

  const rejectedFiles: ReadonlyArray<readonly [string, File]> = [
    ["SVG named as an image", imageFile(SVG_BYTES, "image.svg", "image/svg+xml")],
    ["SVG bytes with a JPEG name", imageFile(SVG_BYTES, "image.jpg", "image/jpeg")],
    ["unknown text bytes", imageFile(FAKE_BYTES, "image.jpg", "image/jpeg")],
    ["PDF for a listing image", imageFile(PDF_BYTES, "document.pdf", "application/pdf")],
    ["empty file", imageFile(new Uint8Array(), "empty.jpg", "image/jpeg")],
  ];

  it.each(rejectedFiles)("rejects %s with 422 and no side effects", async (_label, file) => {
    const beforeFiles = filesUnderUploads();
    const beforeRows = imageCount(listing.id);

    await expectError(await uploadImage(listing.id, ownerSession, file), 422, "VALIDATION_ERROR");

    expect(imageCount(listing.id)).toBe(beforeRows);
    expect(filesUnderUploads()).toEqual(beforeFiles);
  });

  it("accepts exactly 5 MB and rejects 5 MB plus one byte", async () => {
    const maximum = new Uint8Array(MAX_IMAGE_BYTES);
    maximum.set(JPEG_BYTES);
    const accepted = await uploadImage(
      listing.id,
      ownerSession,
      imageFile(maximum, "maximum.jpg", "image/jpeg"),
    );
    expect(accepted.status).toBe(201);
    const acceptedBody = (await accepted.json()) as ImageBody;
    expect(acceptedBody.data.size_bytes).toBe(MAX_IMAGE_BYTES);

    const oversized = new Uint8Array(MAX_IMAGE_BYTES + 1);
    oversized.set(JPEG_BYTES);
    const beforeRows = imageCount(listing.id);
    await expectError(
      await uploadImage(
        listing.id,
        ownerSession,
        imageFile(oversized, "trop-gros.jpg", "image/jpeg"),
      ),
      422,
      "VALIDATION_ERROR",
    );
    expect(imageCount(listing.id)).toBe(beforeRows);
  });

  it("rejects a fourth image with 409 CONFLICT and keeps the first three", async () => {
    for (let index = 0; index < 3; index += 1) {
      const response = await uploadImage(
        listing.id,
        ownerSession,
        imageFile(JPEG_BYTES, `image-${index}.jpg`, "image/jpeg"),
      );
      expect(response.status).toBe(201);
    }
    const beforeFiles = filesUnderUploads();

    await expectError(
      await uploadImage(
        listing.id,
        ownerSession,
        imageFile(PNG_BYTES, "quatrieme.png", "image/png"),
      ),
      409,
      "CONFLICT",
    );

    expect(imageCount(listing.id)).toBe(3);
    expect(filesUnderUploads()).toEqual(beforeFiles);
  });

  it.each(["SOLD", "EXPIRED", "REMOVED"] as const)(
    "rejects uploads to a %s listing with 409 CONFLICT",
    async (status) => {
      const frozen = newListing(owner, status);
      const beforeFiles = filesUnderUploads();

      await expectError(
        await uploadImage(
          frozen.id,
          ownerSession,
          imageFile(JPEG_BYTES, "photo.jpg", "image/jpeg"),
        ),
        409,
        "CONFLICT",
      );

      expect(imageCount(frozen.id)).toBe(0);
      expect(filesUnderUploads()).toEqual(beforeFiles);
    },
  );

  it("allows uploads to ACTIVE and PAUSED listings", async () => {
    const paused = newListing(owner, "PAUSED");

    const activeResponse = await uploadImage(
      listing.id,
      ownerSession,
      imageFile(JPEG_BYTES, "active.jpg", "image/jpeg"),
    );
    expect(activeResponse.status).toBe(201);

    const pausedResponse = await uploadImage(
      paused.id,
      ownerSession,
      imageFile(PNG_BYTES, "paused.png", "image/png"),
    );
    expect(pausedResponse.status).toBe(201);
    expect(imageCount(listing.id)).toBe(1);
    expect(imageCount(paused.id)).toBe(1);
  });

  it("returns 404 for an unknown listing", async () => {
    await expectError(
      await uploadImage(
        "listing_missing",
        ownerSession,
        imageFile(JPEG_BYTES, "photo.jpg", "image/jpeg"),
      ),
      404,
      "NOT_FOUND",
    );
  });

  it("returns 403 FORBIDDEN to another seller without storing a file", async () => {
    const beforeFiles = filesUnderUploads();

    await expectError(
      await uploadImage(listing.id, otherSession, imageFile(JPEG_BYTES, "photo.jpg", "image/jpeg")),
      403,
      "FORBIDDEN",
    );

    expect(imageCount(listing.id)).toBe(0);
    expect(filesUnderUploads()).toEqual(beforeFiles);
  });

  it("neutralizes traversal in the client filename and stores a random UUID name", async () => {
    const response = await uploadImage(
      listing.id,
      ownerSession,
      imageFile(JPEG_BYTES, "../../etc/passwd.jpg", "image/jpeg"),
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as ImageBody;
    expectImageShape(body.data);
    expect(body.data.url).not.toContain("passwd");
    expect(body.data.url).not.toContain("..");

    const row = readImageRow(body.data.id);
    expect(row).toBeDefined();
    if (row === undefined) {
      return;
    }
    const basename = path.basename(row.path);
    expect(basename).toMatch(UUID_FILE_RE);
    expect(row.path).not.toContain("..");

    const root = path.resolve(harness.uploadDir);
    const absolute = path.resolve(harness.uploadDir, row.path);
    expect(absolute.startsWith(`${root}${path.sep}`)).toBe(true);
    expect(existsSync(absolute)).toBe(true);
  });
});

describe("DELETE /api/v1/listings/:id/images/:imageId", () => {
  async function uploadOne(listingId = listing.id): Promise<ListingImageDto> {
    const response = await uploadImage(
      listingId,
      ownerSession,
      imageFile(JPEG_BYTES, "photo.jpg", "image/jpeg"),
    );
    expect(response.status).toBe(201);
    return ((await response.json()) as ImageBody).data;
  }

  it("removes the row and the file and returns an empty 204", async () => {
    const first = await uploadOne();
    const second = await uploadOne();
    const firstRow = readImageRow(first.id);
    expect(firstRow).toBeDefined();
    if (firstRow === undefined) {
      return;
    }
    const firstAbsolute = path.resolve(harness.uploadDir, firstRow.path);
    expect(existsSync(firstAbsolute)).toBe(true);

    const response = await deleteImage(listing.id, first.id, ownerSession);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");

    expect(readImageRow(first.id)).toBeUndefined();
    expect(existsSync(firstAbsolute)).toBe(false);
    expect((await fetchMedia(first.url)).status).toBe(404);

    expect(readImageRow(second.id)).toBeDefined();
    expect((await fetchMedia(second.url)).status).toBe(200);
    expect(imageCount(listing.id)).toBe(1);
  });

  it("refuses to remove the last remaining image with 409 CONFLICT", async () => {
    const only = await uploadOne();
    const row = readImageRow(only.id);
    expect(row).toBeDefined();
    if (row === undefined) {
      return;
    }

    await expectError(await deleteImage(listing.id, only.id, ownerSession), 409, "CONFLICT");

    expect(readImageRow(only.id)).toBeDefined();
    expect(existsSync(path.resolve(harness.uploadDir, row.path))).toBe(true);
    expect((await fetchMedia(only.url)).status).toBe(200);
  });

  it("returns 404 for an unknown image", async () => {
    await expectError(
      await deleteImage(listing.id, "image_missing", ownerSession),
      404,
      "NOT_FOUND",
    );
  });

  it("returns 404 when the image belongs to another listing", async () => {
    const image = await uploadOne();
    const secondListing = newListing(owner);

    await expectError(
      await deleteImage(secondListing.id, image.id, ownerSession),
      404,
      "NOT_FOUND",
    );
    expect(readImageRow(image.id)).toBeDefined();
  });

  it("returns 403 FORBIDDEN to another seller and keeps the image", async () => {
    const image = await uploadOne();
    const row = readImageRow(image.id);
    expect(row).toBeDefined();
    if (row === undefined) {
      return;
    }

    await expectError(await deleteImage(listing.id, image.id, otherSession), 403, "FORBIDDEN");

    expect(readImageRow(image.id)).toBeDefined();
    expect(existsSync(path.resolve(harness.uploadDir, row.path))).toBe(true);
  });

  it("returns 404 for an unknown listing", async () => {
    const image = await uploadOne();
    await expectError(
      await deleteImage("listing_missing", image.id, ownerSession),
      404,
      "NOT_FOUND",
    );
  });
});

describe("GET /media/listings/:file", () => {
  it("is public and serves only the uploaded listing image", async () => {
    const response = await uploadImage(
      listing.id,
      ownerSession,
      imageFile(PNG_BYTES, "photo.png", "image/png"),
    );
    expect(response.status).toBe(201);
    const image = ((await response.json()) as ImageBody).data;

    const media = await fetchMedia(image.url);
    expect(media.status).toBe(200);
    expect(media.headers.get("content-type")?.split(";")[0]).toBe("image/png");
    expect(media.headers.get("x-content-type-options")).toBe("nosniff");
    expectBytes(new Uint8Array(await media.arrayBuffer()), PNG_BYTES);
  });

  it("returns 404 for unknown files", async () => {
    await expectError(
      await fetchMedia("/media/listings/00000000-0000-4000-8000-000000000000.jpg"),
      404,
      "NOT_FOUND",
    );
  });

  it("never serves KYC documents stored under the upload root", async () => {
    const kycDir = path.join(harness.uploadDir, "kyc");
    mkdirSync(kycDir, { recursive: true });
    writeFileSync(path.join(kycDir, "secret.jpg"), JPEG_BYTES);
    writeFileSync(path.join(harness.uploadDir, "secret.jpg"), JPEG_BYTES);

    const attempts = [
      "/media/listings/../kyc/secret.jpg",
      "/media/listings/%2e%2e/kyc/secret.jpg",
      "/media/listings/%2e%2e%2fkyc%2fsecret.jpg",
      "/media/listings/..%2fkyc%2fsecret.jpg",
      "/media/listings/kyc/secret.jpg",
      "/media/listings/secret.jpg",
    ];

    for (const attempt of attempts) {
      const response = await fetchMedia(attempt);
      expect(response.status, attempt).toBe(404);
    }
  });

  it("returns 404 for traversal and absolute-path attempts", async () => {
    const attempts = [
      "/media/listings/..%252f..%252fetc%252fpasswd",
      "/media/listings//etc/passwd",
      "/media/listings/%2Fetc%2Fpasswd",
      "/media/listings/../../../../etc/passwd",
    ];

    for (const attempt of attempts) {
      const response = await fetchMedia(attempt);
      expect(response.status, attempt).toBe(404);
    }
  });
});
