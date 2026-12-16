import { formatAm, fromMinor } from "../domain/money.js";
import type { AuthUser } from "../services/auth.service.js";
import type { DisputeDto } from "../services/dispute.service.js";
import type { OrderDetail } from "../services/order.service.js";
import { Alert, Badge, Button, SelectField, TextareaField } from "./components.js";
import { formatDateTime } from "./format.js";
import { Layout, type NavCounts, type WalletPill } from "./layout.js";

type CommonPageProps = {
  user: AuthUser;
  demoMode: boolean;
  demoNow?: number | undefined;
  csrfToken?: string | undefined;
  walletPill?: WalletPill | undefined;
  navCounts?: NavCounts | undefined;
  currentPath?: string | undefined;
};

const DISPUTE_REASON_LABELS: Record<string, string> = {
  NOT_AS_DESCRIBED: "Non conforme à la description",
  DAMAGED: "Colis endommagé",
  NOT_RECEIVED: "Non reçu",
  OTHER: "Autre",
};

const DISPUTE_STATUS_LABELS: Record<string, string> = {
  open: "Ouvert",
  resolved_refund: "Remboursé",
  resolved_release: "Versé au vendeur",
  resolved_split: "Partagé",
};

const DISPUTE_STATUS_BADGE_CLASSES: Record<string, string> = {
  open: "badge-order-disputed",
  resolved_refund: "badge-order-refunded",
  resolved_release: "badge-order-released",
  resolved_split: "badge-order-split",
};

export function disputeReasonLabel(reason: string): string {
  return DISPUTE_REASON_LABELS[reason] ?? reason;
}

export function disputeStatusLabel(status: string): string {
  return DISPUTE_STATUS_LABELS[status] ?? status;
}

export function DisputeStatusBadge({ status }: { status: string }) {
  return (
    <Badge tone={DISPUTE_STATUS_BADGE_CLASSES[status] ?? "badge-neutral"}>
      {disputeStatusLabel(status)}
    </Badge>
  );
}

export function formatRating(rating: number): string {
  return `${rating.toFixed(1).replace(".", ",")} / 5`;
}

type OpenDisputePageProps = CommonPageProps & {
  order: OrderDetail;
  csrfToken: string;
  idempotencyKey: string;
  reasonValue: string;
  descriptionValue: string;
  errorMessage: string | null;
};

export function OpenDisputePage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  order,
  csrfToken,
  idempotencyKey,
  reasonValue,
  descriptionValue,
  errorMessage,
}: OpenDisputePageProps) {
  return (
    <Layout
      title="Ouvrir un litige"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>Ouvrir un litige</h1>
      <p class="lede">
        Après la livraison, vous disposez d'une fenêtre de 7 jours pour signaler un problème.
        Décrivez précisément le motif pour permettre à l'administration de statuer.
      </p>
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      <section class="card sk-card">
        <p class="muted">
          Commande : <a href={`/commandes/${order.id}`}>{order.listing_title}</a>
        </p>
        {order.dispute_window_ends_at === null ? null : (
          <dl class="details">
            <div class="price-row">
              <dt>Litige possible jusqu'au</dt>
              <dd>{formatDateTime(order.dispute_window_ends_at)}</dd>
            </div>
          </dl>
        )}
        <form method="post" action={`/commandes/${order.id}/litige`} class="stack">
          <input type="hidden" name="csrf_token" value={csrfToken} />
          <input type="hidden" name="idempotency_key" value={idempotencyKey} />
          <SelectField id="dispute-reason" label="Motif" name="reason" required>
            <option value="NOT_AS_DESCRIBED" selected={reasonValue === "NOT_AS_DESCRIBED"}>
              Non conforme à la description
            </option>
            <option value="DAMAGED" selected={reasonValue === "DAMAGED"}>
              Colis endommagé
            </option>
            <option value="NOT_RECEIVED" selected={reasonValue === "NOT_RECEIVED"}>
              Non reçu
            </option>
            <option value="OTHER" selected={reasonValue === "OTHER"}>
              Autre
            </option>
          </SelectField>
          <TextareaField
            id="dispute-description"
            label="Description"
            name="description"
            rows={4}
            minLength={10}
            maxLength={2000}
            required
            hint="10 à 2 000 caractères."
          >
            {descriptionValue}
          </TextareaField>
          <button class="sk-btn sk-btn--primary" type="submit">
            Ouvrir le litige
          </button>
        </form>
      </section>
    </Layout>
  );
}

type DisputePageProps = CommonPageProps & {
  dispute: DisputeDto;
  canResolve: boolean;
  csrfToken: string;
  idempotencyKey: string;
  flashMessage: string | null;
  errorMessage?: string | null | undefined;
  resolutionValue?: string | undefined;
  noteValue?: string | undefined;
};

