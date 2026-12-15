import type { Child, FC } from "hono/jsx";
import type { AuthUser } from "../services/auth.service.js";
import { Avatar } from "./components.js";
import { formatDateTime } from "./format.js";

type LayoutProps = {
  title: string;
  user: AuthUser | null;
  demoMode: boolean;
  demoNow?: number | undefined;
  csrfToken?: string | undefined;
  children: Child;
};

export const Layout: FC<LayoutProps> = ({
  title,
  user,
  demoMode,
  demoNow,
  csrfToken,
  children,
}) => (
  <html lang="fr">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>{title} — Souk</title>
      <link rel="icon" href="/assets/favicon.svg" type="image/svg+xml" />
      <link rel="stylesheet" href="/assets/css/base.css" />
    </head>
    <body>
      {demoMode ? (
        <p class="demo-banner">
          Démonstration : toutes les sommes affichées sont fictives.
          {demoNow === undefined ? null : (
            <>
              {" "}
              Date simulée : <span data-demo-clock={demoNow}>{formatDateTime(demoNow)}</span>.
            </>
          )}
        </p>
      ) : null}
      <a class="skip-link" href="#contenu">
        Aller au contenu principal
      </a>
      <header class="site-header">
        <div class="container header-inner">
          <a class="brand" href="/">
            <svg class="brand-rosette" viewBox="0 0 40 40" aria-hidden="true" focusable="false">
              <polygon
                points="20,2 24,12 34,6 28,16 38,20 28,24 34,34 24,28 20,38 16,28 6,34 12,24 2,20 12,16 6,6 16,12"
                fill="#d9a441"
              />
              <circle cx="20" cy="20" r="4" fill="#c25b3a" />
            </svg>
            Souk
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
              <button class="button button-secondary button-compact" type="submit">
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
                <button class="button button-secondary button-compact" type="submit">
                  Déconnexion
                </button>
              </form>
            </span>
          ) : (
            <span class="nav-user">{user.name}</span>
          )}
          <nav aria-label="Navigation principale">
            <details class="nav-details">
              <summary class="nav-toggle">Menu</summary>
              <ul class="nav-list">
                <li>
                  <a href="/annonces">Explorer</a>
                </li>
                <li>
                  <a href="/vendre">Vendre</a>
                </li>
                {user === null ? (
                  <>
                    <li>
                      <a href="/connexion">Connexion</a>
                    </li>
                    <li>
                      <a href="/inscription">Créer un compte</a>
                    </li>
                  </>
                ) : (
                  <>
                    <li>
                      <a href="/kyc">Vérification d'identité</a>
                    </li>
                    <li>
                      <a href="/portefeuille">Portefeuille</a>
                    </li>
                    <li>
                      <a href="/offres">Offres</a>
                    </li>
                    <li>
                      <a href="/commandes">Commandes</a>
                    </li>
                    <li>
                      <a href="/notifications">Notifications</a>
                    </li>
                    {user.role === "ADMIN" ? (
                      <li>
                        <a href="/admin">Administration</a>
                      </li>
                    ) : null}
                  </>
                )}
              </ul>
            </details>
          </nav>
        </div>
      </header>
      <main id="contenu" class="container page">
        {children}
      </main>
      <div class="frieze frieze-night" aria-hidden="true"></div>
      <footer class="site-footer site-footer-night">
        <div class="container footer-grid">
          <div>
            <p class="footer-brand">Souk</p>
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
      <button id="to-top" class="to-top" type="button" aria-label="Retour en haut de page">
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
};

export const ErrorPage: FC<ErrorPageProps> = ({
  title,
  message,
  user,
  demoMode,
  demoNow,
  csrfToken,
}) => (
  <Layout title={title} user={user} demoMode={demoMode} demoNow={demoNow} csrfToken={csrfToken}>
    <section class="auth-panel">
      <h1>{title}</h1>
      <div class="alert alert-error" role="alert">
        {message}
      </div>
      <p>
        <a class="button button-secondary" href="/">
          Retour à l'accueil
        </a>
      </p>
    </section>
  </Layout>
);
