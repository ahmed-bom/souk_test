import type { Hono } from "hono";
import type { Config } from "../../config.js";
import { appError, ERROR_HTTP_STATUS, isAppError } from "../../domain/errors.js";
import type { Clock } from "../../lib/clock.js";
import type { RateLimiter } from "../../lib/rate-limit.js";
import type { KycIdType, KycService } from "../../services/kyc.service.js";
import { type KycFormValues, KycStatusPage } from "../../views/kyc.js";
import { rateLimitMiddleware } from "../middleware/rate-limit.js";
import { formToken, formValue, readForm } from "./shared.js";

export type KycPagesDeps = {
  config: Config;
  kyc: KycService;
  rateLimiter: RateLimiter;
  clock: Clock;
};

const EMPTY_FORM: KycFormValues = {
  fullName: "",
  idType: "CIN",
  idNumber: "",
};

function parseIdType(value: string): KycIdType | null {
  if (value === "CIN" || value === "PASSPORT") {
    return value;
  }
  return null;
}

export function registerKycPages(app: Hono, deps: KycPagesDeps): void {
  const { config, kyc, rateLimiter, clock } = deps;

  app.get("/kyc", (c) => {
    const user = c.get("user");
    if (user === null) {
      return c.redirect("/connexion", 303);
    }

    return c.html(
      <KycStatusPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        csrfToken={formToken(c)}
        ownerStatus={kyc.getOwnerStatus(user.id)}
        error={null}
        formValues={EMPTY_FORM}
      />,
    );
  });

  app.post(
    "/kyc",
    rateLimitMiddleware({ action: "UPLOAD", limiter: rateLimiter, config }),
    async (c) => {
      const user = c.get("user");
      if (user === null) {
        return c.redirect("/connexion", 303);
      }

      if (!user.emailVerified) {
        return c.html(
          <KycStatusPage
            user={user}
            demoMode={config.demoMode}
            demoNow={clock.now()}
            csrfToken={formToken(c)}
            ownerStatus={kyc.getOwnerStatus(user.id)}
            error="Veuillez vérifier votre adresse e-mail avant d'envoyer votre vérification d'identité."
            formValues={EMPTY_FORM}
          />,
          ERROR_HTTP_STATUS.EMAIL_NOT_VERIFIED,
        );
      }

      const body = await readForm(c);
      const fullName = formValue(body, "full_name");
      const idNumber = formValue(body, "id_number");
      const idType = parseIdType(formValue(body, "id_type"));
      const document = body.document;
      const formValues: KycFormValues = {
        fullName,
        idType: idType ?? "CIN",
        idNumber,
      };

      try {
        if (idType === null) {
          throw appError(
            "VALIDATION_ERROR",
            undefined,
            "Le type de pièce d'identité doit être CIN ou PASSPORT.",
          );
        }
        if (document === undefined || typeof document === "string") {
          throw appError("VALIDATION_ERROR", undefined, "Le document est obligatoire.");
        }

        const bytes = new Uint8Array(await document.arrayBuffer());
        const submission = kyc.submit(user.id, {
          fullName,
          idType,
          idNumber,
          document: { data: bytes, filename: document.name, mimeType: document.type },
        });

        return c.html(
          <KycStatusPage
            user={user}
            demoMode={config.demoMode}
            demoNow={clock.now()}
            csrfToken={formToken(c)}
            ownerStatus={{ status: submission.status, latestSubmission: submission }}
            error={null}
            formValues={EMPTY_FORM}
          />,
        );
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return c.html(
          <KycStatusPage
            user={user}
            demoMode={config.demoMode}
            demoNow={clock.now()}
            csrfToken={formToken(c)}
            ownerStatus={kyc.getOwnerStatus(user.id)}
            error={error.message}
            formValues={formValues}
          />,
          ERROR_HTTP_STATUS[error.code],
        );
      }
    },
  );
}
