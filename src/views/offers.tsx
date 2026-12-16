import { FEE_AM } from "../domain/fees.js";
import { formatAm, fromMinor } from "../domain/money.js";
import type { OfferStatusLabel } from "../domain/offer.js";
import type { AuthUser } from "../services/auth.service.js";
import type { ListingDetail } from "../services/listing.service.js";
import type { OfferDetail, OfferListItem } from "../services/offer.service.js";
import { Alert, Badge, EmptyState, Eyebrow, SelectField } from "./components.js";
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

const OFFER_STATUS_LABELS: Record<OfferStatusLabel, string> = {
  pending: "En attente",
  withdrawn: "Retirée",
  rejected: "Refusée",
  countered: "Contre-offerte",
  accepted: "Acceptée",
  expired: "Expirée",
  cancelled: "Annulée",
};

const OFFER_STATUS_BADGE_CLASSES: Record<OfferStatusLabel, string> = {
  pending: "badge-pending",
  withdrawn: "badge-neutral",
  rejected: "badge-rejected",
  countered: "badge-countered",
  accepted: "badge-approved",
  expired: "badge-neutral",
  cancelled: "badge-neutral",
};

export function OfferStatusBadge({ status }: { status: OfferStatusLabel }) {
  return <Badge tone={OFFER_STATUS_BADGE_CLASSES[status]}>{OFFER_STATUS_LABELS[status]}</Badge>;
}

const OFFER_STATUS_OPTIONS = Object.keys(OFFER_STATUS_LABELS) as OfferStatusLabel[];

/**
 * GET status filter shared by the buyer and seller offer lists. The query
 * parameter is named `status` (the `statut` key stays reserved for the
 * page flash messages). Option labels reuse the French badge labels and
 * are carried by the `label` attribute (browse-page precedent) so status
 * badge text remains unique on the page.
 */
function OfferStatusFilterForm({
  action,
  selectId,
  selectedStatus,
}: {
  action: string;
  selectId: string;
  selectedStatus: OfferStatusLabel | "";
}) {
  return (
    <form method="get" action={action} class="filter-panel">
      <div class="filter-grid">
        <SelectField id={selectId} label="Statut de l'offre" name="status">
          <option value="" selected={selectedStatus === ""}>
            Tous les statuts
          </option>
          {OFFER_STATUS_OPTIONS.map((status) => (
            <option
              value={status}
              label={OFFER_STATUS_LABELS[status]}
              selected={selectedStatus === status}
            />
          ))}
        </SelectField>
        <div class="filter-submit">
          <button class="sk-btn sk-btn--primary" type="submit">
            Filtrer
          </button>
        </div>
      </div>
    </form>
  );
}

export function OfferKycNoticePage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
  title,
}: CommonPageProps & { title: string }) {
  return (
    <Layout
      title={title}
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>{title}</h1>
      <section class="card sk-card">
        <Alert kind="info">
          La vérification d'identité est requise pour envoyer une offre, acheter ou répondre aux
          offres.
        </Alert>
        <p>Complétez votre vérification pour accéder à cette page.</p>
        <p>
          <a class="sk-btn sk-btn--primary" href="/kyc">
            Vérifier mon identité
          </a>
        </p>
      </section>
    </Layout>
  );
}

export type OfferPreview = {
  minimumAm: number;
  shippingAm: number;
  feeAm: number;
  holdAm: number;
  totalAm: number;
  savingsAm: number;
};

type OfferFormPageProps = CommonPageProps & {
  listing: ListingDetail;
  amountInput: string;
  preview: OfferPreview;
  csrfToken: string;
  idempotencyKey: string;
  errorMessage: string | null;
};

