import { randomUUID } from "node:crypto";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import { appError, ERROR_HTTP_STATUS, isAppError } from "../../domain/errors.js";
import type { Clock } from "../../lib/clock.js";
import type { Crypto } from "../../lib/crypto.js";
import type { RateLimiter } from "../../lib/rate-limit.js";
import type { AuthService } from "../../services/auth.service.js";
import { createDemoService, type DemoTimeInput } from "../../services/demo.service.js";
import type { EmailTokenService } from "../../services/email-token.service.js";
import { createNotificationService } from "../../services/notification.service.js";
import { createWalletService } from "../../services/wallet.service.js";
import { AdminDemoPage } from "../../views/demo.js";
import { ErrorPage } from "../../views/layout.js";
import { setCsrfCookie, setSessionCookie } from "../api/helpers.js";
import { currentUser } from "../middleware/authz.js";
import { idempotencyMiddleware } from "../middleware/idempotency.js";
import { rateLimitMiddleware } from "../middleware/rate-limit.js";
import { SESSION_COOKIE } from "../middleware/session.js";
import { formToken, formValue, navCountsFor, readForm, walletPillFor } from "./shared.js";

export type DemoPagesDeps = {
  config: Config;
  client: DbClient;
  clock: Clock;
  crypto: Crypto;
  auth: AuthService;
  emailTokens: EmailTokenService;
  rateLimiter: RateLimiter;
};

export function registerDemoPages(app: Hono, deps: DemoPagesDeps): void {
  const { config, client, clock, crypto, auth, emailTokens, rateLimiter } = deps;
  if (!config.demoMode) {
    return;
  }
  const demo = createDemoService({ client, config, clock, crypto, emailTokens, auth });
  const wallet = createWalletService(client, clock);
  const notifications = createNotificationService({ client, clock });

  const adminGuard: MiddlewareHandler = async (c, next) => {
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
          demoNow={clock.now()}
          csrfToken={formToken(c)}
          walletPill={walletPillFor(wallet, c.get("user")?.id)}
          navCounts={navCountsFor(notifications, c.get("user")?.id)}
          currentPath={c.req.path}
        />,
        403,
      );
    }
    await next();
  };

  function renderDemoPage(c: Context, errorMessage: string | null, status?: number) {
    const page = (
      <AdminDemoPage
        user={currentUser(c)}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        csrfToken={formToken(c)}
        advanceHourKey={randomUUID()}
        advanceDayKey={randomUUID()}
        advanceWeekKey={randomUUID()}
        clockResetKey={randomUUID()}
        demoResetKey={randomUUID()}
        errorMessage={errorMessage}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />
    );
    return status === undefined ? c.html(page) : c.html(page, status as never);
  }

  app.get("/admin/demo", adminGuard, (c) => renderDemoPage(c, null));

  app.post(
    "/admin/demo/avancer",
    adminGuard,
    idempotencyMiddleware({
      client,
      clock,
      endpoint: "page.demo.time",
      ttlNow: () => clock.realNow(),
    }),
    async (c) => {
      try {
        const body = await readForm(c);
        const unit = formValue(body, "unit").trim();
        const amountRaw = formValue(body, "amount").trim();
        if (!/^\d+$/.test(amountRaw)) {
          throw appError("VALIDATION_ERROR", undefined, "La durée à avancer est invalide.");
        }
        const amount = Number.parseInt(amountRaw, 10);
        let input: DemoTimeInput;
        if (unit === "hours" && amount >= 1 && amount <= 720) {
          input = { action: "advance", hours: amount };
        } else if (unit === "days" && amount >= 1 && amount <= 30) {
          input = { action: "advance", days: amount };
        } else {
          throw appError("VALIDATION_ERROR", undefined, "La durée à avancer est invalide.");
        }
        demo.timeTravel(currentUser(c).id, input);
        return c.redirect("/admin/demo", 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return renderDemoPage(c, error.message, ERROR_HTTP_STATUS[error.code]);
      }
    },
  );

  app.post(
    "/admin/demo/horloge/reinitialiser",
    adminGuard,
    idempotencyMiddleware({
      client,
      clock,
      endpoint: "page.demo.clockReset",
      ttlNow: () => clock.realNow(),
    }),
    (c) => {
      try {
        demo.timeTravel(currentUser(c).id, { action: "reset" });
        return c.redirect("/admin/demo", 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return renderDemoPage(c, error.message, ERROR_HTTP_STATUS[error.code]);
      }
    },
  );

  app.post(
    "/admin/demo/reinitialiser",
    adminGuard,
    idempotencyMiddleware({
      client,
      clock,
      endpoint: "page.demo.reset",
      ttlNow: () => clock.realNow(),
    }),
    (c) => {
      demo.resetDemo();
      return c.redirect("/connexion", 303);
    },
  );

  app.post(
    "/demo/login/:accountKey",
    rateLimitMiddleware({ action: "LOGIN", limiter: rateLimiter, config }),
    (c) => {
      try {
        const session = demo.loginDemoAccount(c.req.param("accountKey"), {
          previousSessionToken: getCookie(c, SESSION_COOKIE) ?? null,
          userAgent: c.req.header("user-agent") ?? null,
        });
        setSessionCookie(c, config, session.token);
        setCsrfCookie(c, config, session.csrfToken);
        return c.redirect("/", 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        if (error.code === "ACCOUNT_SUSPENDED") {
          return c.redirect("/connexion?statut=compte-suspendu", 303);
        }
        if (error.code === "NOT_FOUND") {
          return c.html(
            <ErrorPage
              title="Compte introuvable"
              message="Ce compte de démonstration n'existe pas ou n'est pas disponible."
              user={c.get("user")}
              demoMode={config.demoMode}
              demoNow={clock.now()}
              csrfToken={formToken(c)}
              walletPill={walletPillFor(wallet, c.get("user")?.id)}
              navCounts={navCountsFor(notifications, c.get("user")?.id)}
              currentPath={c.req.path}
            />,
            404,
          );
        }
        return c.html(
          <ErrorPage
            title="Connexion impossible"
            message={error.message}
            user={c.get("user")}
            demoMode={config.demoMode}
            demoNow={clock.now()}
            csrfToken={formToken(c)}
            walletPill={walletPillFor(wallet, c.get("user")?.id)}
            navCounts={navCountsFor(notifications, c.get("user")?.id)}
            currentPath={c.req.path}
          />,
          ERROR_HTTP_STATUS[error.code],
        );
      }
    },
  );
}
