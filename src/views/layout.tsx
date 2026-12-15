import type { Child, FC } from "hono/jsx";
import type { AuthUser } from "../services/auth.service.js";
import { Avatar } from "./components.js";
import { DEMO_ACCOUNTS } from "./demo.js";
import { formatDateTime, formatMinorNumber } from "./format.js";

export type WalletPill = { madMinor: number; amMinor: number };

export type NavCounts = {
  offers?: number;
  orders?: number;
  notifications?: number;
};

type LayoutProps = {
  title: string;
  user: AuthUser | null;
  demoMode: boolean;
  demoNow?: number | undefined;
  csrfToken?: string | undefined;
  walletPill?: WalletPill | undefined;
  navCounts?: NavCounts | undefined;
  children: Child;
};

export const Layout: FC<LayoutProps> = ({
  title,
  user,
  demoMode,
  demoNow,
  csrfToken,
  walletPill,
  navCounts,
  children,
}) => (
  <html lang="fr">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>{title} — Souk</title>
      <link rel="icon" href="/assets/favicon.svg" type="image/svg+xml" />
      <link rel="stylesheet" href="/assets/css/tokens.css" />
      <link rel="stylesheet" href="/assets/css/base.css" />
    </head>
    <body>
      <div class="chrome-sticky">
        <a class="skip-link sk-skip-link" href="#main-content">
          Aller au contenu principal
        </a>
        {demoMode ? (
          <div id="demo-banner" class="demo-banner sk-demo-banner">
            <span class="sk-badge sk-badge--price-drop demo-badge">DÉMO</span> Démonstration :
            toutes les sommes affichées sont fictives.
            {demoNow === undefined ? null : (
              <>
                {" "}
                Date simulée :{" "}
                <span id="casablanca-clock" data-demo-clock={demoNow}>
                  {formatDateTime(demoNow)}
                </span>
                .
              </>
            )}{" "}
            {demoMode && csrfToken !== undefined ? (
              <details class="demo-persona">
                <summary>Compte démo</summary>
                <div>
                  {DEMO_ACCOUNTS.map((account) => (
                    <form method="post" action={`/demo/login/${account.key}`}>
                      <input type="hidden" name="csrf_token" value={csrfToken} />
                      <button class="sk-btn sk-btn--secondary" type="submit">
                        {account.name}
                      </button>
                    </form>
                  ))}
                </div>
              </details>
            ) : null}{" "}
            {user?.role === "ADMIN" ? (
              <a class="sk-btn sk-btn--secondary sk-btn--sm demo-time-link" href="/admin/demo">
                +24h · +7j
              </a>
            ) : null}
          </div>
        ) : null}
        <header class="site-header sk-header">
          <div class="container header-inner sk-container sk-header-inner">
            <a class="brand sk-brand-link" href="/">
              <svg
                class="brand-rosette sk-brand-rosette"
                width="36"
                height="36"
                viewBox="0 0 36 36"
                aria-hidden="true"
                focusable="false"
              >
                <rect
                  x="2"
                  y="2"
                  width="32"
                  height="32"
                  rx="8"
                  fill="#FFFDF8"
                  stroke="#9C3B22"
                  stroke-width="1.6"
                />
                <polygon
                  points="18,4 21.8,13.2 31,18 21.8,22.8 18,32 14.2,22.8 5,18 14.2,13.2"
                  fill="#9C3B22"
                />
                <polygon
                  points="8.5,8.5 18,12.5 27.5,8.5 23.5,18 27.5,27.5 18,23.5 8.5,27.5 12.5,18"
                  fill="#55663C"
                  opacity="0.92"
                />
                <polygon points="18,11 25,18 18,25 11,18" fill="#C99A3C" />
                <circle cx="18" cy="18" r="2.8" fill="#221D18" />
              </svg>
              <span>
                <span class="sk-brand-name">SOUK</span>
                <span class="sk-brand-tag">{"Palais & Zellige · Casablanca"}</span>
              </span>
            </a>
            <search class="header-search">
              <form method="get" action="/annonces">
                <label class="visually-hidden" for="site-search">
                  Rechercher une annonce
                </label>
                <input
                  id="site-search"
                  name="q"
                  type="search"
                  placeholder="Rechercher une annonce"
                  autocomplete="off"
                />
                <button class="sk-btn sk-btn--secondary sk-btn--sm" type="submit">
                  Rechercher
                </button>
              </form>
            </search>
            {user === null ? null : csrfToken !== undefined ? (
              <span class="nav-user-account">
                <Avatar name={user.name} />
                <span class="nav-user-name">{user.name}</span>
                <form method="post" action="/deconnexion">
                  <input type="hidden" name="csrf_token" value={csrfToken} />
                  <button class="sk-btn sk-btn--secondary sk-btn--sm" type="submit">
                    Déconnexion
                  </button>
                </form>
              </span>
            ) : (
              <span class="nav-user">{user.name}</span>
            )}
            <nav class="sk-header-nav" aria-label="Navigation principale">
              <details class="nav-details">
                <summary class="nav-toggle">Menu</summary>
                <ul class="nav-list">
                  <li>
                    <a class="sk-nav-link" href="/annonces">
                      Explorer
                    </a>
                  </li>
                  <li>
                    <a class="sk-nav-link" href="/vendre">
                      Vendre
                    </a>
                  </li>
                  {user === null ? (
                    <>
                      <li>
                        <a class="sk-nav-link" href="/connexion">
                          Connexion
                        </a>
                      </li>
                      <li>
                        <a class="sk-nav-link" href="/inscription">
                          Créer un compte
                        </a>
                      </li>
                    </>
                  ) : (
                    <>
                      <li>
                        <a class="sk-nav-link" href="/kyc">
                          Vérification d'identité
                        </a>
                      </li>
                      <li>
                        <a class="sk-nav-link" href="/portefeuille">
                          Portefeuille
                        </a>
                      </li>
                      <li>
                        <a class="sk-nav-link" href="/offres">
                          Offres
                          {navCounts?.offers !== undefined && navCounts.offers > 0 ? (
                            <span id="nav-offers-count" class="sk-nav-count">
                              {navCounts.offers}
                            </span>
                          ) : null}
                        </a>
                      </li>
                      <li>
                        <a class="sk-nav-link" href="/commandes">
                          Commandes
                          {navCounts?.orders !== undefined && navCounts.orders > 0 ? (
                            <span id="nav-orders-count" class="sk-nav-count">
                              {navCounts.orders}
                            </span>
                          ) : null}
                        </a>
                      </li>
                      <li>
                        <a class="sk-nav-link" href="/notifications">
                          Notifications
                          {navCounts?.notifications !== undefined && navCounts.notifications > 0 ? (
                            <span id="nav-notif-count" class="sk-nav-count">
                              {navCounts.notifications}
                            </span>
                          ) : null}
                        </a>
                      </li>
                      {user.role === "ADMIN" ? (
                        <li>
                          <a class="sk-nav-link" href="/admin">
                            Administration
                          </a>
                        </li>
                      ) : null}
                    </>
                  )}
                </ul>
              </details>
            </nav>
            {walletPill === undefined ? null : (
              <a id="header-wallet-pill" href="/portefeuille">
                <span>
                  MAD:{" "}
                  <strong id="hdr-mad" data-count={walletPill.madMinor} data-count-format="minor">
                    {formatMinorNumber(walletPill.madMinor)}
                  </strong>
                </span>
                <span aria-hidden="true">|</span>
                <span>
                  AM:{" "}
                  <strong id="hdr-am" data-count={walletPill.amMinor} data-count-format="minor">
                    {formatMinorNumber(walletPill.amMinor)}
                  </strong>
                </span>
              </a>
            )}
          </div>
          <div class="frieze sk-frieze" aria-hidden="true"></div>
        </header>
      </div>
      <main id="main-content" class="container page sk-container" tabindex={-1}>
        {children}
      </main>
      <footer class="site-footer site-footer-night sk-footer">
        <div class="frieze frieze-night sk-frieze" aria-hidden="true"></div>
        <div class="container footer-grid">
          <div>
            <p class="footer-brand sk-footer-brand">Souk</p>
            <p>Souk — démonstration locale. Aucun paiement réel n'est effectué.</p>
          </div>
          <nav aria-label="Explorer">
            <h2 class="footer-heading">Explorer</h2>
            <ul class="footer-links">
              <li>
                <a href="/">Accueil</a>
              </li>
              <li>
                <a href="/annonces">Annonces</a>
              </li>
              <li>
                <a href="/vendre">Vendre un article</a>
              </li>
            </ul>
          </nav>
          <nav aria-label="Informations légales">
            <h2 class="footer-heading">Informations légales</h2>
            <ul class="footer-links">
              <li>
                <a href="/legal/conditions">Conditions d'utilisation</a>
              </li>
              <li>
                <a href="/legal/confidentialite">Confidentialité</a>
              </li>
              <li>
                <a href="/legal/cookies">Cookies</a>
              </li>
              <li>
                <a href="/legal/retours">Retours et litiges</a>
              </li>
              <li>
                <a href="/legal/vendeur">Vendeurs</a>
              </li>
              <li>
                <a href="/legal/livraison">Livraison</a>
              </li>
            </ul>
          </nav>
        </div>
      </footer>
      <button
        id="sk-to-top"
        class="to-top sk-to-top"
        type="button"
        aria-label="Retour en haut de page"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path
            d="M12 19V5M5 12l7-7 7 7"
            fill="none"
            stroke="currentColor"
            stroke-width="2.4"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </button>
      <div id="toast-stack" class="sk-toast-stack" aria-live="polite" aria-atomic="false"></div>
      <dialog id="sk-modal" class="sk-dialog confirm-dialog" aria-labelledby="sk-modal-title">
        <h2 id="sk-modal-title" class="visually-hidden">
          Confirmation
        </h2>
      </dialog>
      <script type="module" src="/assets/js/app.js"></script>
    </body>
  </html>
);

type ErrorPageProps = {
  title: string;
  message: string;
  user: AuthUser | null;
  demoMode: boolean;
  demoNow?: number | undefined;
  csrfToken?: string | undefined;
  walletPill?: WalletPill | undefined;
  navCounts?: NavCounts | undefined;
};

export const ErrorPage: FC<ErrorPageProps> = ({
  title,
  message,
  user,
  demoMode,
  demoNow,
  csrfToken,
  walletPill,
  navCounts,
}) => (
  <Layout
    title={title}
    user={user}
    demoMode={demoMode}
    demoNow={demoNow}
    csrfToken={csrfToken}
    walletPill={walletPill}
    navCounts={navCounts}
  >
    <section class="auth-panel sk-card">
      <h1>{title}</h1>
      <div class="alert alert-error" role="alert">
        {message}
      </div>
      <p>
        <a class="sk-btn sk-btn--secondary" href="/">
          Retour à l'accueil
        </a>
      </p>
    </section>
  </Layout>
);
