import type { Child } from "hono/jsx";
import type { UserKycStatus } from "../services/kyc.service.js";
import { kycStatusClass, kycStatusLabel } from "./format.js";

type AlertKind = "info" | "error" | "success";

export function Alert({ kind, children }: { kind: AlertKind; children: Child }) {
  return (
    <div class={`alert alert-${kind}`} role={kind === "error" ? "alert" : "status"}>
      {children}
    </div>
  );
}

export function StatusBadge({ status }: { status: UserKycStatus }) {
  return <span class={`badge ${kycStatusClass(status)}`}>{kycStatusLabel(status)}</span>;
}
