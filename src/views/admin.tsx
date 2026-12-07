import type { AuthUser } from "../services/auth.service.js";
import type { KycSubmissionStatus, KycSubmissionView } from "../services/kyc.service.js";
import { StatusBadge } from "./components.js";
import { formatDateTime, kycIdTypeLabel, kycStatusLabel } from "./format.js";
import { Layout } from "./layout.js";

export type AdminKycRow = KycSubmissionView & {
  userEmail?: string | null;
};

export type AdminKycQueuePageProps = {
  user: AuthUser;
  demoMode: boolean;
  rows: AdminKycRow[];
  filter: KycSubmissionStatus | null;
};

const FILTERS: readonly {
  value: KycSubmissionStatus;
  label: string;
  href: string;
}[] = [
  { value: "PENDING", label: "En attente", href: "/admin/kyc?statut=pending" },
  { value: "APPROVED", label: "Approuvée", href: "/admin/kyc?statut=approved" },
  { value: "REJECTED", label: "Refusée", href: "/admin/kyc?statut=rejected" },
];

export function AdminKycQueuePage({ user, demoMode, rows, filter }: AdminKycQueuePageProps) {
  return (
    <Layout title="Vérifications d'identité" user={user} demoMode={demoMode}>
      <h1>Vérifications d'identité</h1>
      <p class="lede">Examinez les pièces envoyées et approuvez ou refusez chaque dossier.</p>
      <nav class="filter-links" aria-label="Filtrer les vérifications">
        <a
          class={filter === null ? "filter is-active" : "filter"}
          href="/admin/kyc"
          aria-current={filter === null ? "page" : undefined}
        >
          Toutes
        </a>
        {FILTERS.map((item) => (
          <a
            class={filter === item.value ? "filter is-active" : "filter"}
            href={item.href}
            aria-current={filter === item.value ? "page" : undefined}
          >
            {item.label}
          </a>
        ))}
      </nav>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">Candidat</th>
              <th scope="col">E-mail</th>
              <th scope="col">Pièce</th>
              <th scope="col">Soumise le</th>
              <th scope="col">Statut</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td class="empty-state" colspan={5}>
                  Aucune vérification d'identité pour ce filtre.
                </td>
              </tr>
            ) : (
              rows.map((row) => (
                <tr>
                  <td>
                    <a href={`/admin/kyc/${row.id}`}>{row.fullName}</a>
                  </td>
                  <td>{row.userEmail ?? "—"}</td>
                  <td>
                    {kycIdTypeLabel(row.idType)} · {row.idNumber}
                  </td>
                  <td>{formatDateTime(row.submittedAt)}</td>
                  <td>
                    <StatusBadge status={row.status} />
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </Layout>
  );
}

export type AdminKycDetail = KycSubmissionView & {
  userEmail?: string | null;
};

export type AdminKycDetailPageProps = {
  user: AuthUser;
  demoMode: boolean;
  csrfToken: string;
  detail: AdminKycDetail;
};

export function AdminKycDetailPage({ user, demoMode, csrfToken, detail }: AdminKycDetailPageProps) {
  return (
    <Layout title="Dossier de vérification" user={user} demoMode={demoMode}>
      <p>
        <a href="/admin/kyc">← Retour aux vérifications</a>
      </p>
      <h1>Dossier de vérification</h1>
      <section class="card" aria-labelledby="kyc-detail-title">
        <div class="status-heading">
          <h2 id="kyc-detail-title">{detail.fullName}</h2>
          <StatusBadge status={detail.status} />
        </div>
        <dl class="details">
          <dt>Nom complet</dt>
          <dd>{detail.fullName}</dd>
          <dt>Compte</dt>
          <dd>{detail.userEmail ?? detail.userId}</dd>
          <dt>Type de pièce</dt>
          <dd>{kycIdTypeLabel(detail.idType)}</dd>
          <dt>Numéro de la pièce</dt>
          <dd>{detail.idNumber}</dd>
          <dt>Soumise le</dt>
          <dd>{formatDateTime(detail.submittedAt)}</dd>
          <dt>Statut</dt>
          <dd>{kycStatusLabel(detail.status)}</dd>
        </dl>
        <p>
          <a href={`/api/v1/admin/kyc/${detail.id}/document`}>Télécharger le document</a>
        </p>
        {detail.rejectionReason === null ? null : (
          <div class="reason">
            <h3>Motif du refus</h3>
            <p>{detail.rejectionReason}</p>
          </div>
        )}
      </section>
      {detail.status === "PENDING" ? (
        <section class="card" aria-labelledby="kyc-review-title">
          <h2 id="kyc-review-title">Décision</h2>
          <form method="post" action={`/admin/kyc/${detail.id}/approuver`} class="actions">
            <input type="hidden" name="csrf_token" value={csrfToken} />
            <button class="button" type="submit">
              Approuver
            </button>
          </form>
          <form method="post" action={`/admin/kyc/${detail.id}/rejeter`} class="stack">
            <input type="hidden" name="csrf_token" value={csrfToken} />
            <div class="field">
              <label for="reason">Motif du refus</label>
              <textarea id="reason" name="reason" rows={4} required></textarea>
            </div>
            <button class="button button-danger" type="submit">
              Refuser
            </button>
          </form>
        </section>
      ) : null}
    </Layout>
  );
}
