import type { Child } from "hono/jsx";
import { formatAm, fromMinor } from "../domain/money.js";
import type { UserKycStatus } from "../services/kyc.service.js";
import type { ListingSummary } from "../services/listing.service.js";
import { kycStatusClass, kycStatusLabel, listingConditionLabel } from "./format.js";

type AlertKind = "info" | "error" | "success";

const ALERT_SK_CLASSES: Record<AlertKind, string> = {
  info: "sk-alert--gold",
  error: "sk-alert--danger",
  success: "sk-alert--success",
};

export function Alert({ kind, children }: { kind: AlertKind; children: Child }) {
  return (
    <div
      class={`alert alert-${kind} sk-alert ${ALERT_SK_CLASSES[kind]}`}
      role={kind === "error" ? "alert" : "status"}
    >
      {children}
    </div>
  );
}

export function Toast({ children }: { children: Child }) {
  return (
    <div class="toast sk-toast" role="status">
      <span class="toast-text">{children}</span>
      <button type="button" class="toast-close" aria-label="Fermer la notification">
        <span aria-hidden="true">×</span>
      </button>
    </div>
  );
}

// Legacy badge tones mapped to the .sk-badge--* variants that exist in
// public/css/base.css. Unknown tones keep only their legacy class.
const BADGE_SK_CLASSES: Record<string, string> = {
  "badge-pending": "sk-badge--price-drop",
  "badge-approved": "sk-badge--success",
  "badge-rejected": "sk-badge--danger",
  "badge-neutral": "sk-badge--expired",
  "badge-countered": "sk-badge--primary",
  "badge-order-funded": "sk-badge--price-drop",
  "badge-order-shipped": "sk-badge--secondary",
  "badge-order-delivered": "sk-badge--success",
  "badge-order-completed": "sk-badge--success",
  "badge-order-disputed": "sk-badge--danger",
  "badge-order-refunded": "sk-badge--danger",
  "badge-order-split": "sk-badge--primary",
  "badge-order-cancelled": "sk-badge--expired",
  "badge-order-released": "sk-badge--primary",
  "badge-listing-active": "sk-badge--success",
  "badge-listing-paused": "sk-badge--price-drop",
  "badge-listing-sold": "sk-badge--sold",
  "badge-listing-expired": "sk-badge--expired",
  "badge-listing-removed": "sk-badge--danger",
};

export function Badge({ tone, children }: { tone: string; children: Child }) {
  const skVariant = BADGE_SK_CLASSES[tone] ?? (tone.startsWith("sk-badge--") ? tone : undefined);
  const className = ["badge", "sk-badge", tone, skVariant].filter((part) => part !== undefined);
  return <span class={className.join(" ")}>{children}</span>;
}

export function StatusBadge({ status }: { status: UserKycStatus }) {
  return <Badge tone={kycStatusClass(status)}>{kycStatusLabel(status)}</Badge>;
}

type ButtonVariant = "primary" | "secondary" | "danger";
type ButtonSize = "sm" | "lg";

const BUTTON_SK_CLASSES: Record<ButtonVariant, string> = {
  primary: "sk-btn sk-btn--primary",
  secondary: "sk-btn sk-btn--secondary",
  danger: "sk-btn sk-btn--danger",
};

function buttonClassName({
  variant,
  compact,
  size,
  full,
}: {
  variant: ButtonVariant;
  compact: boolean;
  size: ButtonSize | undefined;
  full: boolean;
}): string {
  const classes = [BUTTON_SK_CLASSES[variant]];
  if (compact || size === "sm") {
    classes.push("sk-btn--sm");
  }
  if (size === "lg") {
    classes.push("sk-btn--lg");
  }
  if (full) {
    classes.push("sk-btn--full");
  }
  return classes.join(" ");
}

export function Button({
  variant = "primary",
  compact = false,
  size,
  full = false,
  type = "submit",
  children,
}: {
  variant?: ButtonVariant;
  compact?: boolean;
  size?: ButtonSize;
  full?: boolean;
  type?: "submit" | "button";
  children: Child;
}) {
  return (
    <button class={buttonClassName({ variant, compact, size, full })} type={type}>
      {children}
    </button>
  );
}

