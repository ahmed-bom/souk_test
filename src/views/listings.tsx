import { LISTING_CITIES } from "../domain/listing.js";
import { formatAm, fromMinor, MINOR_PER_AM } from "../domain/money.js";
import type { AuthUser } from "../services/auth.service.js";
import type { Category } from "../services/category.service.js";
import type {
  ListingDetail,
  ListingListPage,
  ListingSummary,
  SellerProfile,
} from "../services/listing.service.js";
import { Alert, Avatar, EmptyState, PaginationLinks, StatCard } from "./components.js";
import { DemoAccountsPanel } from "./demo.js";
import { formatRating } from "./disputes.js";
import { formatDate, formatDateTime, listingConditionLabel } from "./format.js";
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
  csrfToken?: string | undefined;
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
  return `${formatRating(rating)} — ${reviewCount} avis`;
}

function ListingCard({ listing }: { listing: ListingSummary }) {
  return (
    <article class="listing-card" data-reveal>
      <a class="listing-card-link" href={`/annonces/${listing.id}`}>
        <span class="listing-card-media">
          {listing.image === null ? (
            <span class="listing-image-placeholder" aria-hidden="true" />
          ) : (
            <img
              class="listing-card-image"
              src={listing.image.url}
              alt={`${listing.title} — vue 1`}
              loading="lazy"
            />
          )}
        </span>
        <div class="listing-card-body">
          {listing.price_drop_enabled ? (
            <div class="listing-card-badges">
              <span class="badge badge-pending">Baisse de prix</span>
            </div>
          ) : null}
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

export type HomeStats = {
  activeListings: number;
  sellers: number;
  orders: number;
};

export type HomeCategoryTile = {
  slug: string;
  name: string;
  count: number;
  imageUrl: string | null;
};

const JOURNEY_STEPS = [
  {
    title: "Faites une offre",
    text: "Proposez votre prix : le montant et la livraison sont bloqués en séquestre, plus 2 AM de frais de service.",
  },
  {
    title: "Le vendeur répond",
    text: "Il accepte, refuse ou fait une contre-offre sous 24 h. Sans réponse, vos frais vous sont intégralement reversés.",
  },
  {
    title: "Expédition suivie",
    text: "Le vendeur expédie avec un numéro de suivi pendant que le paiement reste en séquestre.",
  },
  {
    title: "Livraison confirmée",
    text: "Après la fenêtre de litige de 7 jours, le vendeur est payé. En cas de litige, un administrateur tranche.",
  },
] as const;

export function HomePage({
  user,
  demoMode,
  demoNow,
  listings,
  csrfToken,
  stats,
  categoryTiles,
}: PageShellProps & {
  listings: ListingListPage;
  csrfToken?: string;
  stats: HomeStats;
  categoryTiles: HomeCategoryTile[];
}) {
  const featured = listings.data.filter((listing) => listing.price_drop_enabled).slice(0, 4);
  const featuredListings = featured.length > 0 ? featured : listings.data.slice(0, 4);
  const availableHeroImages = listings.data.filter((listing) => listing.image !== null);
  const heroImages =
    availableHeroImages.length === 0
      ? []
      : [0, 1, 2].map((index) => availableHeroImages[index % availableHeroImages.length]);
  const heroArchClasses = ["arch-1", "arch-2", "arch-3"] as const;
  const heroParallaxFactors = ["0.35", "0.20", "0.50"] as const;
  return (
    <Layout title="Accueil" user={user} demoMode={demoMode} demoNow={demoNow} csrfToken={csrfToken}>
      <section class="night hero-night">
        <div class="hero-grid">
          <div>
            <p class="eyebrow">Marché marocain, offres négociées</p>
            <h1 class="hero-title">
              Négociez comme au souk,
              <br />
              <span class="shimmer-word">réglez comme en palais.</span>
            </h1>
            <p class="hero-lede">
              Des objets d'occasion vérifiés, des offres transparentes et un paiement séquestré
              jusqu'à la livraison confirmée.
            </p>
            <form class="hero-search" method="get" action="/annonces">
              <label class="visually-hidden" for="hero-q">
                Que recherchez-vous ?
              </label>
              <input
                id="hero-q"
                name="q"
                type="search"
                placeholder="Que recherchez-vous ?"
                autocomplete="off"
              />
              <button class="button" type="submit">
                Lancer la recherche
              </button>
            </form>
            <div class="actions hero-actions">
              <a class="button" href="/annonces">
                Explorer les annonces
              </a>
              <a class="button button-secondary" href="/vendre">
                Vendre un objet
              </a>
            </div>
            <ul class="trust-chips">
              <li class="trust-chip">
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <path
                    d="M12 2l8 3v6c0 5-3.5 8.6-8 11-4.5-2.4-8-6-8-11V5l8-3z"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.8"
                  />
                </svg>
                Paiement séquestré
              </li>
              <li class="trust-chip">
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <circle
                    cx="12"
                    cy="12"
                    r="9"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.8"
                  />
                  <path
                    d="M8.5 12.5l2.5 2.5 4.5-5"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.8"
                  />
                </svg>
                Vendeurs vérifiés
              </li>
              <li class="trust-chip">
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <path
                    d="M12 3v18M7 7.5c0-1.7 2.2-2.5 5-2.5s5 1.3 5 3c0 4-10 2.5-10 6.5 0 1.7 2.2 2.5 5 2.5s5-.8 5-2.5"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.8"
                  />
                </svg>
                Frais transparents : 2 AM
              </li>
            </ul>
          </div>
          <div class="hero-arches" aria-hidden="true">
            {heroArchClasses.map((archClass, index) => {
              const listing = heroImages[index];
              return (
                <div class={`arch-frame ${archClass}`} data-parallax={heroParallaxFactors[index]}>
                  {listing === undefined || listing.image === null ? null : (
                    <img
                      class="arch-img"
                      src={listing.image.url}
                      alt={listing.title}
                      loading="lazy"
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>
        <div class="stats-strip">
          <div>
            <p class="stat-num" data-count={stats.activeListings}>
              {stats.activeListings}
            </p>
            <p class="stat-cap">annonces actives</p>
          </div>
          <div>
            <p class="stat-num" data-count={stats.sellers}>
              {stats.sellers}
            </p>
            <p class="stat-cap">vendeurs</p>
          </div>
          <div>
            <p class="stat-num" data-count={stats.orders}>
              {stats.orders}
            </p>
            <p class="stat-cap">commandes</p>
          </div>
        </div>
      </section>

      {categoryTiles.length === 0 ? null : (
        <section class="home-section" aria-labelledby="home-categories-title">
          <h2 id="home-categories-title">Catégories</h2>
          <div class="cat-grid">
            {categoryTiles.map((tile) => (
              <a
                class="cat-tile"
                href={`/annonces?category=${encodeURIComponent(tile.slug)}`}
                data-reveal
              >
                {tile.imageUrl === null ? (
                  <span class="cat-tile-img cat-tile-placeholder" aria-hidden="true" />
                ) : (
                  <img class="cat-tile-img" src={tile.imageUrl} alt="" loading="lazy" />
                )}
                <span class="cat-tile-name">{tile.name}</span>
                <span class="cat-tile-count">
                  {tile.count === 1 ? "1 annonce" : `${tile.count} annonces`}
                </span>
              </a>
            ))}
          </div>
        </section>
      )}

      {featuredListings.length === 0 ? null : (
        <section class="listing-section home-section" aria-labelledby="featured-listings-title">
          <h2 id="featured-listings-title">À la une</h2>
          <div class="listing-grid">
            {featuredListings.map((listing) => (
              <ListingCard listing={listing} />
            ))}
          </div>
        </section>
      )}

      <section class="listing-section home-section" aria-labelledby="recent-listings-title">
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

      <section class="journey home-section" aria-labelledby="journey-title">
        <p class="eyebrow">Séquestre Souk</p>
        <h2 id="journey-title">Comment ça marche</h2>
        <ol class="steps-grid">
          {JOURNEY_STEPS.map((step, index) => (
            <li class="step" data-reveal>
              <span class="medallion" aria-hidden="true">
                {index + 1}
              </span>
              <h3>{step.title}</h3>
              <p>{step.text}</p>
            </li>
          ))}
        </ol>
      </section>

      <section class="seller-cta home-section" aria-labelledby="seller-cta-title">
        <div>
          <h2 id="seller-cta-title">Vendez ce que vous n'utilisez plus</h2>
          <p>
            Publiez votre annonce en quelques minutes après la vérification d'identité. Frais de
            publication : 2 AM, déduits une seule fois. Vous gardez le contrôle : acceptez, refusez
            ou contre-proposez chaque offre.
          </p>
        </div>
        <a class="button" href="/vendre">
          Publier une annonce
        </a>
      </section>
      {demoMode && csrfToken !== undefined ? <DemoAccountsPanel csrfToken={csrfToken} /> : null}
    </Layout>
  );
}

export function BrowsePage({
  user,
  demoMode,
  demoNow,
  csrfToken,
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
    <Layout
      title="Explorer les annonces"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
    >
      <h1>Explorer les annonces</h1>
      <p class="lede">Filtrez par catégorie, état, ville et prix pour trouver votre objet.</p>

      <div class="browse-layout">
        <details class="filter-drawer filter-panel" open>
          <summary class="filter-toggle">Filtres et recherche</summary>
          <form method="get" action="/annonces">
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
        </details>
        <div class="browse-main">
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
            <PaginationLinks
              label="Pagination des annonces"
              previousHref={previousHref}
              nextHref={nextHref}
              previousText="Page précédente"
              nextText="Page suivante"
            />
          )}
        </div>
      </div>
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
  csrfToken,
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
    <Layout
      title={listing.title}
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
    >
      <nav class="breadcrumb" aria-label="Fil d'Ariane">
        <a href="/annonces">Explorer les annonces</a>
        <span aria-hidden="true"> / </span>
        <span>{listing.title}</span>
      </nav>
      <h1>{listing.title}</h1>
      {hasPriceDrop ? (
        <p class="detail-badges">
          <span class="badge badge-pending">Baisse de prix</span>
        </p>
      ) : null}
      {flashMessage === null ? null : <Alert kind="success">{flashMessage}</Alert>}

      <div class="listing-detail">
        <div class="listing-media">
          <figure class="gallery-main" id="vue-1">
            {listing.images.length === 0 ? null : (
              <img src={listing.images[0]?.url} alt={`${listing.title} — vue 1`} loading="eager" />
            )}
          </figure>
          {listing.images.length > 1 ? (
            <div class="gallery-thumbs">
              {listing.images.map((image, index) => (
                <a class="gallery-thumb" href={`#vue-${index + 1}`}>
                  <img src={image.url} alt={`${listing.title} — vue ${index + 1}`} loading="lazy" />
                </a>
              ))}
            </div>
          ) : null}
          <div class="listing-gallery">
            {listing.images.slice(1).map((image, index) => (
              <figure class="gallery-item" id={`vue-${index + 2}`}>
                <img src={image.url} alt={`${listing.title} — vue ${index + 2}`} loading="lazy" />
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
              <>
                <p class="price-drop">
                  Prix en baisse : la demande a diminué de{" "}
                  {formatAm(fromMinor(listing.price_drop_count * MINOR_PER_AM))}.
                </p>
                <p class="price-history">
                  Prix initial : <s>{formatAm(fromMinor(listing.initial_ask_am))}</s> →{" "}
                  {formatAm(fromMinor(listing.ask_am))} après {listing.price_drop_count} baisse
                  {listing.price_drop_count === 1 ? "" : "s"} de 1 AM.
                </p>
              </>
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
              <p class="listing-expiry" data-countdown={new Date(listing.expires_at).toISOString()}>
                Expire le {formatDateTime(listing.expires_at)}
              </p>
            ) : null}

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
            <div class="seller-identity">
              <Avatar name={listing.seller.name} />
              <p class="seller-name">{listing.seller.name}</p>
            </div>
            <p class="muted">Membre depuis le {formatDate(listing.seller.member_since)}</p>
            {listing.seller.rating === null ? null : (
              <p class="seller-stars" aria-hidden="true">
                {"★".repeat(Math.round(listing.seller.rating))}
                {"☆".repeat(5 - Math.round(listing.seller.rating))}
              </p>
            )}
            <p class="seller-rating">
              {sellerRatingLabel(listing.seller.rating, listing.seller.review_count)}
            </p>
            <p>
              <a href={`/vendeurs/${listing.seller.id}`}>Voir le profil du vendeur</a>
            </p>
          </section>
        </aside>
      </div>
    </Layout>
  );
}

export function SellerProfilePage({
  user,
  demoMode,
  demoNow,
  csrfToken,
  profile,
  previousHref,
  nextHref,
}: PageShellProps & {
  profile: SellerProfile;
  previousHref: string | null;
  nextHref: string | null;
}) {
  const seller = profile.data;
  return (
    <Layout
      title={seller.name}
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
    >
      <section class="night seller-hero">
        <Avatar name={seller.name} large />
        <h1>{seller.name}</h1>
        <p class="muted">Membre depuis le {formatDate(seller.member_since)}</p>
        {seller.rating === null ? null : (
          <p class="seller-stars" aria-hidden="true">
            {"★".repeat(Math.round(seller.rating))}
            {"☆".repeat(5 - Math.round(seller.rating))}
          </p>
        )}
        <p class="seller-rating">{sellerRatingLabel(seller.rating, seller.review_count)}</p>
      </section>

      <div class="wallet-stats home-section">
        <StatCard label="Annonces actives" value={seller.active_listing_count} />
        <StatCard label="Articles vendus" value={seller.sold_count} />
        <StatCard label="Avis" value={seller.review_count} />
      </div>

      <section aria-labelledby="seller-listings-title">
        <h2 id="seller-listings-title">Annonces actives</h2>
        {profile.listings.length === 0 ? (
          <EmptyState>Aucune annonce active pour le moment.</EmptyState>
        ) : (
          <div class="listing-grid">
            {profile.listings.map((listing) => (
              <ListingCard listing={listing} />
            ))}
          </div>
        )}
      </section>

      {previousHref === null && nextHref === null ? null : (
        <PaginationLinks
          label="Pagination du profil vendeur"
          previousHref={previousHref}
          nextHref={nextHref}
          previousText="Page précédente"
          nextText="Page suivante"
        />
      )}
    </Layout>
  );
}