export function OfferFormPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  listing,
  amountInput,
  preview,
  csrfToken,
  idempotencyKey,
  errorMessage,
}: OfferFormPageProps) {
  return (
    <Layout
      title="Faire une offre"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>Faire une offre</h1>
      <p class="lede">
        Proposez votre prix pour « {listing.title} ». L'offre est valable 48 heures.
      </p>
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      <section class="card sk-card offer-form-card">
        <form
          method="post"
          action={`/annonces/${listing.id}/offrir`}
          class="stack"
          data-shipping-minor={preview.shippingAm}
          data-ask-minor={listing.ask_am}
        >
          <input type="hidden" name="csrf_token" value={csrfToken} />
          <input type="hidden" name="idempotency_key" value={idempotencyKey} />
          <div class="field">
            <label for="offer-amount">Montant de l'offre (AM)</label>
            <div class="sk-input-wrap">
              <input
                class="sk-input sk-input--unit"
                id="offer-amount"
                name="amount_am"
                type="text"
                inputmode="decimal"
                autocomplete="off"
                value={amountInput}
                required
              />
              <span class="sk-unit-tag">AM</span>
            </div>
          </div>
          <dl class="price-list">
            <div class="price-row">
              <dt>Offre minimum</dt>
              <dd>{formatAm(fromMinor(preview.minimumAm))}</dd>
            </div>
            <div class="price-row">
              <dt>Frais de livraison</dt>
              <dd>
                {preview.shippingAm === 0 ? "Gratuite" : formatAm(fromMinor(preview.shippingAm))}
              </dd>
            </div>
            <div class="price-row">
              <dt>Frais de service</dt>
              <dd>{formatAm(fromMinor(preview.feeAm))}</dd>
            </div>
            <div class="price-row">
              <dt>Retenue</dt>
              <dd data-offer-hold>{formatAm(fromMinor(preview.holdAm))}</dd>
            </div>
            <div class="price-row">
              <dt>Total si acceptée</dt>
              <dd data-offer-total>{formatAm(fromMinor(preview.totalAm))}</dd>
            </div>
            <div class="price-row">
              <dt>Économie par rapport à l'achat immédiat</dt>
              <dd data-offer-savings>{formatAm(fromMinor(preview.savingsAm))}</dd>
            </div>
          </dl>
          <p class="help">
            La retenue est bloquée sur votre portefeuille jusqu'à la réponse du vendeur, le retrait
            de l'offre ou son expiration.
          </p>
          <button class="sk-btn sk-btn--primary" type="submit">
            Envoyer l'offre
          </button>
        </form>
      </section>
    </Layout>
  );
}

type BuyNowPageProps = CommonPageProps & {
  listing: ListingDetail;
  totalAm: number;
  csrfToken: string;
  idempotencyKey: string;
  errorMessage: string | null;
};

export function BuyNowPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  listing,
  totalAm,
  csrfToken,
  idempotencyKey,
  errorMessage,
}: BuyNowPageProps) {
  return (
    <Layout
      title="Acheter maintenant"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>Acheter maintenant</h1>
      <p class="lede">Vérifiez le montant avant de confirmer l'achat de « {listing.title} ».</p>
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      <section class="card sk-card offer-form-card">
        <dl class="price-list">
          <div class="price-row">
            <dt>Prix demandé</dt>
            <dd>{formatAm(fromMinor(listing.ask_am))}</dd>
          </div>
          <div class="price-row">
            <dt>Frais de livraison</dt>
            <dd>
              {listing.shipping_am === 0 ? "Gratuite" : formatAm(fromMinor(listing.shipping_am))}
            </dd>
          </div>
          <div class="price-row">
            <dt>Frais de service</dt>
            <dd>{formatAm(fromMinor(FEE_AM.buyNow))}</dd>
          </div>
          <div class="price-row">
            <dt>Total</dt>
            <dd>{formatAm(fromMinor(totalAm))}</dd>
          </div>
        </dl>
        <form method="post" action={`/annonces/${listing.id}/acheter`} class="stack">
          <input type="hidden" name="csrf_token" value={csrfToken} />
          <input type="hidden" name="idempotency_key" value={idempotencyKey} />
          <p class="help">
            L'achat ferme immédiatement l'annonce et place le montant sous séquestre pour le
            vendeur.
          </p>
          <button class="sk-btn sk-btn--primary" type="submit">
            Confirmer l'achat
          </button>
        </form>
      </section>
    </Layout>
  );
}

export type BuyerOfferRow = {
  offer: OfferListItem;
  href: string;
};

export function BuyerOffersPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
  rows,
  selectedStatus,
  flashMessage,
  errorMessage,
}: CommonPageProps & {
  rows: BuyerOfferRow[];
  selectedStatus: OfferStatusLabel | "";
  flashMessage: string | null;
  errorMessage: string | null;
}) {
  return (
    <Layout
      title="Mes offres"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <Eyebrow>Négociation</Eyebrow>
      <h1>Mes offres</h1>
      <p class="lede">Suivez vos offres et répondez aux contre-offres des vendeurs.</p>
      {flashMessage === null ? null : <Alert kind="success">{flashMessage}</Alert>}
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      <OfferStatusFilterForm
        action="/offres"
        selectId="buyer-offer-status"
        selectedStatus={selectedStatus}
      />
      {rows.length === 0 ? (
        <EmptyState>Aucune offre pour le moment.</EmptyState>
      ) : (
        <ul class="offer-list">
          {rows.map(({ offer, href }) => (
            <li class="offer-card sk-card">
              <div class="offer-card-header">
                <h2 class="offer-card-title">
                  <a href={href}>{offer.listing_title}</a>
                </h2>
                <OfferStatusBadge status={offer.status} />
              </div>
              <p class="offer-card-meta">
                Offre de {formatAm(fromMinor(offer.amount_am))} · Retenue de{" "}
                {formatAm(fromMinor(offer.hold_am))}
              </p>
            </li>
          ))}
        </ul>
      )}
    </Layout>
  );
}