export function LinkButton({
  href,
  variant = "primary",
  compact = false,
  size,
  full = false,
  children,
}: {
  href: string;
  variant?: ButtonVariant;
  compact?: boolean;
  size?: ButtonSize;
  full?: boolean;
  children: Child;
}) {
  return (
    <a class={buttonClassName({ variant, compact, size, full })} href={href}>
      {children}
    </a>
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
    <div class="field sk-field">
      <label class="sk-label" for={id}>
        {label}
      </label>
      <input
        class="sk-input"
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

export function SelectField({
  id,
  label,
  name,
  required = false,
  disabled = false,
  error,
  hint,
  children,
}: {
  id: string;
  label: string;
  name: string;
  required?: boolean;
  disabled?: boolean;
  error?: string | null | undefined;
  hint?: string | undefined;
  children: Child;
}) {
  const hasError = error !== null && error !== undefined;
  const describedBy =
    [hasError ? `${id}-error` : undefined, hint === undefined ? undefined : `${id}-hint`]
      .filter((part) => part !== undefined)
      .join(" ") || undefined;
  return (
    <div class="field sk-field">
      <label class="sk-label" for={id}>
        {label}
      </label>
      <select
        class="sk-select"
        id={id}
        name={name}
        required={required || undefined}
        disabled={disabled || undefined}
        aria-invalid={hasError ? "true" : undefined}
        aria-describedby={describedBy}
      >
        {children}
      </select>
      {hasError ? (
        <p id={`${id}-error`} class="field-error">
          {error}
        </p>
      ) : null}
      {hint === undefined ? null : (
        <p id={`${id}-hint`} class="help">
          {hint}
        </p>
      )}
    </div>
  );
}

export function TextareaField({
  id,
  label,
  name,
  required = false,
  rows,
  minLength,
  maxLength,
  error,
  hint,
  children,
}: {
  id: string;
  label: string;
  name: string;
  required?: boolean;
  rows?: number;
  minLength?: number;
  maxLength?: number;
  error?: string | null | undefined;
  hint?: string | undefined;
  children?: Child;
}) {
  const hasError = error !== null && error !== undefined;
  const describedBy =
    [hasError ? `${id}-error` : undefined, hint === undefined ? undefined : `${id}-hint`]
      .filter((part) => part !== undefined)
      .join(" ") || undefined;
  return (
    <div class="field sk-field">
      <label class="sk-label" for={id}>
        {label}
      </label>
      <textarea
        class="sk-textarea"
        id={id}
        name={name}
        rows={rows}
        minlength={minLength}
        maxlength={maxLength}
        required={required || undefined}
        aria-invalid={hasError ? "true" : undefined}
        aria-describedby={describedBy}
      >
        {children}
      </textarea>
      {hasError ? (
        <p id={`${id}-error`} class="field-error">
          {error}
        </p>
      ) : null}
      {hint === undefined ? null : (
        <p id={`${id}-hint`} class="help">
          {hint}
        </p>
      )}
    </div>
  );
}

export function StatCard({
  label,
  value,
  accent,
}: {
  label: string;
  value: Child;
  accent?: "secondary" | "gold" | "success" | "primary";
}) {
  return (
    <article class="stat-card sk-stat-card" data-accent={accent} data-sk-reveal>
      <span class="stat-label">{label}</span>
      <p class="stat-value">{value}</p>
    </article>
  );
}

export function EmptyState({ children }: { children: Child }) {
  return (
    <div class="card sk-card empty-state">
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
    <span class={`avatar sk-avatar${large ? " avatar-lg sk-avatar--lg" : ""}`} aria-hidden="true">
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
        <a class="sk-btn sk-btn--secondary" href={previousHref} rel="prev">
          {previousText}
        </a>
      )}
      {nextHref === null ? (
        <span />
      ) : (
        <a class="sk-btn sk-btn--secondary" href={nextHref} rel="next">
          {nextText}
        </a>
      )}
    </nav>
  );
}

export function Eyebrow({ children }: { children: Child }) {
  return <span class="sk-eyebrow">{children}</span>;
}

export function ArchFrame({ src, alt, caption }: { src: string; alt: string; caption?: string }) {
  const image = (
    <span class="sk-arch">
      <img src={src} alt={alt} loading="lazy" />
    </span>
  );
  if (caption === undefined) {
    return image;
  }
  return (
    <figure>
      {image}
      <figcaption>{caption}</figcaption>
    </figure>
  );
}

export type PriceBlockRow = { label: string; value: Child };

export function PriceBlock({
  rows,
  total,
}: {
  rows: PriceBlockRow[];
  total?: { label: string; value: Child } | undefined;
}) {
  return (
    <div class="sk-price-block">
      {rows.map((row) => (
        <div class="sk-price-row">
          <span>{row.label}</span>
          <span>{row.value}</span>
        </div>
      ))}
      {total === undefined ? null : (
        <div class="sk-price-row sk-price-total">
          <span>{total.label}</span>
          <span>{total.value}</span>
        </div>
      )}
    </div>
  );
}

export type OrderTimelineStep = {
  label: string;
  meta?: string | undefined;
  state: "done" | "active" | "todo";
};

export function OrderTimeline({ steps }: { steps: OrderTimelineStep[] }) {
  return (
    <ol class="sk-timeline">
      {steps.map((step) => (
        <li class={step.state === "todo" ? "sk-step" : `sk-step sk-step--${step.state}`}>
          <div>{step.label}</div>
          {step.meta === undefined ? null : <div>{step.meta}</div>}
        </li>
      ))}
    </ol>
  );
}

export function ListingCard({ listing }: { listing: ListingSummary }) {
  return (
    <article class="listing-card sk-listing-card" data-reveal data-sk-reveal>
      <span class="listing-card-media">
        {listing.image === null ? (
          <span class="listing-image-placeholder" aria-hidden="true" />
        ) : (
          <img
            class="listing-card-image"
            src={listing.image.url}
            alt={`${listing.title} — vue 1`}
            loading="lazy"
          />
        )}
        <span class="listing-card-badges">
          {listing.price_drop_enabled ? (
            <span class="badge badge-pending sk-badge sk-badge--price-drop">Baisse de prix</span>
          ) : null}
          <span class="badge sk-badge sk-badge--primary">{listing.city}</span>
        </span>
      </span>
      <div class="listing-card-body">
        <h3 class="listing-card-title">
          <a href={`/annonces/${listing.id}`}>{listing.title}</a>
        </h3>
        <p class="listing-price">{formatAm(fromMinor(listing.ask_am))}</p>
        <p class="listing-meta">
          <span>{listingConditionLabel(listing.condition)}</span>
          <span class="listing-city">{listing.city}</span>
        </p>
        <a class="sk-btn sk-btn--outline sk-btn--sm sk-btn--full" href={`/annonces/${listing.id}`}>
          Voir l'annonce
        </a>
      </div>
    </article>
  );
}
