import { Data } from "effect";

export const ERROR_CODES = [
  "VALIDATION_ERROR",
  "MALFORMED_REQUEST",
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "CSRF_INVALID",
  "EMAIL_NOT_VERIFIED",
  "KYC_REQUIRED",
  "ACCOUNT_SUSPENDED",
  "NOT_FOUND",
  "DEMO_DISABLED",
  "CONFLICT",
  "EMAIL_TAKEN",
  "INSUFFICIENT_FUNDS",
  "OFFER_EXPIRED",
  "COUNTER_EXPIRED",
  "DUPLICATE_OFFER",
  "IDEMPOTENCY_CONFLICT",
  "RATE_LIMITED",
  "INTERNAL_ERROR",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const ERROR_HTTP_STATUS = {
  VALIDATION_ERROR: 422,
  MALFORMED_REQUEST: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  CSRF_INVALID: 403,
  EMAIL_NOT_VERIFIED: 403,
  KYC_REQUIRED: 403,
  ACCOUNT_SUSPENDED: 403,
  NOT_FOUND: 404,
  DEMO_DISABLED: 404,
  CONFLICT: 409,
  EMAIL_TAKEN: 409,
  INSUFFICIENT_FUNDS: 409,
  OFFER_EXPIRED: 409,
  COUNTER_EXPIRED: 409,
  DUPLICATE_OFFER: 409,
  IDEMPOTENCY_CONFLICT: 409,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
} as const satisfies Record<ErrorCode, number>;

export const ERROR_MESSAGES_FR = {
  VALIDATION_ERROR: "Données invalides.",
  MALFORMED_REQUEST: "Requête illisible.",
  UNAUTHENTICATED: "Authentification requise.",
  FORBIDDEN: "Accès refusé.",
  CSRF_INVALID: "Jeton CSRF invalide.",
  EMAIL_NOT_VERIFIED: "Veuillez vérifier votre adresse e-mail.",
  KYC_REQUIRED: "Vérification d'identité requise.",
  ACCOUNT_SUSPENDED: "Compte suspendu.",
  NOT_FOUND: "Ressource introuvable.",
  DEMO_DISABLED: "Fonction de démonstration désactivée.",
  CONFLICT: "Conflit d'état.",
  EMAIL_TAKEN: "Cette adresse e-mail est déjà utilisée.",
  INSUFFICIENT_FUNDS: "Solde insuffisant.",
  OFFER_EXPIRED: "Cette offre a expiré.",
  COUNTER_EXPIRED: "Cette contre-offre a expiré.",
  DUPLICATE_OFFER: "Vous avez déjà une offre en attente sur cette annonce.",
  IDEMPOTENCY_CONFLICT: "Clé d'idempotence réutilisée avec une requête différente.",
  RATE_LIMITED: "Trop de requêtes. Veuillez réessayer plus tard.",
  INTERNAL_ERROR: "Une erreur interne est survenue.",
} as const satisfies Record<ErrorCode, string>;

export type AppErrorDetails = Readonly<Record<string, unknown>>;

export class AppError extends Data.TaggedError("AppError")<{
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: AppErrorDetails;
}> {}

export function appError(code: ErrorCode, details?: AppErrorDetails, message?: string): AppError {
  const resolvedMessage = message ?? ERROR_MESSAGES_FR[code];
  return details === undefined
    ? new AppError({ code, message: resolvedMessage })
    : new AppError({ code, message: resolvedMessage, details });
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}
