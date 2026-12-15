import type { Context, Hono } from "hono";
import type { Config } from "../../config.js";
import type { Clock } from "../../lib/clock.js";
import {
  LegalConditionsPage,
  LegalCookiesPage,
  LegalPrivacyPage,
  LegalReturnsPage,
  LegalSellerPage,
  LegalShippingPage,
} from "../../views/legal.js";
import { formToken } from "./shared.js";

export type LegalPagesDeps = {
  config: Config;
  clock: Clock;
};

export function registerLegalPages(app: Hono, deps: LegalPagesDeps): void {
  const { config, clock } = deps;
  const shell = (c: Context) => ({
    user: c.get("user"),
    demoMode: config.demoMode,
    demoNow: clock.now(),
    csrfToken: formToken(c),
  });

  app.get("/legal/conditions", (c) => c.html(<LegalConditionsPage {...shell(c)} />));
  app.get("/legal/confidentialite", (c) => c.html(<LegalPrivacyPage {...shell(c)} />));
  app.get("/legal/cookies", (c) => c.html(<LegalCookiesPage {...shell(c)} />));
  app.get("/legal/retours", (c) => c.html(<LegalReturnsPage {...shell(c)} />));
  app.get("/legal/vendeur", (c) => c.html(<LegalSellerPage {...shell(c)} />));
  app.get("/legal/livraison", (c) => c.html(<LegalShippingPage {...shell(c)} />));
}
