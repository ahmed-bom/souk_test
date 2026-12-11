import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// M7-00 contract: the demo seed uses local, credited, free-license product photos.
// The test reads the filesystem only; it does not depend on production modules.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const productsDir = path.join(repoRoot, "public", "img", "products");
const creditsPath = path.join(repoRoot, "CREDITS.md");

const WEBP_EXTENSION = ".webp";
const FORBIDDEN_EXTENSIONS = new Set([".svg", ".jpg", ".jpeg", ".png", ".gif", ".avif"]);
const MIN_WEBP_BYTES = 10_000;
const MAX_WEBP_BYTES = 512_000;
const MIN_WEBP_FILES = 20;

const HOTLINK_HOSTS = [
  "images.unsplash.com",
  "images.pexels.com",
  "live.staticflickr.com",
  "upload.wikimedia.org",
  "cdn.stocksnap.io",
  "source.unsplash.com",
].map((host) => host.toLowerCase());

const CREATOR_HEADER = /creator|photographer|author|artist|credit|attribution/i;
const ACCEPTED_LICENSE = /CC0|CC[\s-]*BY|public[\s-]+domain|creative\s+commons/i;
const HTTPS_URL = /https:\/\/\S+/i;

type CreditTable = {
  headers: string[];
  rows: string[][];
};

function relative(file: string): string {
  return path.relative(repoRoot, file);
}

function walkFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }

  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkFiles(fullPath));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files;
}

function requireProductsDir(): void {
  expect(fs.existsSync(productsDir), `${relative(productsDir)} must exist`).toBe(true);
  expect(
    fs.statSync(productsDir).isDirectory(),
    `${relative(productsDir)} must be a directory`,
  ).toBe(true);
}

function listProductFiles(): string[] {
  requireProductsDir();
  return walkFiles(productsDir);
}

function listProductWebps(): string[] {
  const webps = listProductFiles().filter(
    (file) => path.extname(file).toLowerCase() === WEBP_EXTENSION,
  );
  expect(
    webps.length,
    `Expected at least ${MIN_WEBP_FILES} ${WEBP_EXTENSION} files in ${relative(productsDir)}`,
  ).toBeGreaterThanOrEqual(MIN_WEBP_FILES);
  return webps;
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function isTableRow(line: string): boolean {
  return /^\s*\|.*\|\s*$/.test(line);
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?[\s:|-]*-{3,}[\s:|-]*\|?\s*$/.test(line) && line.includes("|");
}

function parseCreditTables(markdown: string): CreditTable[] {
  const lines = markdown.split(/\r?\n/);
  const tables: CreditTable[] = [];

  for (let index = 0; index < lines.length - 1; index += 1) {
    const header = lines[index];
    const separator = lines[index + 1];
    if (header === undefined || separator === undefined) {
      continue;
    }
    if (!isTableRow(header) || !isTableSeparator(separator)) {
      continue;
    }

    const headers = splitTableRow(header);
    const rows: string[][] = [];
    let cursor = index + 2;
    while (cursor < lines.length) {
      const row = lines[cursor];
      if (row === undefined || !isTableRow(row)) {
        break;
      }
      rows.push(splitTableRow(row));
      cursor += 1;
    }

    tables.push({ headers, rows });
    index = cursor - 1;
  }

  return tables;
}

function cleanCell(cell: string): string {
  return cell.replace(/^`+/, "").replace(/`+$/, "").trim();
}

function hasValidCreditRow(basename: string, tables: CreditTable[]): boolean {
  return tables.some(({ headers, rows }) => {
    const creatorColumn = headers.findIndex((header) => CREATOR_HEADER.test(header));

    return rows.some((row) => {
      if (!row.some((cell) => cell.includes(basename))) {
        return false;
      }

      const rowText = row.join(" ");
      const creator = cleanCell(creatorColumn >= 0 ? (row[creatorColumn] ?? "") : "");

      return (
        creatorColumn >= 0 &&
        creator.length > 0 &&
        !/tbd/i.test(creator) &&
        !/tbd/i.test(rowText) &&
        ACCEPTED_LICENSE.test(rowText) &&
        HTTPS_URL.test(rowText)
      );
    });
  });
}

function listSourceFiles(dir: string, extension: string): string[] {
  return walkFiles(dir).filter((file) => path.extname(file).toLowerCase() === extension);
}

describe("product photo assets", () => {
  it("stores at least 20 local WebP product photos", () => {
    const webps = listProductWebps();

    expect(webps.length).toBeGreaterThanOrEqual(MIN_WEBP_FILES);
  });

  it("contains no forbidden image formats", () => {
    const files = listProductFiles();
    const forbidden = files.filter((file) =>
      FORBIDDEN_EXTENSIONS.has(path.extname(file).toLowerCase()),
    );

    expect(
      forbidden.map(relative),
      "Product photos must be WebP files; remove every SVG, JPEG, PNG, GIF, and AVIF file",
    ).toEqual([]);
  });

  it("stores every product photo as a valid, reasonably sized WebP", () => {
    const webps = listProductWebps();
    const problems: string[] = [];

    for (const file of webps) {
      const bytes = fs.readFileSync(file);
      const riff = bytes.subarray(0, 4).toString("ascii");
      const webp = bytes.subarray(8, 12).toString("ascii");

      if (riff !== "RIFF" || webp !== "WEBP") {
        problems.push(`${relative(file)}: missing RIFF/WEBP header`);
      }
      if (bytes.length < MIN_WEBP_BYTES || bytes.length > MAX_WEBP_BYTES) {
        problems.push(
          `${relative(file)}: ${bytes.length} bytes is outside ${MIN_WEBP_BYTES}-${MAX_WEBP_BYTES}`,
        );
      }
    }

    expect(problems, "Every product photo must be a valid WebP within the size bounds").toEqual([]);
  });

  it("credits every product photo with a creator, license, and https source URL", () => {
    const webps = listProductWebps();
    const credits = fs.readFileSync(creditsPath, "utf8");
    const tables = parseCreditTables(credits);
    const missingCredits = webps
      .map((file) => path.basename(file))
      .filter((basename) => !hasValidCreditRow(basename, tables));

    expect(
      missingCredits,
      "Every WebP must appear in a CREDITS.md row with a named creator, an accepted license, and an https:// source URL",
    ).toEqual([]);
  });

  it("has no TBD placeholders left in CREDITS.md", () => {
    const credits = fs.readFileSync(creditsPath, "utf8");

    expect(credits, "CREDITS.md still contains a TBD placeholder").not.toMatch(/tbd/i);
  });

  it("does not hotlink external product images from views, pages, or CSS", () => {
    const scanTargets = [
      { files: listSourceFiles(path.join(repoRoot, "src", "views"), ".tsx") },
      { files: listSourceFiles(path.join(repoRoot, "src", "http", "pages"), ".tsx") },
      { files: listSourceFiles(path.join(repoRoot, "public", "css"), ".css") },
    ];
    const hotlinks: string[] = [];

    for (const target of scanTargets) {
      for (const file of target.files) {
        const content = fs.readFileSync(file, "utf8").toLowerCase();
        for (const host of HOTLINK_HOSTS) {
          if (content.includes(host)) {
            hotlinks.push(`${relative(file)}: ${host}`);
          }
        }
      }
    }

    expect(
      hotlinks,
      "The app must serve product photos locally, never from an external host",
    ).toEqual([]);
  });
});