export type SellerOfferRow = {
  offer: OfferListItem;
  actionKey: string;
};

export function SellerOffersPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  rows,
  selectedStatus,
  csrfToken,
  flashMessage,
  errorMessage,
}: CommonPageProps & {
  rows: SellerOfferRow[];
  selectedStatus: OfferStatusLabel | "";
  csrfToken: string;
  flashMessage: string | null;
  errorMessage: string | null;
}) {
  return (
    <Layout
      title="Offres reçues"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <Eyebrow>Négociation</Eyebrow>
      <h1>Offres reçues</h1>
      <p class="lede">Acceptez, refusez ou contre-proposez les offres reçues sur vos annonces.</p>
      {flashMessage === null ? null : <Alert kind="success">{flashMessage}</Alert>}
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      <OfferStatusFilterForm
        action="/vendre/offres"
        selectId="seller-offer-status"
        selectedStatus={selectedStatus}
      />
      {rows.length === 0 ? (
        <EmptyState>Aucune offre reçue pour le moment.</EmptyState>
      ) : (
        <ul class="offer-list">
          {rows.map(({ offer, actionKey }) => {
            const counterPending = offer.kind === "seller_counter" && offer.status === "pending";
            const badge = counterPending ? (
              <span class="badge badge-pending">Contre-offre en attente</span>
            ) : (
              <OfferStatusBadge status={offer.status} />
            );
            const meta = (
              <p class="offer-card-meta">
                {offer.kind === "seller_counter" ? "Contre-offre" : "Offre"} de{" "}
                {formatAm(fromMinor(offer.amount_am))} · Retenue de{" "}
                {formatAm(fromMinor(offer.hold_am))}
              </p>
            );

            if (offer.kind === "buyer_offer" && offer.status === "pending") {
              return (
                <li class="offer-card sk-card">
                  <form method="post" action={`/vendre/offres/${offer.id}/accepter`}>
                    <article class="offer-card-body">
                      <div class="offer-card-header">
                        <h2 class="offer-card-title">
                          <a href={`/offres/${offer.id}`}>{offer.listing_title}</a>
                        </h2>
                        {badge}
                      </div>
                      {meta}
                      <div class="offer-card-actions">
                        <input type="hidden" name="csrf_token" value={csrfToken} />
                        <input type="hidden" name="idempotency_key" value={actionKey} />
                        <button class="sk-btn sk-btn--primary sk-btn--sm" type="submit">
                          Accepter l'offre
                        </button>
                        <button
                          class="sk-btn sk-btn--secondary sk-btn--sm"
                          type="submit"
                          formaction={`/vendre/offres/${offer.id}/refuser`}
                        >
                          Refuser l'offre
                        </button>
                      </div>
                    </article>
                  </form>
                  <div class="offer-card-actions">
                    <a
                      class="sk-btn sk-btn--secondary sk-btn--sm"
                      href={`/vendre/offres/${offer.id}/contre`}
                    >
                      Faire une contre-offre
                    </a>
                  </div>
                </li>
              );
            }

            return (
              <li class="offer-card sk-card">
                <div class="offer-card-header">
                  <h2 class="offer-card-title">
                    <a href={`/offres/${offer.id}`}>{offer.listing_title}</a>
                  </h2>
                  {badge}
                </div>
                {meta}
              </li>
            );
          })}
        </ul>
      )}
    </Layout>
  );
}

type CounterOfferPageProps = CommonPageProps & {
  offer: OfferDetail;
  askingAm: number;
  amountInput: string;
  csrfToken: string;
  idempotencyKey: string;
  errorMessage: string | null;
};

export function CounterOfferPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  offer,
  askingAm,
  amountInput,
  csrfToken,
  idempotencyKey,
  errorMessage,
}: CounterOfferPageProps) {
  return (
    <Layout
      title="Contre-offre"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>Contre-offre</h1>
      <p class="lede">Proposez un nouveau prix à l'acheteur pour « {offer.listing_title} ».</p>
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      <section class="card sk-card offer-form-card">
        <dl class="price-list">
          <div class="price-row">
            <dt>Offre initiale</dt>
            <dd>{formatAm(fromMinor(offer.amount_am))}</dd>
          </div>
          <div class="price-row">
            <dt>Prix demandé actuel</dt>
            <dd>{formatAm(fromMinor(askingAm))}</dd>
          </div>
        </dl>
        <form method="post" action={`/vendre/offres/${offer.id}/contre`} class="stack">
          <input type="hidden" name="csrf_token" value={csrfToken} />
          <input type="hidden" name="idempotency_key" value={idempotencyKey} />
          <div class="field">
            <label for="counter-amount">Montant de la contre-offre (AM)</label>
            <div class="sk-input-wrap">
              <input
                class="sk-input sk-input--unit"
                id="counter-amount"
                name="amount_am"
                type="text"
                inputmode="decimal"
                autocomplete="off"
                value={amountInput}
                required
              />
              <span class="sk-unit-tag">AM</span>
            </div>
            <p class="help">
              Le montant doit être supérieur à l'offre initiale et inférieur ou égal au prix demandé
              actuel. Aucun nouveau frais n'est facturé.
            </p>
          </div>
          <button class="sk-btn sk-btn--primary" type="submit">
            Envoyer la contre-offre
          </button>
        </form>
      </section>
    </Layout>
  );
}

