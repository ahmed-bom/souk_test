import type { Hono } from "hono";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import type { Clock } from "../../lib/clock.js";
import type { KycService } from "../../services/kyc.service.js";
import { createNotificationService } from "../../services/notification.service.js";
import { createWalletService } from "../../services/wallet.service.js";
import { AccountPage } from "../../views/account.js";
import { formToken, navCountsFor, walletPillFor } from "./shared.js";

export type AccountPagesDeps = {
  config: Config;
  kyc: KycService;
  client: DbClient;
  clock: Clock;
};

export function registerAccountPages(app: Hono, deps: AccountPagesDeps): void {
  const { config, kyc, client, clock } = deps;
  const wallet = createWalletService(client, clock);
  const notifications = createNotificationService({ client, clock });

  app.get("/compte", (c) => {
    const user = c.get("user");
    if (user === null) {
      return c.redirect("/connexion?next=/compte", 303);
    }

    return c.html(
      <AccountPage
        user={user}
        demoMode={config.demoMode}
        demoNow={clock.now()}
        csrfToken={formToken(c)}
        kycStatus={kyc.getOwnerStatus(user.id).status}
        amAvailableMinor={wallet.getSummary(user.id).am_available}
        walletPill={walletPillFor(wallet, user.id)}
        navCounts={navCountsFor(notifications, user.id)}
        currentPath={c.req.path}
      />,
    );
  });
}
