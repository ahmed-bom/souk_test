import type { AuthUser } from "../services/auth.service.js";
import { Alert, Button, TextField } from "./components.js";
import { DemoAccountsPanel } from "./demo.js";
import { Layout, type NavCounts, type WalletPill } from "./layout.js";

type AuthPageProps = {
  user: AuthUser | null;
  demoMode: boolean;
  demoNow?: number | undefined;
  csrfToken?: string | undefined;
  walletPill?: WalletPill | undefined;
  navCounts?: NavCounts | undefined;
  currentPath?: string | undefined;
};

export type LoginPageProps = AuthPageProps & {
  csrfToken: string;
  email: string;
  error: string | null;
};

export function LoginPage({
  walletPill,
  navCounts,
  currentPath,
  user,
  demoMode,
  demoNow,
  csrfToken,
  email,
  error,
}: LoginPageProps) {
  return (
    <Layout
      title="Connexion"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <section class="auth-panel sk-card">
        <h1>Connexion</h1>
        <p class="lede">Retrouvez votre compte pour suivre vos annonces et vos commandes.</p>
        {error === null ? null : <Alert kind="error">{error}</Alert>}
        <form method="post" action="/connexion" class="stack">
          <input type="hidden" name="csrf_token" value={csrfToken} />
          <TextField
            id="email"
            label="Adresse e-mail"
            name="email"
            type="email"
            autocomplete="email"
            value={email}
            required
          />
          <TextField
            id="password"
            label="Mot de passe"
            name="password"
            type="password"
            autocomplete="current-password"
            required
          />
          <Button>Se connecter</Button>
        </form>
        <p class="muted">
          <a href="/mot-de-passe-oublie">Mot de passe oublié ?</a>
        </p>
        <p class="muted">
          Pas encore de compte ? <a href="/inscription">Créer un compte</a>
        </p>
      </section>
      {demoMode ? <DemoAccountsPanel csrfToken={csrfToken} /> : null}
    </Layout>
  );
}

export type RegisterPageProps = AuthPageProps & {
  csrfToken: string;
  values: {
    name: string;
    email: string;
  };
  passwordError: string | null;
  formError: string | null;
};

export function RegisterPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
  values,
  passwordError,
  formError,
}: RegisterPageProps) {
  return (
    <Layout
      title="Créer un compte"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <section class="auth-panel sk-card">
        <h1>Créer un compte</h1>
        <p class="lede">Rejoignez Souk pour acheter et vendre en toute confiance.</p>
        {formError === null ? null : <Alert kind="error">{formError}</Alert>}
        <form method="post" action="/inscription" class="stack">
          <input type="hidden" name="csrf_token" value={csrfToken} />
          <TextField
            id="name"
            label="Nom"
            name="name"
            type="text"
            autocomplete="name"
            value={values.name}
            required
          />
          <TextField
            id="email"
            label="Adresse e-mail"
            name="email"
            type="email"
            autocomplete="email"
            value={values.email}
            required
          />
          <TextField
            id="password"
            label="Mot de passe"
            name="password"
            type="password"
            autocomplete="new-password"
            required
            error={passwordError}
          />
          <p class="help">
            Le mot de passe doit contenir au moins 8 caractères, une lettre et un chiffre.
          </p>
          <Button>Créer un compte</Button>
        </form>
        <p class="muted">
          Déjà un compte ? <a href="/connexion">Se connecter</a>
        </p>
      </section>
    </Layout>
  );
}

export type RegisterSuccessPageProps = AuthPageProps & {
  email: string;
  tokenLink: string | null;
};

export function RegisterSuccessPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
  email,
  tokenLink,
}: RegisterSuccessPageProps) {
  return (
    <Layout
      title="Compte créé"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <section class="auth-panel sk-card">
        <h1>Compte créé</h1>
        <Alert kind="success">
          Votre compte a bien été créé. Un e-mail de vérification a été envoyé à {email}.
        </Alert>
        {tokenLink === null ? null : (
          <Alert kind="info">
            Mode démonstration : ouvrez directement votre lien de vérification.{" "}
            <a href={tokenLink}>Ouvrir le lien de vérification</a>
          </Alert>
        )}
        <p class="muted">
          Vous pouvez dès maintenant <a href="/kyc">vérifier votre identité</a>.
        </p>
      </section>
    </Layout>
  );
}

export type VerificationPageProps = AuthPageProps & {
  csrfToken: string;
  token: string;
};

