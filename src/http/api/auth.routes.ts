import type { Hono } from "hono";
import { getCookie } from "hono/cookie";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import { appError } from "../../domain/errors.js";
import type { RateLimiter } from "../../lib/rate-limit.js";
import type { AuthService, UpdateProfileInput } from "../../services/auth.service.js";
import type { EmailTokenService } from "../../services/email-token.service.js";
import { createLedgerService } from "../../services/ledger.service.js";
import { currentUser, requireAuth } from "../middleware/authz.js";
import { rateLimitMiddleware } from "../middleware/rate-limit.js";
import { SESSION_COOKIE } from "../middleware/session.js";
import {
  decodeInput,
  ForgotPasswordSchema,
  LoginSchema,
  PasswordChangeSchema,
  ProfilePatchSchema,
  RegisterSchema,
  ResetPasswordSchema,
  VerifyEmailSchema,
} from "../validators.js";
import {
  clearSessionCookie,
  currentSession,
  readJsonBody,
  setCsrfCookie,
  setSessionCookie,
  toApiUser,
  toProfileUser,
} from "./helpers.js";

const RESEND_MESSAGE =
  "Si votre adresse n'est pas encore vérifiée, un e-mail de vérification a été envoyé.";
const FORGOT_MESSAGE =
  "Si un compte correspond à cette adresse, un e-mail de réinitialisation a été envoyé.";
const PASSWORD_CHANGED_MESSAGE = "Mot de passe mis à jour.";
const PASSWORD_RESET_MESSAGE = "Mot de passe réinitialisé.";

export type AuthRouteDeps = {
  config: Config;
  client: DbClient;
  auth: AuthService;
  emailTokens: EmailTokenService;
  rateLimiter: RateLimiter;
};

export function registerAuthRoutes(app: Hono, deps: AuthRouteDeps): void {
  const { config, client, auth, emailTokens, rateLimiter } = deps;
  const limiter = (action: Parameters<typeof rateLimitMiddleware>[0]["action"]) =>
    rateLimitMiddleware({ action, limiter: rateLimiter, config });

  app.get("/api/v1/csrf", (c) => c.json({ data: { csrf_token: c.get("csrfToken") } }));

  app.post("/api/v1/auth/register", limiter("REGISTER"), async (c) => {
    const input = decodeInput(RegisterSchema, await readJsonBody(c));
    const session = auth.register({
      ...input,
      userAgent: c.req.header("user-agent") ?? null,
    });
    emailTokens.issueVerification(session.user.id);
    setSessionCookie(c, config, session.token);
    setCsrfCookie(c, config, session.csrfToken);
    return c.json({ data: toApiUser(session.user) }, 201);
  });

  app.post("/api/v1/auth/login", limiter("LOGIN"), async (c) => {
    const input = decodeInput(LoginSchema, await readJsonBody(c));
    const session = auth.login({
      ...input,
      previousSessionToken: getCookie(c, SESSION_COOKIE) ?? null,
      userAgent: c.req.header("user-agent") ?? null,
    });
    setSessionCookie(c, config, session.token);
    setCsrfCookie(c, config, session.csrfToken);
    return c.json({ data: toApiUser(session.user) });
  });

  app.post("/api/v1/auth/logout", requireAuth(), (c) => {
    currentSession(c);
    const token = getCookie(c, SESSION_COOKIE);
    if (token !== undefined) {
      auth.logout(token);
    }
    clearSessionCookie(c, config);
    return c.body(null, 204);
  });

  app.get("/api/v1/me", requireAuth(), (c) => {
    const user = currentUser(c);
    const fresh = auth.getMe(user.id);
    if (fresh === null) {
      throw appError("UNAUTHENTICATED");
    }
    const balances = createLedgerService(client).getBalancesForUser(fresh.id);
    return c.json({
      data: {
        ...toProfileUser(fresh),
        wallet: {
          mad_available: balances.mad,
          am_available: balances.amAvailable,
          am_held: balances.amHeld,
        },
      },
    });
  });

  app.patch("/api/v1/me", requireAuth(), async (c) => {
    const input = decodeInput(ProfilePatchSchema, await readJsonBody(c));
    const user = currentUser(c);
    const patch: UpdateProfileInput = {};
    if (input.name !== undefined) {
      patch.name = input.name;
    }
    if (Object.hasOwn(input, "default_address")) {
      patch.defaultAddress = input.default_address ?? null;
    }
    return c.json({ data: toProfileUser(auth.updateProfile(user.id, patch)) });
  });

  app.post("/api/v1/me/password", requireAuth(), async (c) => {
    const input = decodeInput(PasswordChangeSchema, await readJsonBody(c));
    const user = currentUser(c);
    const session = currentSession(c);
    auth.changePassword(user.id, input.current_password, input.new_password, session.sessionId);
    return c.json({ data: { message: PASSWORD_CHANGED_MESSAGE } });
  });

  app.post("/api/v1/auth/verify-email", limiter("VERIFY_RESET_TOKEN"), async (c) => {
    const input = decodeInput(VerifyEmailSchema, await readJsonBody(c));
    emailTokens.verifyEmail(input.token);
    return c.json({ data: { verified: true } });
  });

  app.post("/api/v1/auth/resend-verification", requireAuth(), (c) => {
    const user = currentUser(c);
    emailTokens.issueVerification(user.id);
    return c.json({ data: { message: RESEND_MESSAGE } }, 202);
  });

  app.post("/api/v1/auth/forgot-password", limiter("FORGOT_PASSWORD"), async (c) => {
    const input = decodeInput(ForgotPasswordSchema, await readJsonBody(c));
    emailTokens.requestPasswordReset(input.email);
    return c.json({ data: { message: FORGOT_MESSAGE } }, 202);
  });

  app.post("/api/v1/auth/reset-password", limiter("VERIFY_RESET_TOKEN"), async (c) => {
    const input = decodeInput(ResetPasswordSchema, await readJsonBody(c));
    emailTokens.resetPassword(input.token, input.password);
    clearSessionCookie(c, config);
    return c.json({ data: { message: PASSWORD_RESET_MESSAGE } });
  });
}
