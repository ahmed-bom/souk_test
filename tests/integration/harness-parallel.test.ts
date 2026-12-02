import path from "node:path";
import { describe, expect, it } from "vitest";
import { am } from "../../src/domain/money.js";
import { createLedgerService } from "../../src/services/ledger.service.js";
import {
  countRows,
  createKycUser,
  createListing,
  getBalances,
  REPOSITORY_DATA_DIR,
  withTestDb,
} from "../helpers/index.js";

// This file intentionally uses the same logical identity as harness.test.ts.
// Vitest runs test files in parallel workers; if the two files shared a database,
// the unique users.email index would reject the second insert. Passing proves the
// per-file temporary database isolation, not just per-test cleanup.

const FIXED_USER_ID = "parallel-file-user";
const FIXED_EMAIL = "parallel-file@example.com";

describe("parallel test file isolation", () => {
  it("runs on its own migrated database with a fixed identity", async () => {
    await withTestDb(async ({ client, dbPath }) => {
      const resolved = path.resolve(dbPath);
      const relative = path.relative(REPOSITORY_DATA_DIR, resolved);
      expect(relative === "" || relative.startsWith("..") || path.isAbsolute(relative)).toBe(true);

      const user = createKycUser(client, { id: FIXED_USER_ID, email: FIXED_EMAIL });
      const listing = createListing(client, { seller: user });

      expect(listing.sellerId).toBe(user.id);
      expect(countRows(client, "users")).toBe(1);
      expect(countRows(client, "listings")).toBe(1);
      expect(countRows(client, "kyc_submissions")).toBe(1);
      expect(countRows(client, "categories")).toBe(1);

      const ledger = createLedgerService(client);
      ledger.post({
        type: "DEMO_TOPUP_MAD",
        referenceType: "harness",
        referenceId: "parallel-file-topup-1",
        lines: [
          {
            account: {
              ownerType: "USER",
              ownerId: user.id,
              kind: "USER_MAD",
              currency: "MAD",
            },
            amount: am(750),
          },
          {
            account: {
              ownerType: "SYSTEM",
              ownerId: "SYSTEM",
              kind: "SYSTEM_MAD",
              currency: "MAD",
            },
            amount: -am(750),
          },
        ],
      });

      expect(getBalances(client, user.id)).toEqual({ mad: am(750), amAvailable: 0, amHeld: 0 });
    });
  });
});
