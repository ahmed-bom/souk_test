import { FEE_AM } from "../domain/fees.js";
import { LISTING_CITIES, LISTING_CONDITIONS, LISTING_DURATIONS } from "../domain/listing.js";
import { formatAm, fromMinor } from "../domain/money.js";
import type { AuthUser } from "../services/auth.service.js";
import type { Category } from "../services/category.service.js";
import type { ListingDetail, ListingRemovalQuote } from "../services/listing.service.js";
import { Alert, Badge, Button, StatCard, StatusBadge } from "./components.js";
import { listingConditionLabel, listingDurationLabel, listingStatusLabel } from "./format.js";
import { Layout } from "./layout.js";

export type SellerListingRow = {
  listing: ListingDetail;
  actionKey: string;
};

export type SellerDashboardStats = {
  activeCount: number;
  pausedCount: number;
  soldCount: number;
  offersReceivedCount: number;
};

export type ListingFormValues = {
  title: string;
  description: string;
  categoryId: string;
  condition: string;
  city: string;
  askAm: string;
  minOfferAm: string;
  shippingAm: string;
  priceDropEnabled: boolean;
  durationDays: number;
};

type CommonPageProps = {
  user: AuthUser;
  demoMode: boolean;
  demoNow?: number | undefined;
  csrfToken?: string | undefined;
};

export function SellerKycNoticePage({ user, demoMode, demoNow, csrfToken }: CommonPageProps) {
  return (
    <Layout title="Vendre" user={user} demoMode={demoMode} demoNow={demoNow} csrfToken={csrfToken}>
      <h1>Vendre un objet</h1>
      <section class="card">
        <Alert kind="info">
          La vérification d'identité est requise pour publier et gérer des annonces.
        </Alert>
        {user.kycStatus === "PENDING" || user.kycStatus === "REJECTED" ? (
          <p>
            Statut de la vérification : <StatusBadge status={user.kycStatus} />
          </p>
        ) : null}
        <p>Complétez votre vérification pour accéder à votre espace vendeur.</p>
        <p>
          <a class="button" href="/kyc">
            Vérifier mon identité
          </a>
        </p>
      </section>
    </Layout>
  );
}

