import type { AuthUser } from "../services/auth.service.js";
import type { KycIdType, KycOwnerStatus } from "../services/kyc.service.js";
import { Alert, StatusBadge } from "./components.js";
import { formatDateTime } from "./format.js";
import { Layout } from "./layout.js";

export type KycFormValues = {
  fullName: string;
  idType: KycIdType;
  idNumber: string;
};

export type KycStatusPageProps = {
  user: AuthUser;
  demoMode: boolean;
  demoNow?: number | undefined;
  csrfToken: string;
  ownerStatus: KycOwnerStatus;
  error: string | null;
  formValues: KycFormValues;
};

export function KycStatusPage({
  user,
  demoMode,
  demoNow,
  csrfToken,
  ownerStatus,
  error,
  formValues,
}: KycStatusPageProps) {
  const { status, latestSubmission } = ownerStatus;
  const canSubmit = status === "NOT_SUBMITTED" || status === "REJECTED";
  const showForm = canSubmit && user.emailVerified;

  return (
    <Layout title="Vérification d'identité" user={user} demoMode={demoMode} demoNow={demoNow}>
      <h1>Vérification d'identité</h1>
      <p class="lede">
        La vérification d'identité est obligatoire pour acheter, vendre et utiliser votre
        portefeuille.
      </p>
      {error === null ? null : <Alert kind="error">{error}</Alert>}
      <section class="card status-panel" aria-labelledby="kyc-status-title">
        <div class="status-heading">
          <h2 id="kyc-status-title">Statut de la vérification</h2>
          <StatusBadge status={status} />
        </div>
        {status === "NOT_SUBMITTED" ? (
          <p>Vous n'avez pas encore envoyé de pièce d'identité.</p>
        ) : null}
        {status === "PENDING" && latestSubmission !== null ? (
          <p>
            Votre demande est en attente de validation. Elle a été soumise le{" "}
            {formatDateTime(latestSubmission.submittedAt)}.
          </p>
        ) : null}
        {status === "APPROVED" ? <p>Votre identité a été approuvée.</p> : null}
        {status === "REJECTED" ? (
          <>
            <p>Votre demande a été refusée. Vous pouvez envoyer une nouvelle pièce.</p>
            {latestSubmission?.rejectionReason === null ||
            latestSubmission?.rejectionReason === undefined ? null : (
              <div class="reason">
                <h3>Motif du refus</h3>
                <p>{latestSubmission.rejectionReason}</p>
              </div>
            )}
          </>
        ) : null}
      </section>
      {user.emailVerified ? null : (
        <Alert kind="info">
          Veuillez vérifier votre adresse e-mail avant d'envoyer votre vérification d'identité.
        </Alert>
      )}
      {showForm ? <KycForm csrfToken={csrfToken} values={formValues} /> : null}
    </Layout>
  );
}

function KycForm({ csrfToken, values }: { csrfToken: string; values: KycFormValues }) {
  return (
    <section class="card" aria-labelledby="kyc-form-title">
      <h2 id="kyc-form-title">Envoyer une pièce d'identité</h2>
      <form method="post" action="/kyc" enctype="multipart/form-data" class="stack">
        <input type="hidden" name="csrf_token" value={csrfToken} />
        <div class="field">
          <label for="full_name">Nom complet</label>
          <input
            id="full_name"
            name="full_name"
            type="text"
            autocomplete="name"
            value={values.fullName}
            required
          />
        </div>
        <div class="field">
          <label for="id_type">Type de pièce</label>
          <select id="id_type" name="id_type" required>
            <option value="CIN" selected={values.idType === "CIN"}>
              CIN
            </option>
            <option value="PASSPORT" selected={values.idType === "PASSPORT"}>
              Passeport
            </option>
          </select>
        </div>
        <div class="field">
          <label for="id_number">Numéro de la pièce</label>
          <input id="id_number" name="id_number" type="text" value={values.idNumber} required />
        </div>
        <div class="field">
          <label for="document">Document</label>
          <input
            id="document"
            name="document"
            type="file"
            accept="image/jpeg,image/png,application/pdf"
            required
          />
          <p class="help">Formats acceptés : JPEG, PNG ou PDF, 10 Mo maximum.</p>
        </div>
        <button class="button" type="submit">
          Envoyer ma vérification
        </button>
      </form>
    </section>
  );
}
