import type { AuthUser } from "../services/auth.service.js";
import type { KycIdType, KycOwnerStatus } from "../services/kyc.service.js";
import { Alert, Button, SelectField, StatusBadge, TextField } from "./components.js";
import { formatDateTime } from "./format.js";
import { Layout, type NavCounts, type WalletPill } from "./layout.js";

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
  walletPill?: WalletPill | undefined;
  navCounts?: NavCounts | undefined;
  currentPath?: string | undefined;
};

export function KycStatusPage({
  walletPill,
  navCounts,
  currentPath,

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
    <Layout
      title="Vérification d'identité"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>Vérification d'identité</h1>
      <p class="lede">
        La vérification d'identité est obligatoire pour acheter, vendre et utiliser votre
        portefeuille.
      </p>
      {error === null ? null : <Alert kind="error">{error}</Alert>}
      <section class="card sk-card status-panel" aria-labelledby="kyc-status-title">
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
    <section class="card sk-card" aria-labelledby="kyc-form-title">
      <h2 id="kyc-form-title">Envoyer une pièce d'identité</h2>
      <form method="post" action="/kyc" enctype="multipart/form-data" class="stack">
        <input type="hidden" name="csrf_token" value={csrfToken} />
        <TextField
          id="full_name"
          label="Nom complet"
          name="full_name"
          autocomplete="name"
          value={values.fullName}
          required
        />
        <SelectField id="id_type" label="Type de pièce" name="id_type" required>
          <option value="CIN" selected={values.idType === "CIN"}>
            CIN
          </option>
          <option value="PASSPORT" selected={values.idType === "PASSPORT"}>
            Passeport
          </option>
        </SelectField>
        <TextField
          id="id_number"
          label="Numéro de la pièce"
          name="id_number"
          value={values.idNumber}
          required
        />
        <div class="field">
          <label for="document">Document</label>
          <input
            id="document"
            name="document"
            type="file"
            accept="image/jpeg,image/png,application/pdf"
            data-preview="document-preview"
            required
          />
          <img id="document-preview" class="field-preview" alt="" hidden />
          <p class="help">Formats acceptés : JPEG, PNG ou PDF, 10 Mo maximum.</p>
        </div>
        <Button>Envoyer ma vérification</Button>
      </form>
    </section>
  );
}
