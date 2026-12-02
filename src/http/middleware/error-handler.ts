import {
  ERROR_CODES,
  ERROR_HTTP_STATUS,
  ERROR_MESSAGES_FR,
  type ErrorCode,
  isAppError,
} from "../../domain/errors.js";

export type ErrorEnvelope = {
  error: {
    code: ErrorCode;
    message: string;
    details: Record<string, unknown>;
    request_id: string;
  };
};

export type MappedError = {
  status: number;
  body: ErrorEnvelope;
};

function isErrorCode(value: string): value is ErrorCode {
  return (ERROR_CODES as readonly string[]).includes(value);
}

function readCode(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || !("code" in value)) {
    return undefined;
  }
  const code = (value as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function envelope(
  code: ErrorCode,
  message: string,
  details: Record<string, unknown>,
  requestId: string,
): ErrorEnvelope {
  return { error: { code, message, details, request_id: requestId } };
}

export function toHttpError(error: unknown, requestId: string): MappedError {
  if (isAppError(error)) {
    return {
      status: ERROR_HTTP_STATUS[error.code],
      body: envelope(error.code, error.message, { ...error.details }, requestId),
    };
  }

  const code = readCode(error);
  if (code !== undefined && isErrorCode(code)) {
    return {
      status: ERROR_HTTP_STATUS[code],
      body: envelope(code, ERROR_MESSAGES_FR[code], {}, requestId),
    };
  }

  return {
    status: ERROR_HTTP_STATUS.INTERNAL_ERROR,
    body: envelope("INTERNAL_ERROR", ERROR_MESSAGES_FR.INTERNAL_ERROR, {}, requestId),
  };
}

export function errorResponse(error: unknown, requestId: string): Response {
  const mapped = toHttpError(error, requestId);
  return new Response(JSON.stringify(mapped.body), {
    status: mapped.status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}
