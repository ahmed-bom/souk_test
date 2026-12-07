import { rmSync } from "node:fs";
import { assertOutsideRepositoryData } from "../helpers/db.js";
import { E2E_DIR } from "./env.js";

/**
 * Remove the temporary database, uploads, and SQLite side files after the run.
 */
export default function teardown(): void {
  assertOutsideRepositoryData(E2E_DIR);
  rmSync(E2E_DIR, { recursive: true, force: true });
}