export function SellerListingsPage({
  user,
  demoMode,
  demoNow,
  csrfToken,
  rows,
  stats,
  flashMessage,
  errorMessage,
}: CommonPageProps & {
  csrfToken: string;
  rows: SellerListingRow[];
  stats: SellerDashboardStats | null;
  flashMessage: string | null;
  errorMessage: string | null;
}) {
  return (
    <Layout
      title="Mes annonces"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
    >
      <h1>Mes annonces</h1>
      <p class="lede">Gérez vos annonces, suivez leurs offres et mettez-les en pause.</p>
      {flashMessage === null ? null : <Alert kind="success">{flashMessage}</Alert>}
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      {stats === null ? null : (
        <div class="wallet-stats home-section">
          <StatCard label="Annonces actives" value={stats.activeCount} />
          <StatCard label="Annonces en pause" value={stats.pausedCount} />
          <StatCard label="Articles vendus" value={stats.soldCount} />
          <StatCard label="Offres reçues" value={stats.offersReceivedCount} />
        </div>
      )}
      <div class="actions">
        <a class="button" href="/vendre/annonces/nouvelle">
          Publier une annonce
        </a>
        {stats === null ? null : (
          <>
            <a class="button button-secondary" href="/vendre/offres">
              Offres reçues
            </a>
            <a class="button button-secondary" href="/vendre/commandes">
              Commandes reçues
            </a>
          </>
        )}
      </div>

      <div class="table-wrap" tabindex={0}>
        <table>
          <thead>
            <tr>
              <th scope="col">Annonce</th>
              <th scope="col">Prix</th>
              <th scope="col">Statut</th>
              <th scope="col">Offres</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td class="empty-state" colspan={5}>
                  Vous n'avez pas encore d'annonce.
                </td>
              </tr>
            ) : (
              rows.map(({ listing, actionKey }) => {
                const canManage = listing.status === "ACTIVE" || listing.status === "PAUSED";
                return (
                  <tr>
                    <td>
                      <a href={`/annonces/${listing.id}`}>{listing.title}</a>
                      <p class="muted listing-table-city">{listing.city}</p>
                    </td>
                    <td class="transaction-amount">{formatAm(fromMinor(listing.ask_am))}</td>
                    <td>
                      <Badge tone={`badge-listing-${listing.status.toLowerCase()}`}>
                        {listingStatusLabel(listing.status)}
                      </Badge>{" "}
                    </td>
                    <td>{listing.offer_count} </td>
                    <td>
                      <div class="table-actions">
                        {canManage ? (
                          <a
                            class="button button-secondary button-compact"
                            href={`/vendre/annonces/${listing.id}/modifier`}
                          >
                            Modifier
                          </a>
                        ) : null}
                        {listing.status === "ACTIVE" ? (
                          <form
                            method="post"
                            action={`/vendre/annonces/${listing.id}/pause`}
                            class="inline-form"
                          >
                            <input type="hidden" name="csrf_token" value={csrfToken} />
                            <input type="hidden" name="idempotency_key" value={actionKey} />
                            <Button variant="secondary" compact>
                              Mettre en pause
                            </Button>
                          </form>
                        ) : null}
                        {listing.status === "PAUSED" ? (
                          <form
                            method="post"
                            action={`/vendre/annonces/${listing.id}/resume`}
                            class="inline-form"
                          >
                            <input type="hidden" name="csrf_token" value={csrfToken} />
                            <input type="hidden" name="idempotency_key" value={actionKey} />
                            <Button variant="secondary" compact>
                              Reprendre
                            </Button>
                          </form>
                        ) : null}
                        {canManage ? (
                          <a
                            class="button button-danger button-compact"
                            href={`/vendre/annonces/${listing.id}/retirer`}
                          >
                            Retirer
                          </a>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </Layout>
  );
}

function ListingFields({
  values,
  categories,
  durationDisabled,
}: {
  values: ListingFormValues;
  categories: Category[];
  durationDisabled: boolean;
}) {
  return (
    <>
      <div class="field">
        <label for="listing-title">Titre</label>
        <input
          id="listing-title"
          name="title"
          type="text"
          maxlength={120}
          value={values.title}
          required
        />
      </div>
      <div class="field">
        <label for="listing-description">Description</label>
        <textarea id="listing-description" name="description" rows={6} maxlength={5000} required>
          {values.description}
        </textarea>
      </div>
      <div class="form-grid">
        <div class="field">
          <label for="listing-category">Catégorie</label>
          <select id="listing-category" name="category_id" required>
            <option value="">Choisir une catégorie</option>
            {categories.map((category) => (
              <option value={category.id} selected={values.categoryId === category.id}>
                {category.name_fr}
              </option>
            ))}
          </select>
        </div>
        <div class="field">
          <label for="listing-condition">État</label>
          <select id="listing-condition" name="condition" required>
            <option value="">Choisir un état</option>
            {LISTING_CONDITIONS.map((condition) => (
              <option value={condition} selected={values.condition === condition}>
                {listingConditionLabel(condition)}
              </option>
            ))}
          </select>
        </div>
        <div class="field">
          <label for="listing-city">Ville</label>
          <select id="listing-city" name="city" required>
            <option value="">Choisir une ville</option>
            {LISTING_CITIES.map((city) => (
              <option value={city} selected={values.city === city}>
                {city}
              </option>
            ))}
          </select>
        </div>
        <div class="field">
          <label for="listing-ask">Prix demandé (AM)</label>
          <input
            id="listing-ask"
            name="ask_am"
            type="text"
            inputmode="decimal"
            autocomplete="off"
            value={values.askAm}
            required
          />
        </div>
        <div class="field">
          <label for="listing-min-offer">Offre minimum (AM)</label>
          <input
            id="listing-min-offer"
            name="min_offer_am"
            type="text"
            inputmode="decimal"
            autocomplete="off"
            value={values.minOfferAm}
            required
          />
        </div>
        <div class="field">
          <label for="listing-shipping">Frais de livraison (AM)</label>
          <input
            id="listing-shipping"
            name="shipping_am"
            type="text"
            inputmode="decimal"
            autocomplete="off"
            value={values.shippingAm}
            required
          />
        </div>
        <div class="field">
          <label for="listing-duration">Durée</label>
          <select
            id="listing-duration"
            name="duration_days"
            disabled={durationDisabled}
            required={!durationDisabled}
          >
            {LISTING_DURATIONS.map((days) => (
              <option value={days} selected={values.durationDays === days}>
                {listingDurationLabel(days)}
              </option>
            ))}
          </select>
          {durationDisabled ? (
            <p class="help">La durée ne peut pas être modifiée après publication.</p>
          ) : null}
        </div>
      </div>
      <div class="checkbox-field">
        <input
          id="listing-price-drop"
          name="price_drop_enabled"
          type="checkbox"
          value="true"
          checked={values.priceDropEnabled}
        />
        <label for="listing-price-drop">Activer la baisse de prix automatique</label>
      </div>
    </>
  );
}

export function SellerCreatePage({
  user,
  demoMode,
  demoNow,
  csrfToken,
  idempotencyKey,
  categories,
  values,
  errorMessage,
}: CommonPageProps & {
  csrfToken: string;
  idempotencyKey: string;
  categories: Category[];
  values: ListingFormValues;
  errorMessage: string | null;
}) {
  return (
    <Layout
      title="Publier une annonce"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
    >
      <h1>Publier une annonce</h1>
      <p class="lede">Décrivez votre objet avec précision pour inspirer confiance aux acheteurs.</p>
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      <section class="card listing-form-card">
        <form
          method="post"
          action="/vendre/annonces/nouvelle"
          enctype="multipart/form-data"
          class="stack"
        >
          <input type="hidden" name="csrf_token" value={csrfToken} />
          <input type="hidden" name="idempotency_key" value={idempotencyKey} />
          <ListingFields values={values} categories={categories} durationDisabled={false} />
          <div class="field">
            <label for="listing-images">Images</label>
            <input
              id="listing-images"
              name="images"
              type="file"
              accept="image/jpeg,image/png,image/webp"
              data-preview="listing-images-preview"
              multiple
              required
            />
            <div class="field-previews" id="listing-images-preview"></div>
            <p class="help">Ajoutez 1 à 3 photos au format JPEG, PNG ou WebP, 5 Mo maximum.</p>
          </div>
          <p class="fee-note">Frais de publication : {formatAm(fromMinor(FEE_AM.listing))}</p>
          <Button>Publier l'annonce</Button>
        </form>
      </section>
    </Layout>
  );
}

export function SellerEditPage({
  user,
  demoMode,
  demoNow,
  csrfToken,
  idempotencyKey,
  categories,
  listing,
  values,
  errorMessage,
  successMessage,
  addImageKey,
  deleteKeys,
}: CommonPageProps & {
  csrfToken: string;
  idempotencyKey: string;
  categories: Category[];
  listing: ListingDetail;
  values: ListingFormValues;
  errorMessage: string | null;
  successMessage: string | null;
  addImageKey: string;
  deleteKeys: Record<string, string>;
}) {
  const editPath = `/vendre/annonces/${listing.id}/modifier`;
  return (
    <Layout
      title="Modifier l'annonce"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
    >
      <h1>Modifier l'annonce</h1>
      <p class="lede">{listing.title}</p>
      {successMessage === null ? null : <Alert kind="success">{successMessage}</Alert>}
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      <section class="card listing-form-card">
        <form method="post" action={editPath} class="stack">
          <input type="hidden" name="csrf_token" value={csrfToken} />
          <input type="hidden" name="idempotency_key" value={idempotencyKey} />
          <ListingFields values={values} categories={categories} durationDisabled />
          <p class="fee-note">
            Frais de modification : {formatAm(fromMinor(FEE_AM.materialEdit))} pour une modification
            matérielle (prix, offre minimum, livraison, catégorie, état ou baisse de prix). Les
            changements de titre, de description et de ville sont sans frais.
          </p>
          <Button>Enregistrer les modifications</Button>
        </form>
      </section>

      <section class="card" aria-labelledby="listing-images-title">
        <h2 id="listing-images-title">Images</h2>
        <div class="image-grid">
          {listing.images.map((image, index) => {
            const disabled = listing.images.length <= 1;
            return (
              <figure class="image-tile">
                <img src={image.url} alt={`${listing.title} — vue ${index + 1}`} />
                <figcaption>Image {index + 1}</figcaption>
                <form
                  method="post"
                  action={`${editPath}/images/${image.id}/supprimer`}
                  class="inline-form"
                >
                  <input type="hidden" name="csrf_token" value={csrfToken} />
                  <input
                    type="hidden"
                    name="idempotency_key"
                    value={deleteKeys[image.id] ?? addImageKey}
                  />
                  <button
                    class="button button-secondary button-compact"
                    type="submit"
                    disabled={disabled}
                    aria-disabled={disabled ? "true" : undefined}
                  >
                    Supprimer
                  </button>
                </form>
              </figure>
            );
          })}
        </div>
        <form
          method="post"
          action={`${editPath}/images`}
          enctype="multipart/form-data"
          class="stack"
        >
          <input type="hidden" name="csrf_token" value={csrfToken} />
          <input type="hidden" name="idempotency_key" value={addImageKey} />
          <div class="field">
            <label for="listing-add-image">Ajouter une image</label>
            <input
              id="listing-add-image"
              name="image"
              type="file"
              accept="image/jpeg,image/png,image/webp"
              data-preview="listing-add-image-preview"
              required
            />
            <img id="listing-add-image-preview" class="field-preview" alt="" hidden />
          </div>
          <Button variant="secondary">Ajouter l'image</Button>
        </form>
      </section>
    </Layout>
  );
}

export function SellerRemovalPage({
  user,
  demoMode,
  demoNow,
  csrfToken,
  idempotencyKey,
  listing,
  quote,
  errorMessage,
}: CommonPageProps & {
  csrfToken: string;
  idempotencyKey: string;
  listing: ListingDetail;
  quote: ListingRemovalQuote;
  errorMessage: string | null;
}) {
  return (
    <Layout
      title="Retirer l'annonce"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
    >
      <h1>Retirer l'annonce</h1>
      <p class="lede">{listing.title}</p>
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      <section class="card">
        <p class="fee-line">Frais de retrait : {formatAm(fromMinor(quote.fee_am))}</p>
        {quote.cancelled_offer_count === 0 ? (
          <p>Aucune offre en attente ne sera annulée.</p>
        ) : (
          <p>
            {quote.cancelled_offer_count} offre
            {quote.cancelled_offer_count === 1 ? "" : "s"} en attente sera
            {quote.cancelled_offer_count === 1 ? "" : "ont"} annulée
            {quote.cancelled_offer_count === 1 ? "" : "s"} et les sommes retenues seront libérées.
          </p>
        )}
        <p>Cette action est définitive. L'annonce ne sera plus visible dans la recherche.</p>
        <form method="post" action={`/vendre/annonces/${listing.id}/retirer`} class="stack">
          <input type="hidden" name="csrf_token" value={csrfToken} />
          <input type="hidden" name="idempotency_key" value={idempotencyKey} />
          <div class="actions">
            <Button variant="danger">Confirmer le retrait</Button>
            <a class="button button-secondary" href="/vendre/annonces">
              Annuler
            </a>
          </div>
        </form>
      </section>
    </Layout>
  );
}
