import type { Context, Hono } from "hono";
import type { Config } from "../../config.js";
import { ERROR_HTTP_STATUS, isAppError } from "../../domain/errors.js";
import type { AuthUser } from "../../services/auth.service.js";
import type { KycService, KycSubmissionStatus } from "../../services/kyc.service.js";
import { AdminKycDetailPage, AdminKycQueuePage } from "../../views/admin.js";
import { ErrorPage } from "../../views/layout.js";
import { formToken, formValue, readForm } from "./shared.js";

export type AdminPagesDeps = {
  config: Config;
  kyc: KycService;
};

type AdminHandler = (c: Context, user: AuthUser) => Response | Promise<Response>;

function parseFilter(raw: string | undefined): KycSubmissionStatus | null {
  switch (raw) {
    case "pending":
      return "PENDING";
    case "approved":
      return "APPROVED";
    case "rejected":
      return "REJECTED";
    default:
      return null;
  }
}

export function registerAdminPages(app: Hono, deps: AdminPagesDeps): void {
  const { config, kyc } = deps;

  const adminOnly = (handler: AdminHandler) => {
    return (c: Context) => {
      const user = c.get("user");
      if (user === null) {
        return c.redirect("/connexion", 303);
      }
      if (user.role !== "ADMIN") {
        return c.html(
          <ErrorPage
            title="Accès refusé"
            message="Erreur 403 — Vous n'avez pas les droits nécessaires pour accéder à cette page."
            user={user}
            demoMode={config.demoMode}
          />,
          403,
        );
      }
      return handler(c, user);
    };
  };

  app.get(
    "/admin/kyc",
    adminOnly((c, user) => {
      const filter = parseFilter(c.req.query("statut"));
      return c.html(
        <AdminKycQueuePage
          user={user}
          demoMode={config.demoMode}
          rows={kyc.list(user.id, filter ?? undefined)}
          filter={filter}
        />,
      );
    }),
  );

  app.get(
    "/admin/kyc/:id",
    adminOnly((c, user) => {
      try {
        return c.html(
          <AdminKycDetailPage
            user={user}
            demoMode={config.demoMode}
            csrfToken={formToken(c)}
            detail={kyc.getDetail(user.id, c.req.param("id") ?? "")}
          />,
        );
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return c.html(
          <ErrorPage
            title="Dossier introuvable"
            message={error.message}
            user={user}
            demoMode={config.demoMode}
          />,
          ERROR_HTTP_STATUS[error.code],
        );
      }
    }),
  );

  app.post(
    "/admin/kyc/:id/approuver",
    adminOnly((c, user) => {
      try {
        kyc.approve(user.id, c.req.param("id") ?? "");
        return c.redirect("/admin/kyc", 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return c.html(
          <ErrorPage
            title="Approbation impossible"
            message={error.message}
            user={user}
            demoMode={config.demoMode}
          />,
          ERROR_HTTP_STATUS[error.code],
        );
      }
    }),
  );

  app.post(
    "/admin/kyc/:id/rejeter",
    adminOnly(async (c, user) => {
      const body = await readForm(c);
      const reason = formValue(body, "reason");
      try {
        kyc.reject(user.id, c.req.param("id") ?? "", reason);
        return c.redirect("/admin/kyc", 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return c.html(
          <ErrorPage
            title="Refus impossible"
            message={error.message}
            user={user}
            demoMode={config.demoMode}
          />,
          ERROR_HTTP_STATUS[error.code],
        );
      }
    }),
  );
}
