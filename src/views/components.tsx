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

export function Toast({ children }: { children: Child }) {
  return (
    <div class="toast" role="status">
      <span class="toast-text">{children}</span>
      <button type="button" class="toast-close" aria-label="Fermer la notification">
        <span aria-hidden="true">×</span>
      </button>
    </div>
  );
}

export function Badge({ tone, children }: { tone: string; children: Child }) {
  return <span class={`badge ${tone}`}>{children}</span>;
}

export function StatusBadge({ status }: { status: UserKycStatus }) {
  return <Badge tone={kycStatusClass(status)}>{kycStatusLabel(status)}</Badge>;
}

type ButtonVariant = "primary" | "secondary" | "danger";

const BUTTON_CLASSES: Record<ButtonVariant, string> = {
  primary: "button",
  secondary: "button button-secondary",
  danger: "button button-danger",
};

export function Button({
  variant = "primary",
  compact = false,
  type = "submit",
  children,
}: {
  variant?: ButtonVariant;
  compact?: boolean;
  type?: "submit" | "button";
  children: Child;
}) {
  const className = compact ? `${BUTTON_CLASSES[variant]} button-compact` : BUTTON_CLASSES[variant];
  return (
    <button class={className} type={type}>
      {children}
    </button>
  );
}

export function TextField({
  id,
  label,
  name,
  type = "text",
  value,
  required = false,
  autocomplete,
  inputMode,
  error,
}: {
  id: string;
  label: string;
  name: string;
  type?: string;
  value?: string;
  required?: boolean;
  autocomplete?: string;
  inputMode?: "decimal" | "numeric" | "text" | "none" | "tel" | "url" | "email" | "search";
  error?: string | null;
}) {
  const hasError = error !== null && error !== undefined;
  return (
    <div class="field">
      <label for={id}>{label}</label>
      <input
        id={id}
        name={name}
        type={type}
        value={value}
        required={required || undefined}
        autocomplete={autocomplete}
        inputmode={inputMode}
        aria-invalid={hasError ? "true" : undefined}
        aria-describedby={hasError ? `${id}-error` : undefined}
      />
      {hasError ? (
        <p id={`${id}-error`} class="field-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function StatCard({ label, value }: { label: string; value: Child }) {
  return (
    <article class="stat-card">
      <span class="stat-label">{label}</span>
      <p class="stat-value">{value}</p>
    </article>
  );
}

export function EmptyState({ children }: { children: Child }) {
  return (
    <div class="card empty-state">
      <p>{children}</p>
    </div>
  );
}

export function Avatar({ name, large = false }: { name: string; large?: boolean }) {
  const initials = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => word.charAt(0).toUpperCase())
    .join("");
  return (
    <span class={`avatar${large ? " avatar-lg" : ""}`} aria-hidden="true">
      {initials.length > 0 ? initials : "?"}
    </span>
  );
}

export function PaginationLinks({
  label,
  previousHref,
  nextHref,
  previousText,
  nextText,
}: {
  label: string;
  previousHref: string | null;
  nextHref: string | null;
  previousText: string;
  nextText: string;
}) {
  return (
    <nav class="pagination" aria-label={label}>
      {previousHref === null ? (
        <span />
      ) : (
        <a class="button button-secondary" href={previousHref} rel="prev">
          {previousText}
        </a>
      )}
      {nextHref === null ? (
        <span />
      ) : (
        <a class="button button-secondary" href={nextHref} rel="next">
          {nextText}
        </a>
      )}
    </nav>
  );
}
