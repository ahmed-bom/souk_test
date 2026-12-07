import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import {
  expectNoPageProblems,
  registerAndVerify,
  submitKyc,
  uniqueEmail,
  watchPage,
} from "./support.js";

test("register → verify → KYC submission shows pending", async ({ page }) => {
  const problems = watchPage(page);
  const registration = { name: "Amina Parcours", email: uniqueEmail("parcours") };
  const idNumber = `CIN-${randomUUID().slice(0, 8)}`;

  await registerAndVerify(page, registration);
  await submitKyc(page, { fullName: registration.name, idNumber });

  await expect(page.getByText(/en attente/i).first()).toBeVisible();
  expectNoPageProblems(problems);
});