type CounterResponsePageProps = CommonPageProps & {
  offer: OfferDetail;
  originalAmountAm: number;
  csrfToken: string;
  acceptKey: string;
  rejectKey: string;
  errorMessage: string | null;
};

export function CounterResponsePage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  offer,
  originalAmountAm,
  csrfToken,
  acceptKey,
  rejectKey,
  errorMessage,
}: CounterResponsePageProps) {
  return (
    <Layout
      title="Répondre à la contre-offre"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>Répondre à la contre-offre</h1>
      <p class="lede">{offer.listing_title}</p>
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      <section class="card sk-card offer-form-card">
        <dl class="price-list">
          <div class="price-row">
            <dt>Offre initiale</dt>
            <dd>{formatAm(fromMinor(originalAmountAm))}</dd>
          </div>
          <div class="price-row">
            <dt>Contre-offre</dt>
            <dd>{formatAm(fromMinor(offer.amount_am))}</dd>
          </div>
        </dl>
        <div class="actions">
          <form method="post" action={`/offres/${offer.id}/accepter`} class="inline-form">
            <input type="hidden" name="csrf_token" value={csrfToken} />
            <input type="hidden" name="idempotency_key" value={acceptKey} />
            <button class="sk-btn sk-btn--primary" type="submit">
              Accepter la contre-offre
            </button>
          </form>
          <form method="post" action={`/offres/${offer.id}/refuser`} class="inline-form">
            <input type="hidden" name="csrf_token" value={csrfToken} />
            <input type="hidden" name="idempotency_key" value={rejectKey} />
            <button class="sk-btn sk-btn--secondary" type="submit">
              Refuser la contre-offre
            </button>
          </form>
        </div>
      </section>
    </Layout>
  );
}

type OfferDetailPageProps = CommonPageProps & {
  offer: OfferDetail;
  isBuyer: boolean;
  csrfToken: string;
  withdrawKey: string;
  errorMessage: string | null;
};

export function OfferDetailPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  offer,
  isBuyer,
  csrfToken,
  withdrawKey,
  errorMessage,
}: OfferDetailPageProps) {
  return (
    <Layout
      title="Détail de l'offre"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>Détail de l'offre</h1>
      <p class="lede">{offer.listing_title}</p>
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      <section class="card sk-card offer-form-card">
        <div class="offer-card-header">
          <h2 class="offer-card-title">
            <a href={`/annonces/${offer.listing_id}`}>{offer.listing_title}</a>
          </h2>
          <OfferStatusBadge status={offer.status} />
        </div>
        <dl class="price-list">
          <div class="price-row">
            <dt>Montant de l'offre</dt>
            <dd>{formatAm(fromMinor(offer.amount_am))}</dd>
          </div>
          <div class="price-row">
            <dt>Frais de livraison</dt>
            <dd>{formatAm(fromMinor(offer.shipping_am))}</dd>
          </div>
          <div class="price-row">
            <dt>Frais de service</dt>
            <dd>{formatAm(fromMinor(offer.fee_am))}</dd>
          </div>
          <div class="price-row">
            <dt>Retenue</dt>
            <dd>{formatAm(fromMinor(offer.hold_am))}</dd>
          </div>
          <div class="price-row">
            <dt>Expiration</dt>
            <dd>{formatDateTime(offer.expires_at)}</dd>
          </div>
        </dl>
        {isBuyer && offer.kind === "buyer_offer" && offer.status === "pending" ? (
          <form method="post" action={`/offres/${offer.id}/retirer`}>
            <input type="hidden" name="csrf_token" value={csrfToken} />
            <input type="hidden" name="idempotency_key" value={withdrawKey} />
            <button class="sk-btn sk-btn--danger" type="submit">
              Retirer l'offre
            </button>
          </form>
        ) : null}
        {offer.kind === "buyer_offer" &&
        offer.status === "countered" &&
        offer.counter_offer_id !== null ? (
          <p>
            <a class="sk-btn sk-btn--secondary" href={`/offres/${offer.counter_offer_id}`}>
              Voir la contre-offre
            </a>
          </p>
        ) : null}
      </section>
    </Layout>
  );
}
