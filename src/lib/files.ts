import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export type Files = {
  save(relativePath: string, bytes: Uint8Array): string;
  read(relativePath: string): Uint8Array;
  remove(relativePath: string): void;
  absolutePath(relativePath: string): string;
};

export function createFiles(root: string): Files {
  const rootDir = path.resolve(root);

  function resolveInside(relativePath: string): string {
    if (path.isAbsolute(relativePath)) {
      throw new Error("Absolute paths are not allowed");
    }

    const resolved = path.resolve(rootDir, relativePath);
    const relative = path.relative(rootDir, resolved);
    const escapes =
      relative === "" ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative);

    if (escapes) {
      throw new Error("Path resolves outside the upload directory");
    }

    return resolved;
  }

  return {
    save(relativePath, bytes) {
      const absolute = resolveInside(relativePath);
      mkdirSync(path.dirname(absolute), { recursive: true });
      writeFileSync(absolute, bytes);
      return relativePath;
    },

    read(relativePath) {
      return new Uint8Array(readFileSync(resolveInside(relativePath)));
    },

    remove(relativePath) {
      rmSync(resolveInside(relativePath), { force: true });
    },

    absolutePath(relativePath) {
      return resolveInside(relativePath);
    },
  };
}
