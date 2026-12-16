import { randomUUID } from "node:crypto";
import type { Context, Hono, MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import { appError, ERROR_HTTP_STATUS, isAppError } from "../../domain/errors.js";
import {
  formatAm,
  formatMad,
  fromMinor,
  type MinorUnits,
  parseAmount,
} from "../../domain/money.js";
import type { Clock } from "../../lib/clock.js";
import type { RateLimiter } from "../../lib/rate-limit.js";
import type { AuthUser } from "../../services/auth.service.js";
import { createNotificationService } from "../../services/notification.service.js";
import type { WalletService } from "../../services/wallet.service.js";
import { WalletLockedPage, WalletPage } from "../../views/wallet.js";
import { idempotencyMiddleware } from "../middleware/idempotency.js";
import { rateLimitMiddleware } from "../middleware/rate-limit.js";
import { BuyAmSchema, decodeInput, SellAmSchema, TopUpSchema } from "../validators.js";
import { formToken, formValue, navCountsFor, readForm, walletPillFor } from "./shared.js";

export type WalletPagesDeps = {
  config: Config;
  wallet: WalletService;
  rateLimiter: RateLimiter;
  client: DbClient;
  clock: Clock;
};

type RenderOptions = {
  successMessage?: string;
  errorMessage?: string;
  status?: ContentfulStatusCode;
};

function parseMinor(input: string): MinorUnits {
  try {
    return parseAmount(input);
  } catch {
    throw appError("VALIDATION_ERROR", undefined, "Montant invalide.");
  }
}

function isWalletEligible(user: AuthUser): boolean {
  return user.emailVerified && user.kycStatus === "APPROVED";
}

export function registerWalletPages(app: Hono, deps: WalletPagesDeps): void {
  const { config, wallet, rateLimiter, client, clock } = deps;
  const notifications = createNotificationService({ client, clock });
  const limit = rateLimitMiddleware({
    action: "WALLET_CONVERSION",
    limiter: rateLimiter,
    config,
  });
  const idempotency = (endpoint: string) => idempotencyMiddleware({ client, clock, endpoint });

  const renderLocked = (c: Context, user: AuthUser, status: ContentfulStatusCode) => {
    return c.html(
      <WalletLockedPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        csrfToken={formToken(c)}
        walletPill={walletPillFor(wallet, c.get("user")?.id)}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />,
      status,
    );
  };

  const renderWallet = (c: Context, user: AuthUser, options: RenderOptions = {}) => {
    const summary = wallet.getSummary(user.id);
    const page = (
      <WalletPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        csrfToken={formToken(c)}
        summary={summary}
        walletPill={{ amMinor: summary.am_available }}
        transactions={wallet.listTransactions(user.id, { page: 1, limit: 20 })}
        formKeys={{ topUp: randomUUID(), buyAm: randomUUID(), sellAm: randomUUID() }}
        successMessage={options.successMessage ?? null}
        errorMessage={options.errorMessage ?? null}
        navCounts={navCountsFor(notifications, c.get("user")?.id)}
        currentPath={c.req.path}
      />
    );
    return options.status === undefined ? c.html(page) : c.html(page, options.status);
  };

  const walletGate: MiddlewareHandler = async (c, next) => {
    const user = c.get("user");
    if (user === null) {
      return c.redirect("/connexion", 303);
    }
    if (!isWalletEligible(user)) {
      return renderLocked(c, user, 403);
    }
    await next();
  };

  app.get("/portefeuille", (c) => {
    const user = c.get("user");
    if (user === null) {
      return c.redirect("/connexion", 303);
    }
    if (!isWalletEligible(user)) {
      return renderLocked(c, user, 200);
    }
    return renderWallet(c, user);
  });

  app.post(
    "/portefeuille/recharger",
    limit,
    walletGate,
    idempotency("page.wallet.topup"),
    async (c) => {
      const user = c.get("user");
      if (user === null) {
        return c.redirect("/connexion", 303);
      }

      try {
        const body = await readForm(c);
        const amount = parseMinor(formValue(body, "amount_mad"));
        const input = decodeInput(TopUpSchema, { amount_mad: amount });
        wallet.topUp(user.id, input.amount_mad);
        return renderWallet(c, user, {
          successMessage: `Rechargement effectué : ${formatMad(amount)} crédités.`,
        });
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return renderWallet(c, user, {
          errorMessage: error.message,
          status: ERROR_HTTP_STATUS[error.code],
        });
      }
    },
  );

  app.post(
    "/portefeuille/acheter-am",
    limit,
    walletGate,
    idempotency("page.wallet.buy_am"),
    async (c) => {
      const user = c.get("user");
      if (user === null) {
        return c.redirect("/connexion", 303);
      }

      try {
        const body = await readForm(c);
        const amount = parseMinor(formValue(body, "amount_mad"));
        const input = decodeInput(BuyAmSchema, { amount_mad: amount });
        const result = wallet.buyAm(user.id, input.amount_mad);
        return renderWallet(c, user, {
          successMessage: `Achat effectué : ${formatAm(fromMinor(result.am_credited))} crédités, frais ${formatAm(fromMinor(result.fee_am))}.`,
        });
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return renderWallet(c, user, {
          errorMessage: error.message,
          status: ERROR_HTTP_STATUS[error.code],
        });
      }
    },
  );

  app.post(
    "/portefeuille/vendre-am",
    limit,
    walletGate,
    idempotency("page.wallet.sell_am"),
    async (c) => {
      const user = c.get("user");
      if (user === null) {
        return c.redirect("/connexion", 303);
      }

      try {
        const body = await readForm(c);
        const amount = parseMinor(formValue(body, "amount_am"));
        const input = decodeInput(SellAmSchema, { amount_am: amount });
        const result = wallet.sellAm(user.id, input.amount_am);
        return renderWallet(c, user, {
          successMessage: `Vente effectuée : ${formatMad(fromMinor(result.mad_credited))} crédités, frais ${formatAm(fromMinor(result.fee_am))}.`,
        });
      } catch (error) {
        if (!isAppError(error)) {
          throw error;
        }
        return renderWallet(c, user, {
          errorMessage: error.message,
          status: ERROR_HTTP_STATUS[error.code],
        });
      }
    },
  );
}