export function DisputePage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  dispute,
  canResolve,
  csrfToken,
  idempotencyKey,
  flashMessage,
  errorMessage = null,
  resolutionValue,
  noteValue,
}: DisputePageProps) {
  const hasResolution = dispute.resolution !== null || dispute.resolution_note !== null;

  return (
    <Layout
      title="Litige"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>Litige</h1>
      {flashMessage === null ? null : <Alert kind="success">{flashMessage}</Alert>}
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      <section class="card sk-card">
        <div class="status-heading">
          <h2 class="order-card-title">{dispute.order.listing_title}</h2>
          <DisputeStatusBadge status={dispute.status} />
        </div>
        <p class="muted">
          Commande du {formatDateTime(dispute.order.created_at)} ·{" "}
          {formatAm(fromMinor(dispute.order.total_am))}
        </p>
        <p>
          <a class="sk-btn sk-btn--secondary" href={`/commandes/${dispute.order.id}`}>
            Voir la commande
          </a>
        </p>
      </section>
      <section class="card sk-card">
        <h2>Motif et description</h2>
        <dl class="details">
          <dt>Motif</dt>
          <dd>{disputeReasonLabel(dispute.reason)}</dd>
          <dt>Description</dt>
          <dd>{dispute.description}</dd>
          <dt>Ouvert le</dt>
          <dd>{formatDateTime(dispute.opened_at)}</dd>
        </dl>
      </section>
      {hasResolution ? (
        <section class="card sk-card">
          <h2>Résolution</h2>
          <dl class="details">
            <dt>Statut</dt>
            <dd>
              <DisputeStatusBadge status={dispute.status} />
            </dd>
            {dispute.resolution_note === null ? null : (
              <>
                <dt>Note de résolution</dt>
                <dd>{dispute.resolution_note}</dd>
              </>
            )}
            {dispute.resolved_by_name === null ? null : (
              <>
                <dt>Résolu par</dt>
                <dd>{dispute.resolved_by_name}</dd>
              </>
            )}
            {dispute.resolved_at === null ? null : (
              <>
                <dt>Résolu le</dt>
                <dd>{formatDateTime(dispute.resolved_at)}</dd>
              </>
            )}
          </dl>
        </section>
      ) : null}
      {canResolve ? (
        <section class="card sk-card">
          <h2>Résoudre le litige</h2>
          <form method="post" action={`/litiges/${dispute.id}/resoudre`} class="stack">
            <input type="hidden" name="csrf_token" value={csrfToken} />
            <input type="hidden" name="idempotency_key" value={idempotencyKey} />
            <SelectField id="dispute-resolution" label="Décision" name="resolution" required>
              <option value="remboursement" selected={resolutionValue === "remboursement"}>
                Remboursement
              </option>
              <option value="versement" selected={resolutionValue === "versement"}>
                Versement au vendeur
              </option>
              <option value="partage" selected={resolutionValue === "partage"}>
                Partage
              </option>
            </SelectField>
            <TextareaField
              id="dispute-note"
              label="Note"
              name="note"
              rows={3}
              minLength={1}
              maxLength={500}
              required
              hint="1 à 500 caractères."
            >
              {noteValue ?? ""}
            </TextareaField>
            <button class="sk-btn sk-btn--primary" type="submit">
              Résoudre le litige
            </button>
          </form>
        </section>
      ) : null}
    </Layout>
  );
}

type ReviewPageProps = CommonPageProps & {
  order: OrderDetail;
  sellerRating: number | null;
  csrfToken: string;
  idempotencyKey: string;
  ratingValue: string;
  commentValue: string;
  errorMessage: string | null;
};

export function ReviewPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  order,
  sellerRating,
  csrfToken,
  idempotencyKey,
  ratingValue,
  commentValue,
  errorMessage,
}: ReviewPageProps) {
  return (
    <Layout
      title="Laisser un avis"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>Laisser un avis</h1>
      <p class="muted">
        Note actuelle :{" "}
        {sellerRating === null ? "aucun avis pour le moment" : formatRating(sellerRating)}
      </p>
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      <section class="card sk-card">
        <p class="muted">
          Commande : <a href={`/commandes/${order.id}`}>{order.listing_title}</a> · Vendeur :{" "}
          {order.seller.name}
        </p>
        <form method="post" action={`/commandes/${order.id}/avis`} class="stack">
          <input type="hidden" name="csrf_token" value={csrfToken} />
          <input type="hidden" name="idempotency_key" value={idempotencyKey} />
          <SelectField id="review-rating" label="Note" name="rating" required>
            {[1, 2, 3, 4, 5].map((rating) => (
              <option value={String(rating)} selected={ratingValue === String(rating)}>
                {rating === 1 ? "1 étoile" : `${rating} étoiles`}
              </option>
            ))}
          </SelectField>
          <TextareaField
            id="review-comment"
            label="Commentaire (facultatif)"
            name="comment"
            rows={4}
            maxLength={500}
            hint="500 caractères maximum."
          >
            {commentValue}
          </TextareaField>
          <Button>Publier l'avis</Button>
        </form>
      </section>
    </Layout>
  );
}
