import { FEE_AM } from "../domain/fees.js";
import { LISTING_CITIES } from "../domain/listing.js";
import { formatAm, fromMinor, MINOR_PER_AM } from "../domain/money.js";
import type { AuthUser } from "../services/auth.service.js";
import type { Category } from "../services/category.service.js";
import type { ListingDetail, ListingListPage, SellerProfile } from "../services/listing.service.js";
import {
  Alert,
  Avatar,
  EmptyState,
  Eyebrow,
  ListingCard,
  PaginationLinks,
  SelectField,
  StatCard,
} from "./components.js";
import { DemoAccountsPanel } from "./demo.js";
import { formatRating } from "./disputes.js";
import { formatDate, formatDateTime, listingConditionLabel } from "./format.js";
import { Layout, type NavCounts, type WalletPill } from "./layout.js";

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
  walletPill?: WalletPill | undefined;
  navCounts?: NavCounts | undefined;
  currentPath?: string | undefined;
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

// Verbatim from frontend_ex renderHome vaultStages (illustrative 1 380 AM scenario).
const VAULT_STAGES = [
  {
    num: "I",
    badge: "Négociation",
    title: "Offre & contre-offre signée",
    desc: "L’acheteur soumet une offre en A-Money (au-dessus du seuil fixé par le maâlem). Le vendeur accepte ou contre-propose en un geste.",
    amBuyer: "1 600 AM",
    amEscrow: "0 AM",
    amSeller: "0 AM",
  },
  {
    num: "II",
    badge: "Séquestre verrouillé",
    title: "Fonds gelés dans le coffre A-Money",
    desc: "Dès l’accord, le total (1 200 AM + 60 AM frais + 120 AM livraison = 1 380 AM) est débité de l’acheteur et verrouillé sous séquestre.",
    amBuyer: "220 AM",
    amEscrow: "1 380 AM",
    amSeller: "0 AM",
  },
  {
    num: "III",
    badge: "Expédition & Délai 7j",
    title: "Livraison suivie & contrôle qualité",
    desc: "Le colis quitte Fès ou Marrakech. À la livraison, une fenêtre de litige de 7 jours protège l’acheteur avant libération.",
    amBuyer: "220 AM",
    amEscrow: "1 380 AM",
    amSeller: "0 AM",
  },
  {
    num: "IV",
    badge: "Contrat réglé",
    title: "Libération intégrale à l’artisan",
    desc: "L’acheteur confirme la réception ou laisse un avis : les 1 380 AM sont libérés et le contrat est archivé dans le registre.",
    amBuyer: "220 AM",
    amEscrow: "0 AM",
    amSeller: "+1 320 AM",
  },
] as const;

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
  currentPath,

  user,
  demoMode,
  demoNow,
  listings,
  csrfToken,
  stats,
  categoryTiles,
  walletPill,
  navCounts,
}: PageShellProps & {
  listings: ListingListPage;
  csrfToken?: string;
  stats: HomeStats;
  categoryTiles: HomeCategoryTile[];
  walletPill?: WalletPill | undefined;
  navCounts?: NavCounts | undefined;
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
  const pullquoteImageUrl =
    heroImages[0]?.image?.url ??
    categoryTiles.find((tile) => tile.imageUrl !== null)?.imageUrl ??
    null;
  return (
    <Layout
      title="Accueil"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <section class="night hero-night sk-hero sk-night">
        <div class="hero-grid">
          <div>
            <p class="eyebrow sk-eyebrow">Marché marocain, offres négociées</p>
            <h1 class="hero-title">
              Négociez comme au souk,
              <br />
              <span class="shimmer-word">réglez comme en palais.</span>
            </h1>
            <p class="hero-lede">
              Des objets d'occasion vérifiés, des offres transparentes et un paiement séquestré{" "}
              <span class="sk-serif-accent">jusqu'à la livraison confirmée.</span>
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
              <button class="sk-btn sk-btn--primary" type="submit">
                Lancer la recherche
              </button>
            </form>
            <div class="actions hero-actions">
              <a class="sk-btn sk-btn--primary" href="/annonces">
                Explorer les annonces
              </a>
              <a class="sk-btn sk-btn--outline" href="/vendre">
                Vendre un objet
              </a>
            </div>
            <ul class="trust-chips">
              <li class="trust-chip sk-hero-chip">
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
              <li class="trust-chip sk-hero-chip">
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
              <li class="trust-chip sk-hero-chip">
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
                <div
                  class={`arch-frame sk-hero-arch-img ${archClass}`}
                  data-parallax={heroParallaxFactors[index]}
                >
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
        <div class="stats-strip sk-hairline-top">
          <div>
            <p class="stat-num sk-stat-num" data-count={stats.activeListings}>
              {stats.activeListings}
            </p>
            <p class="stat-cap">annonces actives</p>
          </div>
          <div>
            <p class="stat-num sk-stat-num" data-count={stats.sellers}>
              {stats.sellers}
            </p>
            <p class="stat-cap">vendeurs</p>
          </div>
          <div>
            <p class="stat-num sk-stat-num" data-count={stats.orders}>
              {stats.orders}
            </p>
            <p class="stat-cap">commandes</p>
          </div>
        </div>
      </section>

      {categoryTiles.length === 0 ? null : (
        <section class="home-section" aria-labelledby="home-categories-title">
          <p class="sk-eyebrow">Collections</p>
          <h2 id="home-categories-title">Catégories</h2>
          <div class="cat-grid sk-stagger">
            {categoryTiles.map((tile) => (
              <a
                class="cat-tile sk-cat-arch"
                href={`/annonces?category=${encodeURIComponent(tile.slug)}`}
                data-reveal
                data-sk-reveal
              >
                <figure>
                  <span class="sk-arch">
                    {tile.imageUrl === null ? (
                      <span class="cat-tile-img cat-tile-placeholder" aria-hidden="true" />
                    ) : (
                      <img class="cat-tile-img" src={tile.imageUrl} alt="" loading="lazy" />
                    )}
                  </span>
                  <figcaption>
                    <span class="cat-tile-name">{tile.name}</span>
                    <span class="cat-tile-count sk-cat-count">
                      {tile.count === 1 ? "1 annonce" : `${tile.count} annonces`}
                    </span>
                  </figcaption>
                </figure>
              </a>
            ))}
          </div>
        </section>
      )}

      {featuredListings.length === 0 ? null : (
        <section class="listing-section home-section" aria-labelledby="featured-listings-title">
          <h2 id="featured-listings-title">À la une</h2>
          <div class="listing-grid sk-stagger">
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
          <div class="listing-grid sk-stagger">
            {listings.data.map((listing) => (
              <ListingCard listing={listing} />
            ))}
          </div>
        )}
        <p class="listing-more">
          <a href="/annonces">Voir toutes les annonces</a>
        </p>
      </section>

      <section class="night vault-section sk-night" aria-labelledby="vault-title">
        <p class="sk-eyebrow">Simulateur du séquestre A-Money</p>
        <h2 id="vault-title">Quatre gestes, zéro confiance aveugle</h2>
        <p>
          <span class="sk-serif-accent">cliquez sur chaque étape pour inspecter les flux AM</span>
        </p>
        <div class="vault-tabs" role="tablist" aria-label="Étapes du séquestre">
          {VAULT_STAGES.map((stage, index) => (
            <button
              type="button"
              role="tab"
              class="sk-vault-tab"
              data-vault-step={index}
              aria-selected={index === 0 ? "true" : "false"}
            >
              Étape {stage.num} · {stage.badge}
            </button>
          ))}
        </div>
        {VAULT_STAGES.map((stage, index) => (
          <div class="vault-panel" role="tabpanel" data-vault-panel={index} hidden={index !== 0}>
            <span class="sk-medallion" aria-hidden="true">
              {stage.num}
            </span>
            <h3>{stage.title}</h3>
            <p>{stage.desc}</p>
            <div class="vault-amounts">
              <div>
                <span>Acheteur</span>
                <strong>{stage.amBuyer}</strong>
              </div>
              <div>
                <span>Coffre Séquestre</span>
                <strong>{stage.amEscrow}</strong>
              </div>
              <div>
                <span>Artisan</span>
                <strong>{stage.amSeller}</strong>
              </div>
            </div>
          </div>
        ))}
      </section>

      <section
        class="pullquote-section home-section"
        aria-label="Témoignage"
        data-reveal
        data-sk-reveal
      >
        <figure class="pullquote-portrait" aria-hidden="true">
          <span class="sk-arch pullquote-arch">
            {pullquoteImageUrl === null ? null : <img src={pullquoteImageUrl} alt="" />}
          </span>
        </figure>
        <div>
          <Eyebrow>Parole d’acheteur</Eyebrow>
          <blockquote class="sk-pullquote">
            « J’ai réglé ma table en zellige de Fès en trois gestes : offre négociée, séquestre
            A-Money, confirmation à la livraison. Le maâlem a été payé le jour même — c’est la
            noblesse du souk, sécurisée. »
          </blockquote>
          <p>
            <strong>Youssef B.</strong> <span>Acheteur vérifié · Casablanca</span>{" "}
            <span class="sk-badge sk-badge--secondary">Avis 5/5</span>
          </p>
        </div>
      </section>

      <section class="journey home-section" aria-labelledby="journey-title">
        <p class="eyebrow">Séquestre Souk</p>
        <h2 id="journey-title">Comment ça marche</h2>
        <ol class="steps-grid">
          {JOURNEY_STEPS.map((step, index) => (
            <li class="step" data-reveal data-sk-reveal>
              <span class="medallion sk-medallion" aria-hidden="true">
                {index + 1}
              </span>
              <h3>{step.title}</h3>
              <p>{step.text}</p>
            </li>
          ))}
        </ol>
      </section>

      <section class="seller-cta home-section zellige-corner-bg" aria-labelledby="seller-cta-title">
        <div>
          <h2 id="seller-cta-title">Vendez ce que vous n'utilisez plus</h2>
          <p>
            Publiez votre annonce en quelques minutes après la vérification d'identité. Frais de
            publication : 2 AM, déduits une seule fois. Vous gardez le contrôle : acceptez, refusez
            ou contre-proposez chaque offre.
          </p>
        </div>
        <div class="seller-cta-actions">
          <a class="sk-btn sk-btn--primary" href="/vendre">
            Publier une annonce
          </a>
          <a class="sk-btn sk-btn--outline" href="/kyc">
            Vérification (KYC)
          </a>
        </div>
      </section>
      {demoMode && csrfToken !== undefined ? <DemoAccountsPanel csrfToken={csrfToken} /> : null}
    </Layout>
  );
}

