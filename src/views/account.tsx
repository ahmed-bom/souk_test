import { formatAm, fromMinor } from "../domain/money.js";
import type { AuthUser } from "../services/auth.service.js";
import type { UserKycStatus } from "../services/kyc.service.js";
import { StatusBadge } from "./components.js";
import { Layout, type NavCounts, type WalletPill } from "./layout.js";

export type AccountPageProps = {
  user: AuthUser;
  demoMode: boolean;
  demoNow?: number | undefined;
  csrfToken: string;
  kycStatus: UserKycStatus;
  amAvailableMinor: number;
  walletPill?: WalletPill | undefined;
  navCounts?: NavCounts | undefined;
  currentPath?: string | undefined;
};

export function AccountPage({
  user,
  demoMode,
  demoNow,
  csrfToken,
  kycStatus,
  amAvailableMinor,
  walletPill,
  navCounts,
  currentPath,
}: AccountPageProps) {
  return (
    <Layout
      title="Mon compte"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>Mon compte</h1>
      <section class="card sk-card" aria-labelledby="account-profile-title">
        <h2 id="account-profile-title">Mon profil</h2>
        <dl class="details">
          <div>
            <dt>Nom</dt>
            <dd>{user.name}</dd>
          </div>
          <div>
            <dt>Adresse e-mail</dt>
            <dd>{user.email}</dd>
          </div>
          <div>
            <dt>E-mail vérifié</dt>
            <dd>{user.emailVerified ? "Oui" : "Non"}</dd>
          </div>
        </dl>
      </section>
      <section class="card sk-card" aria-labelledby="account-identity-title">
        <h2 id="account-identity-title">Identité</h2>
        <StatusBadge status={kycStatus} />
        {kycStatus === "APPROVED" ? <p>Votre identité est approuvée.</p> : null}
        {kycStatus === "PENDING" ? (
          <p>Votre demande de vérification est en attente de validation.</p>
        ) : null}
        {kycStatus === "NOT_SUBMITTED" || kycStatus === "REJECTED" ? (
          <>
            <p>
              {kycStatus === "REJECTED"
                ? "Votre vérification d'identité a été refusée. Vous pouvez renvoyer une pièce."
                : "Vous n'avez pas encore vérifié votre identité."}
            </p>
            <p>
              <a class="sk-btn sk-btn--primary" href="/kyc">
                Vérifier mon identité
              </a>
            </p>
          </>
        ) : null}
      </section>
      <section class="card sk-card" aria-labelledby="account-wallet-title">
        <h2 id="account-wallet-title">Portefeuille</h2>
        <p>
          Solde AM disponible : <strong>{formatAm(fromMinor(amAvailableMinor))}</strong>
        </p>
        <p>
          <a class="sk-btn sk-btn--secondary" href="/portefeuille">
            Voir mon portefeuille
          </a>
        </p>
      </section>
      <section class="card sk-card" aria-labelledby="account-shortcuts-title">
        <h2 id="account-shortcuts-title">Raccourcis</h2>
        <ul class="footer-links">
          <li>
            <a href="/offres">Mes offres</a>
          </li>
          <li>
            <a href="/commandes">Mes commandes</a>
          </li>
          <li>
            <a href="/notifications">Mes notifications</a>
          </li>
          <li>
            <a href="/vendre">Vendre un article</a>
          </li>
          {user.role === "ADMIN" ? (
            <li>
              <a href="/admin">Administration</a>
            </li>
          ) : null}
        </ul>
      </section>
    </Layout>
  );
}
