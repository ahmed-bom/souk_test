import type { Context, Hono } from "hono";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import type { Clock } from "../../lib/clock.js";
import { createNotificationService } from "../../services/notification.service.js";
import { createWalletService } from "../../services/wallet.service.js";
import {
  LegalConditionsPage,
  LegalCookiesPage,
  LegalPrivacyPage,
  LegalReturnsPage,
  LegalSellerPage,
  LegalShippingPage,
} from "../../views/legal.js";
import { formToken, navCountsFor, walletPillFor } from "./shared.js";

export type LegalPagesDeps = {
  config: Config;
  clock: Clock;
  client?: DbClient;
};

export function registerLegalPages(app: Hono, deps: LegalPagesDeps): void {
  const { config, clock } = deps;
  const wallet = deps.client === undefined ? undefined : createWalletService(deps.client, clock);
  const notifications =
    deps.client === undefined
      ? undefined
      : createNotificationService({ client: deps.client, clock });
  const shell = (c: Context) => {
    const user = c.get("user");
    return {
      user,
      demoMode: config.demoMode,
      demoNow: clock.now(),
      csrfToken: formToken(c),
      walletPill: walletPillFor(wallet, user?.id),
      navCounts: navCountsFor(notifications, user?.id),
      currentPath: c.req.path,
    };
  };

  app.get("/legal/conditions", (c) => c.html(<LegalConditionsPage {...shell(c)} />));
  app.get("/legal/confidentialite", (c) => c.html(<LegalPrivacyPage {...shell(c)} />));
  app.get("/legal/cookies", (c) => c.html(<LegalCookiesPage {...shell(c)} />));
  app.get("/legal/retours", (c) => c.html(<LegalReturnsPage {...shell(c)} />));
  app.get("/legal/vendeur", (c) => c.html(<LegalSellerPage {...shell(c)} />));
  app.get("/legal/livraison", (c) => c.html(<LegalShippingPage {...shell(c)} />));
}
