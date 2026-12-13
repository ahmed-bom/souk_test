import { LISTING_CITIES } from "../domain/listing.js";
import { formatAm, fromMinor, MINOR_PER_AM } from "../domain/money.js";
import type { AuthUser } from "../services/auth.service.js";
import type { Category } from "../services/category.service.js";
import type {
  ListingDetail,
  ListingListPage,
  ListingSummary,
} from "../services/listing.service.js";
import { Alert } from "./components.js";
import { DemoAccountsPanel } from "./demo.js";
import { formatDate, listingConditionLabel } from "./format.js";
import { Layout } from "./layout.js";

export type BrowseFilters = {
  q: string;
  category: string;
  condition: string;
  city: string;
  min: string;
  max: string;
  sort: string;
};

const CONDITION_OPTIONS = [
  { value: "NEUF", label: "Neuf" },
  { value: "COMME_NEUF", label: "Comme neuf" },
  { value: "BON_ETAT", label: "Bon état" },
  { value: "USAGE", label: "Usagé" },
] as const;

const SORT_OPTIONS = [
  { value: "newest", label: "Plus récentes" },
  { value: "price_asc", label: "Prix croissant" },
  { value: "price_desc", label: "Prix décroissant" },
] as const;

type PageShellProps = {
  user: AuthUser | null;
  demoMode: boolean;
  demoNow?: number | undefined;
};

function offerCountLabel(count: number): string {
  if (count === 0) {
    return "Aucune offre";
  }
  return count === 1 ? "1 offre" : `${count} offres`;
}

function sellerRatingLabel(rating: number | null, reviewCount: number): string {
  if (rating === null || reviewCount === 0) {
    return "Aucun avis";
  }
  return `${rating.toFixed(1)} / 5 — ${reviewCount} avis`;
}

function ListingCard({ listing }: { listing: ListingSummary }) {
  return (
    <article class="listing-card">
      <a class="listing-card-link" href={`/annonces/${listing.id}`}>
        {listing.image === null ? (
          <div class="listing-image-placeholder" aria-hidden="true" />
        ) : (
          <img
            class="listing-card-image"
            src={listing.image.url}
            alt={`${listing.title} — vue 1`}
            loading="lazy"
          />
        )}
        <div class="listing-card-body">
          <h2 class="listing-card-title">{listing.title}</h2>
          <p class="listing-price">{formatAm(fromMinor(listing.ask_am))}</p>
          <p class="listing-meta">
            <span>{listingConditionLabel(listing.condition)}</span>
            <span class="listing-city">{listing.city}</span>
          </p>
        </div>
      </a>
    </article>
  );
}

export function HomePage({
  user,
  demoMode,
  demoNow,
  listings,
  csrfToken,
}: PageShellProps & { listings: ListingListPage; csrfToken?: string }) {
  return (
    <Layout title="Accueil" user={user} demoMode={demoMode} demoNow={demoNow}>
      <section class="hero">
        <h1>Le marché marocain de seconde main</h1>
        <p class="lede">
          Découvrez des objets d'occasion vérifiés, négociez avec des vendeurs locaux et achetez en
          toute confiance.
        </p>
        <div class="actions">
          <a class="button" href="/annonces">
            Explorer les annonces
          </a>
          <a class="button button-secondary" href="/vendre">
            Vendre un objet
          </a>
        </div>
      </section>

      <section class="listing-section" aria-labelledby="recent-listings-title">
        <h2 id="recent-listings-title">Annonces récentes</h2>
        {listings.data.length === 0 ? (
          <div class="card empty-state">
            <p>Aucune annonce disponible pour le moment.</p>
          </div>
        ) : (
          <div class="listing-grid">
            {listings.data.map((listing) => (
              <ListingCard listing={listing} />
            ))}
          </div>
        )}
        <p class="listing-more">
          <a href="/annonces">Voir toutes les annonces</a>
        </p>
      </section>
      {demoMode && csrfToken !== undefined ? <DemoAccountsPanel csrfToken={csrfToken} /> : null}
    </Layout>
  );
}