export function BrowsePage({
  walletPill,
  navCounts,
  currentPath,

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
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <Eyebrow>Catalogue artisanal</Eyebrow>
      <h1>
        Explorer les annonces{" "}
        <span id="browse-count-badge" class="sk-badge">
          {listings.total} annonce{listings.total === 1 ? "" : "s"}
        </span>
      </h1>
      <p class="lede">Filtrez par catégorie, état, ville et prix pour trouver votre objet.</p>

      <fieldset class="quick-cat-bar">
        <legend class="visually-hidden">Filtrer rapidement par catégorie</legend>
        <a
          data-quick-cat=""
          href="/annonces?category="
          aria-current={filters.category === "" ? "page" : undefined}
          class="quick-cat-link sk-btn sk-btn--outline sk-btn--sm"
        >
          Toutes
        </a>
        {categories.map((category) => (
          <a
            data-quick-cat={category.slug}
            href={`/annonces?category=${encodeURIComponent(category.slug)}`}
            aria-current={filters.category === category.slug ? "page" : undefined}
            class="quick-cat-link sk-btn sk-btn--outline sk-btn--sm"
          >
            {category.name_fr}
          </a>
        ))}
      </fieldset>

      <div class="browse-layout">
        <details class="filter-drawer filter-panel sk-card" open>
          <summary class="filter-toggle">Filtres et recherche</summary>
          <form method="get" action="/annonces">
            <div class="filter-grid">
              <div class="field">
                <label for="browse-q">Recherche</label>
                <input id="browse-q" name="q" type="search" value={filters.q} />
              </div>
              <SelectField id="browse-category" label="Catégorie" name="category">
                <option value="">Toutes les catégories</option>
                {categories.map((category) => (
                  <option value={category.slug} selected={filters.category === category.slug}>
                    {category.name_fr}
                  </option>
                ))}
              </SelectField>
              <SelectField id="browse-condition" label="État" name="condition">
                <option value="">Tous les états</option>
                {CONDITION_OPTIONS.map((condition) => (
                  <option
                    value={condition.value}
                    label={condition.label}
                    selected={filters.condition === condition.value}
                  />
                ))}
              </SelectField>
              <SelectField id="browse-city" label="Ville" name="city">
                <option value="">Toutes les villes</option>
                {LISTING_CITIES.map((city) => (
                  <option value={city} label={city} selected={filters.city === city} />
                ))}
              </SelectField>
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
              <SelectField id="browse-sort" label="Trier par" name="sort">
                {SORT_OPTIONS.map((sort) => (
                  <option value={sort.value} selected={filters.sort === sort.value}>
                    {sort.label}
                  </option>
                ))}
              </SelectField>
              <div class="filter-submit">
                <button class="sk-btn sk-btn--primary" type="submit">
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
            <div class="listing-grid sk-stagger">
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
  walletPill,
  navCounts,
  currentPath,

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
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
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
        <div class="listing-media sk-card">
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
            <div class="sk-price-block">
              <p class="sk-price-row">
                <span>Prix demandé</span>
                <strong>{formatAm(fromMinor(listing.ask_am))}</strong>
              </p>
              <p class="sk-price-row">
                <span>Offre minimum</span>
                <strong>{formatAm(fromMinor(listing.min_offer_am))}</strong>
              </p>
              <p class="sk-price-row">
                <span>Frais de livraison</span>
                <strong>
                  {listing.shipping_am === 0
                    ? "Gratuite"
                    : formatAm(fromMinor(listing.shipping_am))}
                </strong>
              </p>
              {isActive && !offersDisabled ? (
                <>
                  <p class="sk-price-row">
                    <span>Frais de service</span>
                    <span id="calc-fee">{formatAm(fromMinor(FEE_AM.offer))}</span>
                  </p>
                  <p class="sk-price-row sk-price-total">
                    <span>Total si acceptée</span>
                    <strong id="calc-total">
                      {formatAm(fromMinor(listing.ask_am + listing.shipping_am + FEE_AM.offer))}
                    </strong>
                  </p>
                </>
              ) : null}
              {isActive ? (
                <p class="sk-price-row">
                  <span>Total achat immédiat</span>
                  <strong id="calc-buynow-total">
                    {formatAm(fromMinor(listing.ask_am + listing.shipping_am + FEE_AM.buyNow))}
                  </strong>
                </p>
              ) : null}
            </div>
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
                  <a class="sk-btn sk-btn--primary" href={offerHref}>
                    Faire une offre
                  </a>
                )}
                <a class="sk-btn sk-btn--secondary" href={buyNowHref}>
                  Acheter maintenant
                </a>
              </div>
            ) : (
              <Alert kind="info">Cette annonce n'est plus active.</Alert>
            )}
          </section>

          <section class="seller-card sk-card" aria-labelledby="listing-seller-title">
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
  walletPill,
  navCounts,
  currentPath,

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
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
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
        <StatCard label="Annonces actives" value={seller.active_listing_count} accent="secondary" />
        <StatCard label="Articles vendus" value={seller.sold_count} accent="gold" />
        <StatCard label="Avis" value={seller.review_count} accent="success" />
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
