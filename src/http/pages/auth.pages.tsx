import type { Hono } from "hono";
import { getCookie } from "hono/cookie";
import type { Config } from "../../config.js";
import { ERROR_HTTP_STATUS, isAppError } from "../../domain/errors.js";
import type { Clock } from "../../lib/clock.js";
import type { RateLimiter } from "../../lib/rate-limit.js";
import { type AuthService, validatePassword } from "../../services/auth.service.js";
import type { EmailTokenService } from "../../services/email-token.service.js";
import {
  ForgotPasswordPage,
  ForgotPasswordSentPage,
  LoginPage,
  RegisterPage,
  RegisterSuccessPage,
  ResetPasswordPage,
  ResetPasswordSuccessPage,
  VerificationPage,
  VerificationResultPage,
} from "../../views/auth.js";
import { ErrorPage } from "../../views/layout.js";
import { clearSessionCookie, setCsrfCookie, setSessionCookie } from "../api/helpers.js";
import { rateLimitMiddleware } from "../middleware/rate-limit.js";
import { SESSION_COOKIE } from "../middleware/session.js";
import { formToken, formValue, readForm } from "./shared.js";

export type AuthPagesDeps = {
  config: Config;
  auth: AuthService;
  emailTokens: EmailTokenService;
  rateLimiter: RateLimiter;
  clock: Clock;
};

export function registerAuthPages(app: Hono, deps: AuthPagesDeps): void {
  const { config, auth, emailTokens, rateLimiter, clock } = deps;

  app.get("/connexion", (c) => {
    const suspended = c.req.query("statut") === "compte-suspendu";
    return c.html(
      <LoginPage
        user={c.get("user")}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        csrfToken={formToken(c)}
        email=""
        error={suspended ? "Compte suspendu. Veuillez contacter un administrateur." : null}
      />,
    );
  });

  app.post(
    "/connexion",
    rateLimitMiddleware({ action: "LOGIN", limiter: rateLimiter, config }),
    async (c) => {
      const body = await readForm(c);
      const email = formValue(body, "email");
      const password = formValue(body, "password");

      try {
        const session = auth.login({
          email,
          password,
          previousSessionToken: getCookie(c, SESSION_COOKIE) ?? null,
          userAgent: c.req.header("user-agent") ?? null,
        });
        setSessionCookie(c, config, session.token);
        setCsrfCookie(c, config, session.csrfToken);
        return c.redirect(session.user.role === "ADMIN" ? "/admin/kyc" : "/kyc", 303);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return c.html(
          <LoginPage
            user={c.get("user")}
            demoMode={config.demoMode}
            demoNow={clock.now()}
            csrfToken={formToken(c)}
            email={email}
            error={error.message}
          />,
          ERROR_HTTP_STATUS[error.code],
        );
      }
    },
  );

  app.post("/deconnexion", (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    if (token !== undefined) {
      auth.logout(token);
    }
    clearSessionCookie(c, config);
    return c.redirect("/connexion", 303);
  });

  app.get("/inscription", (c) => {
    return c.html(
      <RegisterPage
        user={c.get("user")}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        csrfToken={formToken(c)}
        values={{ name: "", email: "" }}
        passwordError={null}
        formError={null}
      />,
    );
  });

  app.post(
    "/inscription",
    rateLimitMiddleware({ action: "REGISTER", limiter: rateLimiter, config }),
    async (c) => {
      const body = await readForm(c);
      const values = {
        name: formValue(body, "name"),
        email: formValue(body, "email"),
      };
      const password = formValue(body, "password");

      try {
        validatePassword(password);
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return c.html(
          <RegisterPage
            user={c.get("user")}
            demoMode={config.demoMode}
            demoNow={clock.now()}
            csrfToken={formToken(c)}
            values={values}
            passwordError={error.message}
            formError={null}
          />,
          ERROR_HTTP_STATUS[error.code],
        );
      }

      try {
        const session = auth.register({
          name: values.name,
          email: values.email,
          password,
          userAgent: c.req.header("user-agent") ?? null,
        });
        const verification = emailTokens.issueVerification(session.user.id);
        setSessionCookie(c, config, session.token);
        setCsrfCookie(c, config, session.csrfToken);
        return c.html(
          <RegisterSuccessPage
            user={session.user}
            demoMode={config.demoMode}
            demoNow={clock.now()}
            email={session.user.email}
            tokenLink={config.demoMode ? (verification?.tokenLink ?? null) : null}
            csrfToken={formToken(c)}
          />,
        );
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return c.html(
          <RegisterPage
            user={c.get("user")}
            demoMode={config.demoMode}
            demoNow={clock.now()}
            csrfToken={formToken(c)}
            values={values}
            passwordError={null}
            formError={error.message}
          />,
          ERROR_HTTP_STATUS[error.code],
        );
      }
    },
  );

  app.get("/verifier", (c) => {
    return c.html(
      <VerificationPage
        user={c.get("user")}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        csrfToken={formToken(c)}
        token={c.req.query("token") ?? ""}
      />,
    );
  });

  app.post(
    "/verifier",
    rateLimitMiddleware({ action: "VERIFY_RESET_TOKEN", limiter: rateLimiter, config }),
    async (c) => {
      const body = await readForm(c);
      const token = formValue(body, "token");

      try {
        emailTokens.verifyEmail(token);
        return c.html(
          <VerificationResultPage
            user={c.get("user")}
            demoMode={config.demoMode}
            demoNow={clock.now()}
            success
            message=""
            csrfToken={formToken(c)}
          />,
        );
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return c.html(
          <VerificationResultPage
            user={c.get("user")}
            demoMode={config.demoMode}
            demoNow={clock.now()}
            success={false}
            message={error.message}
            csrfToken={formToken(c)}
          />,
          ERROR_HTTP_STATUS[error.code],
        );
      }
    },
  );

  app.get("/mot-de-passe-oublie", (c) => {
    return c.html(
      <ForgotPasswordPage
        user={c.get("user")}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        csrfToken={formToken(c)}
      />,
    );
  });

  app.post(
    "/mot-de-passe-oublie",
    rateLimitMiddleware({ action: "FORGOT_PASSWORD", limiter: rateLimiter, config }),
    async (c) => {
      const body = await readForm(c);
      emailTokens.requestPasswordReset(formValue(body, "email"));
      return c.html(
        <ForgotPasswordSentPage
          user={c.get("user")}
          demoMode={config.demoMode}
          demoNow={clock.now()}
          csrfToken={formToken(c)}
        />,
      );
    },
  );

  app.get("/reinitialiser", (c) => {
    return c.html(
      <ResetPasswordPage
        user={c.get("user")}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        csrfToken={formToken(c)}
        token={c.req.query("token") ?? ""}
      />,
    );
  });

  app.post(
    "/reinitialiser",
    rateLimitMiddleware({ action: "VERIFY_RESET_TOKEN", limiter: rateLimiter, config }),
    async (c) => {
      const body = await readForm(c);
      const token = formValue(body, "token");
      const password = formValue(body, "password");

      try {
        emailTokens.resetPassword(token, password);
        return c.html(
          <ResetPasswordSuccessPage
            user={c.get("user")}
            demoMode={config.demoMode}
            demoNow={clock.now()}
            csrfToken={formToken(c)}
          />,
        );
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return c.html(
          <ErrorPage
            title="Réinitialisation impossible"
            message={error.message}
            user={c.get("user")}
            demoMode={config.demoMode}
            demoNow={clock.now()}
            csrfToken={formToken(c)}
          />,
          ERROR_HTTP_STATUS[error.code],
        );
      }
    },
  );
}