export function BrowsePage({
  user,
  demoMode,
  demoNow,
  categories,
  filters,
  listings,
  previousHref,
  nextHref,
}: PageShellProps & {
  categories: Category[];
  filters: BrowseFilters;
  listings: ListingListPage;
  previousHref: string | null;
  nextHref: string | null;
}) {
  return (
    <Layout title="Explorer les annonces" user={user} demoMode={demoMode} demoNow={demoNow}>
      <h1>Explorer les annonces</h1>
      <p class="lede">Filtrez par catégorie, état, ville et prix pour trouver votre objet.</p>

      <form method="get" action="/annonces" class="filter-panel">
        <div class="filter-grid">
          <div class="field">
            <label for="browse-q">Recherche</label>
            <input id="browse-q" name="q" type="search" value={filters.q} />
          </div>
          <div class="field">
            <label for="browse-category">Catégorie</label>
            <select id="browse-category" name="category">
              <option value="">Toutes les catégories</option>
              {categories.map((category) => (
                <option value={category.slug} selected={filters.category === category.slug}>
                  {category.name_fr}
                </option>
              ))}
            </select>
          </div>
          <div class="field">
            <label for="browse-condition">État</label>
            <select id="browse-condition" name="condition">
              <option value="">Tous les états</option>
              {CONDITION_OPTIONS.map((condition) => (
                <option
                  value={condition.value}
                  label={condition.label}
                  selected={filters.condition === condition.value}
                />
              ))}
            </select>
          </div>
          <div class="field">
            <label for="browse-city">Ville</label>
            <select id="browse-city" name="city">
              <option value="">Toutes les villes</option>
              {LISTING_CITIES.map((city) => (
                <option value={city} label={city} selected={filters.city === city} />
              ))}
            </select>
          </div>
          <div class="field">
            <label for="browse-min">Prix min (MAD)</label>
            <input
              id="browse-min"
              name="min"
              type="text"
              inputmode="decimal"
              autocomplete="off"
              value={filters.min}
            />
          </div>
          <div class="field">
            <label for="browse-max">Prix max (MAD)</label>
            <input
              id="browse-max"
              name="max"
              type="text"
              inputmode="decimal"
              autocomplete="off"
              value={filters.max}
            />
          </div>
          <div class="field">
            <label for="browse-sort">Trier par</label>
            <select id="browse-sort" name="sort">
              {SORT_OPTIONS.map((sort) => (
                <option value={sort.value} selected={filters.sort === sort.value}>
                  {sort.label}
                </option>
              ))}
            </select>
          </div>
          <div class="filter-submit">
            <button class="button" type="submit">
              Filtrer
            </button>
          </div>
        </div>
      </form>

      <p class="result-count">
        {listings.total} annonce{listings.total === 1 ? "" : "s"}
      </p>

      {listings.data.length === 0 ? (
        <div class="card empty-state">
          <p>Aucune annonce ne correspond à votre recherche.</p>
          <p>
            <a href="/annonces">Réinitialiser les filtres</a>
          </p>
        </div>
      ) : (
        <div class="listing-grid">
          {listings.data.map((listing) => (
            <ListingCard listing={listing} />
          ))}
        </div>
      )}

      {previousHref === null && nextHref === null ? null : (
        <nav class="pagination" aria-label="Pagination des annonces">
          {previousHref === null ? (
            <span />
          ) : (
            <a class="button button-secondary" href={previousHref} rel="prev">
              Page précédente
            </a>
          )}
          {nextHref === null ? (
            <span />
          ) : (
            <a class="button button-secondary" href={nextHref} rel="next">
              Page suivante
            </a>
          )}
        </nav>
      )}
    </Layout>
  );
}

export type ListingDetailPageProps = PageShellProps & {
  listing: ListingDetail;
  flashMessage?: string | null;
};

