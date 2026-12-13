import type { Child, FC } from "hono/jsx";
import type { AuthUser } from "../services/auth.service.js";
import { formatDateTime } from "./format.js";

type LayoutProps = {
  title: string;
  user: AuthUser | null;
  demoMode: boolean;
  demoNow?: number | undefined;
  children: Child;
};

export const Layout: FC<LayoutProps> = ({ title, user, demoMode, demoNow, children }) => (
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
          {demoNow === undefined ? null : <> Date simulée : {formatDateTime(demoNow)}.</>}
        </p>
      ) : null}
      <a class="skip-link" href="#contenu">
        Aller au contenu principal
      </a>
      <header class="site-header">
        <div class="container header-inner">
          <a class="brand" href="/">
            Souk
          </a>
          <nav aria-label="Navigation principale">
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
                    <span class="nav-user">{user.name}</span>
                  </li>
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
                      <a href="/admin/kyc">Administration</a>
                    </li>
                  ) : null}
                </>
              )}
            </ul>
          </nav>
        </div>
      </header>
      <main id="contenu" class="container page">
        {children}
      </main>
      <footer class="site-footer">
        <div class="container">
          <p>Souk — démonstration locale. Aucun paiement réel n'est effectué.</p>
        </div>
      </footer>
    </body>
  </html>
);

type ErrorPageProps = {
  title: string;
  message: string;
  user: AuthUser | null;
  demoMode: boolean;
  demoNow?: number | undefined;
};

export const ErrorPage: FC<ErrorPageProps> = ({ title, message, user, demoMode, demoNow }) => (
  <Layout title={title} user={user} demoMode={demoMode} demoNow={demoNow}>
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