export function VerificationPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
  token,
}: VerificationPageProps) {
  return (
    <Layout
      title="Vérification de l'adresse e-mail"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <section class="auth-panel sk-card">
        <h1>Vérifier mon adresse e-mail</h1>
        <p class="lede">
          Confirmez votre adresse pour recevoir votre bonus de bienvenue et débloquer les
          vérifications d'identité.
        </p>
        <form method="post" action="/verifier" class="stack">
          <input type="hidden" name="csrf_token" value={csrfToken} />
          <input type="hidden" name="token" value={token} />
          <Button>Vérifier mon adresse</Button>
        </form>
      </section>
    </Layout>
  );
}

export type VerificationResultPageProps = AuthPageProps & {
  success: boolean;
  message: string;
};

export function VerificationResultPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
  success,
  message,
}: VerificationResultPageProps) {
  return (
    <Layout
      title={success ? "Adresse e-mail vérifiée" : "Lien de vérification invalide"}
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <section class="auth-panel sk-card">
        <h1>{success ? "Adresse e-mail vérifiée" : "Lien de vérification invalide"}</h1>
        {success ? (
          <>
            <Alert kind="success">Votre adresse e-mail est maintenant vérifiée.</Alert>
            <p>Votre bonus de bienvenue de 1 000 MAD fictifs a été ajouté à votre portefeuille.</p>
          </>
        ) : (
          <Alert kind="error">{message}</Alert>
        )}
        <p>
          <a class="sk-btn sk-btn--primary" href={user === null ? "/connexion" : "/kyc"}>
            {user === null ? "Se connecter" : "Poursuivre vers la vérification d'identité"}
          </a>
        </p>
      </section>
    </Layout>
  );
}

export type ForgotPasswordPageProps = AuthPageProps & {
  csrfToken: string;
};

export function ForgotPasswordPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
}: ForgotPasswordPageProps) {
  return (
    <Layout
      title="Mot de passe oublié"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <section class="auth-panel sk-card">
        <h1>Mot de passe oublié</h1>
        <p class="lede">
          Indiquez votre adresse e-mail. Si un compte lui correspond, nous vous enverrons un lien de
          réinitialisation.
        </p>
        <form method="post" action="/mot-de-passe-oublie" class="stack">
          <input type="hidden" name="csrf_token" value={csrfToken} />
          <TextField
            id="email"
            label="Adresse e-mail"
            name="email"
            type="email"
            autocomplete="email"
            required
          />
          <Button>Envoyer le lien</Button>
        </form>
      </section>
    </Layout>
  );
}

export function ForgotPasswordSentPage({
  walletPill,
  navCounts,
  currentPath,
  user,
  demoMode,
  demoNow,
  csrfToken,
}: AuthPageProps) {
  return (
    <Layout
      title="Demande envoyée"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <section class="auth-panel sk-card">
        <h1>Demande envoyée</h1>
        <Alert kind="success">
          Si un compte correspond à cette adresse, un e-mail de réinitialisation a été envoyé.
        </Alert>
        <p>
          <a class="sk-btn sk-btn--secondary" href="/connexion">
            Retour à la connexion
          </a>
        </p>
      </section>
    </Layout>
  );
}

export type ResetPasswordPageProps = AuthPageProps & {
  csrfToken: string;
  token: string;
};

export function ResetPasswordPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
  token,
}: ResetPasswordPageProps) {
  return (
    <Layout
      title="Réinitialiser le mot de passe"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <section class="auth-panel sk-card">
        <h1>Réinitialiser le mot de passe</h1>
        <p class="lede">Choisissez un nouveau mot de passe pour votre compte.</p>
        <form method="post" action="/reinitialiser" class="stack">
          <input type="hidden" name="csrf_token" value={csrfToken} />
          <input type="hidden" name="token" value={token} />
          <TextField
            id="password"
            label="Mot de passe"
            name="password"
            type="password"
            autocomplete="new-password"
            required
          />
          <p class="help">
            Le mot de passe doit contenir au moins 8 caractères, une lettre et un chiffre.
          </p>
          <Button>Réinitialiser le mot de passe</Button>
        </form>
      </section>
    </Layout>
  );
}

export function ResetPasswordSuccessPage({
  walletPill,
  navCounts,
  currentPath,
  user,
  demoMode,
  demoNow,
  csrfToken,
}: AuthPageProps) {
  return (
    <Layout
      title="Mot de passe réinitialisé"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <section class="auth-panel sk-card">
        <h1>Mot de passe réinitialisé</h1>
        <Alert kind="success">
          Votre mot de passe a été modifié. Vous pouvez maintenant vous connecter avec votre nouveau
          mot de passe.
        </Alert>
        <p>
          <a class="sk-btn sk-btn--primary" href="/connexion">
            Se connecter
          </a>
        </p>
      </section>
    </Layout>
  );
}