export function ListingDetailPage({
  user,
  demoMode,
  demoNow,
  listing,
  flashMessage = null,
}: ListingDetailPageProps) {
  const loginHref = `/connexion?next=${encodeURIComponent(`/annonces/${listing.id}`)}`;
  const offerHref = user === null ? loginHref : `/annonces/${listing.id}/offrir`;
  const buyNowHref = user === null ? loginHref : `/annonces/${listing.id}/acheter`;
  const offersDisabled = listing.min_offer_am === listing.ask_am;
  const isActive = listing.status === "ACTIVE";
  const hasPriceDrop = listing.price_drop_enabled && listing.price_drop_count > 0;

  return (
    <Layout title={listing.title} user={user} demoMode={demoMode} demoNow={demoNow}>
      <nav class="breadcrumb" aria-label="Fil d'Ariane">
        <a href="/annonces">Explorer les annonces</a>
        <span aria-hidden="true"> / </span>
        <span>{listing.title}</span>
      </nav>
      <h1>{listing.title}</h1>
      {flashMessage === null ? null : <Alert kind="success">{flashMessage}</Alert>}

      <div class="listing-detail">
        <div class="listing-media">
          <div class="listing-gallery">
            {listing.images.map((image, index) => (
              <figure class="gallery-item">
                <img
                  src={image.url}
                  alt={`${listing.title} — vue ${index + 1}`}
                  loading={index === 0 ? "eager" : "lazy"}
                />
              </figure>
            ))}
          </div>
          <section class="listing-description" aria-labelledby="listing-description-title">
            <h2 id="listing-description-title">Description</h2>
            <p>{listing.description}</p>
          </section>
        </div>

        <aside class="listing-aside" aria-label="Détails de l'annonce">
          <section class="price-block">
            <p class="price-ask">{formatAm(fromMinor(listing.ask_am))}</p>
            {hasPriceDrop ? (
              <p class="price-drop">
                Prix en baisse : la demande a diminué de{" "}
                {formatAm(fromMinor(listing.price_drop_count * MINOR_PER_AM))}.
              </p>
            ) : null}
            <dl class="price-list">
              <div class="price-row">
                <dt>Offre minimum</dt>
                <dd>{formatAm(fromMinor(listing.min_offer_am))}</dd>
              </div>
              <div class="price-row">
                <dt>Frais de livraison</dt>
                <dd>
                  {listing.shipping_am === 0
                    ? "Gratuite"
                    : formatAm(fromMinor(listing.shipping_am))}
                </dd>
              </div>
              <div class="price-row">
                <dt>Offres</dt>
                <dd>{offerCountLabel(listing.offer_count)}</dd>
              </div>
              <div class="price-row">
                <dt>État</dt>
                <dd>{listingConditionLabel(listing.condition)}</dd>
              </div>
              <div class="price-row">
                <dt>Ville</dt>
                <dd>{listing.city}</dd>
              </div>
              <div class="price-row">
                <dt>Catégorie</dt>
                <dd>{listing.category.name_fr}</dd>
              </div>
            </dl>

            {isActive ? (
              <div class="offer-actions">
                {offersDisabled ? (
                  <p class="offer-notice">
                    Les offres sont désactivées sur cette annonce car l'offre minimum est égale au
                    prix demandé. Utilisez « Acheter maintenant » pour l'acquérir.
                  </p>
                ) : (
                  <a class="button" href={offerHref}>
                    Faire une offre
                  </a>
                )}
                <a class="button button-secondary" href={buyNowHref}>
                  Acheter maintenant
                </a>
              </div>
            ) : (
              <Alert kind="info">Cette annonce n'est plus active.</Alert>
            )}
          </section>

          <section class="seller-card" aria-labelledby="listing-seller-title">
            <h2 id="listing-seller-title">Vendeur</h2>
            <p class="seller-name">{listing.seller.name}</p>
            <p class="muted">Membre depuis le {formatDate(listing.seller.member_since)}</p>
            <p class="seller-rating">
              {sellerRatingLabel(listing.seller.rating, listing.seller.review_count)}
            </p>
          </section>
        </aside>
      </div>
    </Layout>
  );
}
