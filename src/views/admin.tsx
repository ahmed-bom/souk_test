import { TRANSACTION_TYPES } from "../domain/ledger.js";
import type { AdminDashboardStats } from "../services/admin-dashboard.service.js";
import type {
  AdminLedgerAccount,
  AdminLedgerTransaction,
  AdminLedgerTransactionDetail,
} from "../services/admin-ledger.service.js";
import type { AdminAuditItem, AdminOutboxItem } from "../services/admin-logs.service.js";
import type { AdminUserDetail, AdminUserSummary } from "../services/admin-users.service.js";
import type { AuthUser } from "../services/auth.service.js";
import type { Category } from "../services/category.service.js";
import type { DisputeDto } from "../services/dispute.service.js";
import type { KycSubmissionStatus, KycSubmissionView } from "../services/kyc.service.js";
import type { ListingSummary } from "../services/listing.service.js";
import type { OrderDetail, OrderListItem } from "../services/order.service.js";
import {
  Alert,
  Button,
  OrderTimeline,
  SelectField,
  StatCard,
  StatusBadge,
  TextareaField,
} from "./components.js";
import { DisputeStatusBadge, disputeReasonLabel, disputeStatusLabel } from "./disputes.js";
import {
  formatDateTime,
  formatMinorAmount,
  kycIdTypeLabel,
  kycStatusLabel,
  listingStatusLabel,
} from "./format.js";
import { Layout, type NavCounts, type WalletPill } from "./layout.js";
import { ORDER_STATUS_LABELS, OrderStatusBadge, orderTimelineSteps } from "./orders.js";

type AdminPageProps = {
  user: AuthUser;
  demoMode: boolean;
  demoNow?: number | undefined;
  csrfToken?: string | undefined;
  walletPill?: WalletPill | undefined;
  navCounts?: NavCounts | undefined;
  currentPath?: string | undefined;
};

function Pagination({
  label,
  previousHref,
  nextHref,
}: {
  label: string;
  previousHref: string | null;
  nextHref: string | null;
}) {
  if (previousHref === null && nextHref === null) {
    return null;
  }
  return (
    <nav class="pagination" aria-label={label}>
      {previousHref === null ? (
        <span />
      ) : (
        <a class="sk-btn sk-btn--secondary" href={previousHref} rel="prev">
          Précédent
        </a>
      )}
      {nextHref === null ? (
        <span />
      ) : (
        <a class="sk-btn sk-btn--secondary" href={nextHref} rel="next">
          Suivant
        </a>
      )}
    </nav>
  );
}

function userStatusLabel(status: string): string {
  switch (status) {
    case "active":
      return "Actif";
    case "suspended":
      return "Suspendu";
    default:
      return status;
  }
}

function userRoleLabel(role: string): string {
  switch (role) {
    case "admin":
      return "Administrateur";
    case "user":
      return "Utilisateur";
    default:
      return role;
  }
}

function kycLabelFromLowercase(status: string): string {
  const upper = status.toUpperCase();
  if (
    upper === "NOT_SUBMITTED" ||
    upper === "PENDING" ||
    upper === "APPROVED" ||
    upper === "REJECTED"
  ) {
    return kycStatusLabel(upper);
  }
  return status;
}

export type AdminKycRow = KycSubmissionView & {
  userEmail?: string | null;
};

export type AdminKycQueuePageProps = AdminPageProps & {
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

export function AdminKycQueuePage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
  rows,
  filter,
}: AdminKycQueuePageProps) {
  return (
    <Layout
      title="Vérifications d'identité"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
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
      <div class="table-wrap sk-table-wrap" tabindex={0}>
        <table class="sk-table">
          <thead>
            <tr>
              <th scope="col">Candidat</th>
              <th scope="col">E-mail</th>
              <th scope="col">Pièce</th>
              <th scope="col">Soumise le</th>
              <th scope="col" class="sk-sticky-col">
                Statut
              </th>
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
                  <td class="sk-sticky-col">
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

export type AdminKycDetailPageProps = AdminPageProps & {
  csrfToken: string;
  detail: AdminKycDetail;
};

export function AdminKycDetailPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
  detail,
}: AdminKycDetailPageProps) {
  return (
    <Layout
      title="Dossier de vérification"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <p>
        <a href="/admin/kyc">← Retour aux vérifications</a>
      </p>
      <h1>Dossier de vérification</h1>
      <section class="card sk-card" aria-labelledby="kyc-detail-title">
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
          <dt>Type de document</dt>
          <dd>{detail.documentMime}</dd>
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
        <section class="card sk-card" aria-labelledby="kyc-review-title">
          <h2 id="kyc-review-title">Décision</h2>
          <form method="post" action={`/admin/kyc/${detail.id}/approuver`} class="actions">
            <input type="hidden" name="csrf_token" value={csrfToken} />
            <Button>Approuver</Button>
          </form>
          <form method="post" action={`/admin/kyc/${detail.id}/rejeter`} class="stack">
            <input type="hidden" name="csrf_token" value={csrfToken} />
            <TextareaField id="reason" label="Motif du refus" name="reason" rows={4} required />
            <Button variant="danger">Refuser</Button>
          </form>
        </section>
      ) : null}
    </Layout>
  );
}

const STAT_CARD_ACCENTS = ["secondary", "gold", "success", "primary"] as const;

function statCardAccent(index: number): (typeof STAT_CARD_ACCENTS)[number] {
  return STAT_CARD_ACCENTS[index % STAT_CARD_ACCENTS.length] ?? "secondary";
}

export type AdminDashboardPageProps = AdminPageProps & {
  stats: AdminDashboardStats;
  recentOrders: OrderListItem[];
  pendingKyc: KycSubmissionView[];
  openDisputes: DisputeDto[];
};

export function AdminDashboardPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
  stats,
  recentOrders,
  pendingKyc,
  openDisputes,
}: AdminDashboardPageProps) {
  const cards: { label: string; value: string }[] = [
    { label: "Utilisateurs", value: String(stats.users) },
    { label: "Vendeurs", value: String(stats.sellers) },
    { label: "Annonces actives", value: String(stats.active_listings) },
    { label: "Offres", value: String(stats.offers) },
    { label: "Commandes", value: String(stats.orders) },
    { label: "Volume des ventes (GMV)", value: formatMinorAmount(stats.gmv_am, "AM") },
    { label: "Frais perçus", value: formatMinorAmount(stats.fees_am, "AM") },
    { label: "Litiges ouverts", value: String(stats.open_disputes) },
    { label: "KYC en attente", value: String(stats.pending_kyc) },
  ];
  const links: { label: string; href: string }[] = [
    { label: "Utilisateurs", href: "/admin/utilisateurs" },
    { label: "Vérifications d'identité", href: "/admin/kyc" },
    { label: "Annonces", href: "/admin/annonces" },
    { label: "Catégories", href: "/admin/categories" },
    { label: "Commandes", href: "/admin/commandes" },
    { label: "Litiges", href: "/admin/litiges" },
    { label: "Registre", href: "/admin/registre" },
    { label: "E-mails", href: "/admin/emails" },
    { label: "Audit", href: "/admin/audit" },
    ...(demoMode ? [{ label: "Démonstration", href: "/admin/demo" }] : []),
  ];
  return (
    <Layout
      title="Administration"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>Administration</h1>
      <p class="lede">Vue d'ensemble de la plateforme et accès rapide aux sections.</p>
      <div class="wallet-stats">
        {cards.map((card, index) => (
          <StatCard label={card.label} value={card.value} accent={statCardAccent(index)} />
        ))}
      </div>
      <section class="card sk-card admin-preview" aria-labelledby="admin-recent-orders-title">
        <h2 id="admin-recent-orders-title">Commandes récentes</h2>
        {recentOrders.length === 0 ? (
          <p class="muted">Aucune commande récente.</p>
        ) : (
          <ul class="admin-preview-list">
            {recentOrders.map((order) => (
              <li>
                <a href={`/admin/commandes/${order.id}`}>{order.listing_title}</a> ·{" "}
                {formatMinorAmount(order.total_am, "AM")} ·{" "}
                <OrderStatusBadge status={order.status} />
              </li>
            ))}
          </ul>
        )}
        <p>
          <a href="/admin/commandes">Toutes les commandes</a>
        </p>
      </section>
      <section class="card sk-card admin-preview" aria-labelledby="admin-pending-kyc-title">
        <h2 id="admin-pending-kyc-title">KYC en attente</h2>
        {pendingKyc.length === 0 ? (
          <p class="muted">Aucune vérification en attente.</p>
        ) : (
          <ul class="admin-preview-list">
            {pendingKyc.map((row) => (
              <li>
                <a href={`/admin/kyc/${row.id}`}>{row.fullName}</a>
                {row.userEmail ? <> · {row.userEmail}</> : null} · {formatDateTime(row.submittedAt)}
              </li>
            ))}
          </ul>
        )}
        <p>
          <a href="/admin/kyc">Voir la file KYC</a>
        </p>
      </section>
      <section class="card sk-card admin-preview" aria-labelledby="admin-open-disputes-title">
        <h2 id="admin-open-disputes-title">Litiges ouverts</h2>
        {openDisputes.length === 0 ? (
          <p class="muted">Aucun litige ouvert.</p>
        ) : (
          <ul class="admin-preview-list">
            {openDisputes.map((row) => (
              <li>
                <a href={`/litiges/${row.id}`}>{row.order.listing_title}</a> ·{" "}
                {disputeReasonLabel(row.reason)} · <DisputeStatusBadge status={row.status} />
              </li>
            ))}
          </ul>
        )}
        <p>
          <a href="/admin/litiges">Tous les litiges</a>
        </p>
      </section>
      {demoMode ? (
        <section class="card sk-card admin-preview" aria-labelledby="admin-demo-clock-title">
          <h2 id="admin-demo-clock-title">Horloge de démonstration</h2>
          {demoNow === undefined ? null : <p>{formatDateTime(demoNow)}</p>}
          <p>
            <a href="/admin/demo">Contrôles de démonstration</a>
          </p>
        </section>
      ) : null}
      <section class="card sk-card admin-links" aria-labelledby="admin-sections-title">
        <h2 id="admin-sections-title">Sections</h2>
        <ul class="admin-link-list">
          {links.map((link) => (
            <li>
              <a href={link.href}>{link.label}</a>
            </li>
          ))}
        </ul>
      </section>
    </Layout>
  );
}

export type AdminUsersFilters = {
  q: string;
  status: string;
  kycStatus: string;
};

export type AdminUsersPageProps = AdminPageProps & {
  rows: AdminUserSummary[];
  filters: AdminUsersFilters;
  previousHref: string | null;
  nextHref: string | null;
};

export function AdminUsersPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
  rows,
  filters,
  previousHref,
  nextHref,
}: AdminUsersPageProps) {
  return (
    <Layout
      title="Utilisateurs"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>Utilisateurs</h1>
      <p class="lede">Recherchez un compte, filtrez par statut et par KYC.</p>
      <form method="get" action="/admin/utilisateurs" class="filter-panel">
        <div class="filter-grid">
          <div class="field">
            <label for="admin-users-q">Rechercher</label>
            <input id="admin-users-q" name="q" type="search" value={filters.q} />
          </div>
          <SelectField id="admin-users-status" label="Statut" name="status">
            <option value="" selected={filters.status === ""}>
              Tous
            </option>
            <option value="active" selected={filters.status === "active"}>
              Actif
            </option>
            <option value="suspended" selected={filters.status === "suspended"}>
              Suspendu
            </option>
          </SelectField>
          <SelectField id="admin-users-kyc" label="KYC" name="kyc_status">
            <option value="" selected={filters.kycStatus === ""}>
              Tous
            </option>
            <option value="not_submitted" selected={filters.kycStatus === "not_submitted"}>
              Non soumise
            </option>
            <option value="pending" selected={filters.kycStatus === "pending"}>
              En attente
            </option>
            <option value="approved" selected={filters.kycStatus === "approved"}>
              Approuvée
            </option>
            <option value="rejected" selected={filters.kycStatus === "rejected"}>
              Refusée
            </option>
          </SelectField>
          <div class="filter-submit">
            <button class="sk-btn sk-btn--primary" type="submit">
              Rechercher
            </button>
          </div>
        </div>
      </form>
      <div class="table-wrap sk-table-wrap" tabindex={0}>
        <table class="sk-table">
          <thead>
            <tr>
              <th scope="col">Nom</th>
              <th scope="col">E-mail</th>
              <th scope="col">Rôle</th>
              <th scope="col">Statut</th>
              <th scope="col">KYC</th>
              <th scope="col" class="sk-sticky-col">
                Inscrit le
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td class="empty-state" colspan={6}>
                  Aucun utilisateur trouvé.
                </td>
              </tr>
            ) : (
              rows.map((row) => (
                <tr>
                  <td>
                    <a href={`/admin/utilisateurs/${row.id}`}>{row.name}</a>
                  </td>
                  <td>{row.email}</td>
                  <td>{userRoleLabel(row.role)}</td>
                  <td>{userStatusLabel(row.status)}</td>
                  <td>{kycLabelFromLowercase(row.kyc_status)}</td>
                  <td class="sk-sticky-col">{formatDateTime(row.created_at)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      <Pagination
        label="Pagination des utilisateurs"
        previousHref={previousHref}
        nextHref={nextHref}
      />
    </Layout>
  );
}

export type AdminUserDetailPageProps = AdminPageProps & {
  detail: AdminUserDetail;
  csrfToken: string;
  suspendKey: string;
  reactivateKey: string;
  errorMessage: string | null;
};

export function AdminUserDetailPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  detail,
  csrfToken,
  suspendKey,
  reactivateKey,
  errorMessage,
}: AdminUserDetailPageProps) {
  const target = detail.user;
  return (
    <Layout
      title="Détail utilisateur"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <p>
        <a href="/admin/utilisateurs">← Retour aux utilisateurs</a>
      </p>
      <h1>{target.name}</h1>
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      <section class="card sk-card" aria-labelledby="admin-user-identity-title">
        <h2 id="admin-user-identity-title">Identité</h2>
        <dl class="details">
          <dt>Nom</dt>
          <dd>{target.name}</dd>
          <dt>E-mail</dt>
          <dd>{target.email}</dd>
          <dt>Rôle</dt>
          <dd>{userRoleLabel(target.role)}</dd>
          <dt>Statut</dt>
          <dd>{userStatusLabel(target.status)}</dd>
          <dt>KYC</dt>
          <dd>{kycLabelFromLowercase(target.kyc_status)}</dd>
          <dt>Inscrit le</dt>
          <dd>{formatDateTime(target.created_at)}</dd>
        </dl>
        {target.id === user.id ? null : target.status === "active" ? (
          <form method="post" action={`/admin/utilisateurs/${target.id}/suspendre`} class="stack">
            <input type="hidden" name="csrf_token" value={csrfToken} />
            <input type="hidden" name="idempotency_key" value={suspendKey} />
            <div class="field">
              <label for="suspend-reason">Motif</label>
              <input id="suspend-reason" name="reason" type="text" maxlength={200} required />
            </div>
            <button class="sk-btn sk-btn--danger" type="submit">
              Suspendre
            </button>
          </form>
        ) : (
          <form method="post" action={`/admin/utilisateurs/${target.id}/reactiver`} class="actions">
            <input type="hidden" name="csrf_token" value={csrfToken} />
            <input type="hidden" name="idempotency_key" value={reactivateKey} />
            <button class="sk-btn sk-btn--primary" type="submit">
              Réactiver
            </button>
          </form>
        )}
      </section>
      <section class="card sk-card" aria-labelledby="admin-user-wallet-title">
        <h2 id="admin-user-wallet-title">Portefeuille</h2>
        <div class="wallet-stats">
          <StatCard
            label="MAD disponible"
            value={formatMinorAmount(detail.wallet.mad_available, "MAD")}
          />
          <StatCard
            label="AM disponible"
            value={formatMinorAmount(detail.wallet.am_available, "AM")}
          />
          <StatCard label="AM retenu" value={formatMinorAmount(detail.wallet.am_held, "AM")} />
          <StatCard
            label="AM en séquestre"
            value={formatMinorAmount(detail.wallet.am_escrow, "AM")}
          />
        </div>
      </section>
      <section class="card sk-card" aria-labelledby="admin-user-kyc-title">
        <h2 id="admin-user-kyc-title">Historique des vérifications</h2>
        {detail.kyc_history.length === 0 ? (
          <p class="muted">Aucune vérification d'identité.</p>
        ) : (
          <ul>
            {detail.kyc_history.map((item) => (
              <li>
                {item.fullName} · {kycStatusLabel(item.status)} · {formatDateTime(item.submittedAt)}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section class="card sk-card" aria-labelledby="admin-user-listings-title">
        <h2 id="admin-user-listings-title">Annonces</h2>
        {detail.listings.length === 0 ? (
          <p class="muted">Aucune annonce.</p>
        ) : (
          <ul>
            {detail.listings.map((listing) => (
              <li>
                {listing.title} · {listingStatusLabel(listing.status)} ·{" "}
                {formatMinorAmount(listing.ask_am, "AM")}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section class="card sk-card" aria-labelledby="admin-user-offers-title">
        <h2 id="admin-user-offers-title">Offres</h2>
        {detail.offers.length === 0 ? (
          <p class="muted">Aucune offre.</p>
        ) : (
          <ul>
            {detail.offers.map((offer) => (
              <li>
                {offer.listing_title} · {formatMinorAmount(offer.amount_am, "AM")} · {offer.status}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section class="card sk-card" aria-labelledby="admin-user-orders-title">
        <h2 id="admin-user-orders-title">Commandes</h2>
        {detail.orders.length === 0 ? (
          <p class="muted">Aucune commande.</p>
        ) : (
          <ul>
            {detail.orders.map((order) => (
              <li>
                {order.listing_title} · {formatMinorAmount(order.total_am, "AM")} ·{" "}
                <OrderStatusBadge status={order.status} />
              </li>
            ))}
          </ul>
        )}
      </section>
      <section class="card sk-card" aria-labelledby="admin-user-audit-title">
        <h2 id="admin-user-audit-title">Audit récent</h2>
        {detail.audit.recent.length === 0 ? (
          <p class="muted">Aucun événement d'audit.</p>
        ) : (
          <ul>
            {detail.audit.recent.map((item) => (
              <li>
                {item.action} · {formatDateTime(item.created_at)}
                {item.metadata === null ? null : <> · {JSON.stringify(item.metadata)}</>}
              </li>
            ))}
          </ul>
        )}
      </section>
    </Layout>
  );
}

export type AdminCategoriesPageProps = AdminPageProps & {
  categories: Category[];
  csrfToken: string;
  errorMessage: string | null;
};

export function AdminCategoriesPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  categories,
  csrfToken,
  errorMessage,
}: AdminCategoriesPageProps) {
  return (
    <Layout
      title="Catégories"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>Catégories</h1>
      <p class="lede">Créez, renommez ou supprimez les catégories des annonces.</p>
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      <section class="card sk-card" aria-labelledby="admin-category-create-title">
        <h2 id="admin-category-create-title">Nouvelle catégorie</h2>
        <form method="post" action="/admin/categories" class="stack">
          <input type="hidden" name="csrf_token" value={csrfToken} />
          <div class="field">
            <label for="category-name">Nom</label>
            <input id="category-name" name="name" type="text" maxlength={80} required />
          </div>
          <button class="sk-btn sk-btn--primary" type="submit">
            Créer la catégorie
          </button>
        </form>
      </section>
      <div class="table-wrap sk-table-wrap" tabindex={0}>
        <table class="sk-table">
          <thead>
            <tr>
              <th scope="col">Nom</th>
              <th scope="col">Slug</th>
              <th scope="col" class="sk-sticky-col">
                Actions
              </th>
            </tr>
          </thead>
          <tbody>
            {categories.map((category) => (
              <tr>
                <td>{category.name_fr}</td>
                <td>{category.slug}</td>
                <td class="sk-sticky-col">
                  <div class="table-actions">
                    <form
                      method="post"
                      action={`/admin/categories/${category.id}/renommer`}
                      class="table-form"
                    >
                      <input type="hidden" name="csrf_token" value={csrfToken} />
                      <div class="field">
                        <label for={`rename-${category.id}`}>Nom</label>
                        <input
                          id={`rename-${category.id}`}
                          name="name"
                          type="text"
                          maxlength={80}
                          value={category.name_fr}
                          required
                        />
                      </div>
                      <button class="sk-btn sk-btn--secondary sk-btn--sm" type="submit">
                        Renommer
                      </button>
                    </form>
                    <form
                      method="post"
                      action={`/admin/categories/${category.id}/supprimer`}
                      class="inline-form"
                    >
                      <input type="hidden" name="csrf_token" value={csrfToken} />
                      <button class="sk-btn sk-btn--danger sk-btn--sm" type="submit">
                        Supprimer
                      </button>
                    </form>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Layout>
  );
}

export type AdminListingsPageProps = AdminPageProps & {
  rows: { listing: ListingSummary; removeKey: string }[];
  csrfToken: string;
  statusFilter: string;
  previousHref: string | null;
  nextHref: string | null;
  errorMessage: string | null;
};

const LISTING_FILTER_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "Tous" },
  { value: "active", label: "Active" },
  { value: "paused", label: "En pause" },
  { value: "sold", label: "Vendue" },
  { value: "expired", label: "Expirée" },
  { value: "removed", label: "Retirée" },
];

export function AdminListingsPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  rows,
  csrfToken,
  statusFilter,
  previousHref,
  nextHref,
  errorMessage,
}: AdminListingsPageProps) {
  return (
    <Layout
      title="Annonces"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>Annonces</h1>
      <p class="lede">Toutes les annonces, tous statuts confondus.</p>
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      <form method="get" action="/admin/annonces" class="filter-panel">
        <div class="filter-grid">
          <SelectField id="admin-listings-status" label="Statut" name="status">
            {LISTING_FILTER_OPTIONS.map((option) => (
              <option value={option.value} selected={statusFilter === option.value}>
                {option.label}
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
      <div class="table-wrap sk-table-wrap" tabindex={0}>
        <table class="sk-table">
          <thead>
            <tr>
              <th scope="col">Titre</th>
              <th scope="col">Vendeur</th>
              <th scope="col">Prix</th>
              <th scope="col">Statut</th>
              <th scope="col" class="sk-sticky-col">
                Action
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td class="empty-state" colspan={5}>
                  Aucune annonce trouvée.
                </td>
              </tr>
            ) : (
              rows.map(({ listing, removeKey }) => (
                <tr>
                  <td>{listing.title}</td>
                  <td>{listing.seller.name}</td>
                  <td>{formatMinorAmount(listing.ask_am, "AM")}</td>
                  <td>{listingStatusLabel(listing.status)}</td>
                  <td class="sk-sticky-col">
                    {listing.status === "ACTIVE" ||
                    listing.status === "PAUSED" ||
                    listing.status === "EXPIRED" ? (
                      <form
                        method="post"
                        action={`/admin/annonces/${listing.id}/retirer`}
                        class="table-form"
                      >
                        <input type="hidden" name="csrf_token" value={csrfToken} />
                        <input type="hidden" name="idempotency_key" value={removeKey} />
                        <div class="field">
                          <label for={`remove-reason-${listing.id}`}>Motif</label>
                          <input
                            id={`remove-reason-${listing.id}`}
                            name="reason"
                            type="text"
                            maxlength={500}
                            required
                          />
                        </div>
                        <button class="sk-btn sk-btn--danger sk-btn--sm" type="submit">
                          Retirer
                        </button>
                      </form>
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      <Pagination label="Pagination des annonces" previousHref={previousHref} nextHref={nextHref} />
    </Layout>
  );
}

export type AdminOrdersFilters = {
  q: string;
  status: string;
};

export type AdminOrdersPageProps = AdminPageProps & {
  rows: { order: OrderListItem; cancelKey: string }[];
  filters: AdminOrdersFilters;
  csrfToken: string;
  previousHref: string | null;
  nextHref: string | null;
  errorMessage: string | null;
};

export function AdminOrdersPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  rows,
  filters,
  csrfToken,
  previousHref,
  nextHref,
  errorMessage,
}: AdminOrdersPageProps) {
  return (
    <Layout
      title="Commandes"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>Commandes</h1>
      <p class="lede">Toutes les commandes de la plateforme.</p>
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      <form method="get" action="/admin/commandes" class="filter-panel">
        <div class="filter-grid">
          <div class="field">
            <label for="admin-orders-q">Rechercher</label>
            <input id="admin-orders-q" name="q" type="search" value={filters.q} />
          </div>
          <SelectField id="admin-orders-status" label="Statut" name="status">
            <option value="" selected={filters.status === ""}>
              Tous
            </option>
            {Object.entries(ORDER_STATUS_LABELS).map(([value, label]) => (
              <option value={value} selected={filters.status === value}>
                {label}
              </option>
            ))}
          </SelectField>
          <div class="filter-submit">
            <button class="sk-btn sk-btn--primary" type="submit">
              Rechercher
            </button>
          </div>
        </div>
      </form>
      <div class="table-wrap sk-table-wrap" tabindex={0}>
        <table class="sk-table">
          <thead>
            <tr>
              <th scope="col">Référence</th>
              <th scope="col">Titre</th>
              <th scope="col">Acheteur</th>
              <th scope="col">Vendeur</th>
              <th scope="col">Total</th>
              <th scope="col">Statut</th>
              <th scope="col" class="sk-sticky-col">
                Action
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td class="empty-state" colspan={7}>
                  Aucune commande trouvée.
                </td>
              </tr>
            ) : (
              rows.map(({ order, cancelKey }) => (
                <tr>
                  <td>{order.id.slice(0, 8)}</td>
                  <td>
                    <a href={`/admin/commandes/${order.id}`}>{order.listing_title}</a>
                  </td>
                  <td>{order.buyer_name}</td>
                  <td>{order.seller_name}</td>
                  <td>{formatMinorAmount(order.total_am, "AM")}</td>
                  <td>
                    <OrderStatusBadge status={order.status} />
                  </td>
                  <td class="sk-sticky-col">
                    {order.status === "funded" ? (
                      <form
                        method="post"
                        action={`/admin/commandes/${order.id}/annuler`}
                        class="table-form"
                      >
                        <input type="hidden" name="csrf_token" value={csrfToken} />
                        <input type="hidden" name="idempotency_key" value={cancelKey} />
                        <div class="field">
                          <label for={`cancel-reason-${order.id}`}>Motif</label>
                          <input
                            id={`cancel-reason-${order.id}`}
                            name="reason"
                            type="text"
                            maxlength={200}
                            required
                          />
                        </div>
                        <button
                          class="sk-btn sk-btn--danger sk-btn--sm"
                          type="submit"
                          data-confirm="Annuler cette commande ? Le montant séquestré sera remboursé à l'acheteur."
                        >
                          Annuler
                        </button>
                      </form>
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      <Pagination
        label="Pagination des commandes"
        previousHref={previousHref}
        nextHref={nextHref}
      />
    </Layout>
  );
}

const ADMIN_TIMELINE_LABELS: Record<string, string> = {
  ORDER_FUNDED: "Commande placée sous séquestre",
  ORDER_SHIPPED: "Commande expédiée",
  ORDER_DELIVERED: "Réception confirmée",
  ORDER_AUTO_CONFIRMED: "Réception confirmée automatiquement",
  ORDER_COMPLETED: "Séquestre versé au vendeur",
  ORDER_CANCELLED: "Commande annulée",
  ORDER_ADMIN_CANCELLED: "Commande annulée par l'administration",
  ORDER_AUTO_CANCELLED: "Commande annulée automatiquement",
  ORDER_DISPUTED: "Litige ouvert",
  DISPUTE_RESOLVED: "Litige résolu",
  REVIEW_RECEIVED: "Avis reçu",
};

export type AdminOrderDetailPageProps = AdminPageProps & {
  order: OrderDetail;
};

export function AdminOrderDetailPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
  order,
}: AdminOrderDetailPageProps) {
  return (
    <Layout
      title="Commande"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <p>
        <a href="/admin/commandes">← Retour aux commandes</a>
      </p>
      <h1>{order.listing_title}</h1>
      <section class="card sk-card">
        <div class="status-heading">
          <h2>Détails de la commande</h2>
          <OrderStatusBadge status={order.status} />
        </div>
        <dl class="details">
          <dt>Prix de l'article</dt>
          <dd>{formatMinorAmount(order.item_price_am, "AM")}</dd>
          <dt>Frais de livraison</dt>
          <dd>
            {order.shipping_am === 0 ? "Gratuite" : formatMinorAmount(order.shipping_am, "AM")}
          </dd>
          <dt>Total</dt>
          <dd>{formatMinorAmount(order.total_am, "AM")}</dd>
          <dt>Frais de service</dt>
          <dd>{formatMinorAmount(order.fee_am, "AM")}</dd>
          <dt>Séquestre</dt>
          <dd>{formatMinorAmount(order.escrow_am, "AM")}</dd>
          <dt>Acheteur</dt>
          <dd>
            {order.buyer.name} ({order.buyer.email})
          </dd>
          <dt>Vendeur</dt>
          <dd>
            {order.seller.name} ({order.seller.email})
          </dd>
          <dt>Commandée le</dt>
          <dd>{formatDateTime(order.created_at)}</dd>
          <dt>À expédier avant le</dt>
          <dd>{formatDateTime(order.ship_by_at)}</dd>
          {order.shipped_at === null ? null : (
            <>
              <dt>Expédiée le</dt>
              <dd>{formatDateTime(order.shipped_at)}</dd>
            </>
          )}
          {order.delivered_at === null ? null : (
            <>
              <dt>Livrée le</dt>
              <dd>{formatDateTime(order.delivered_at)}</dd>
            </>
          )}
          {order.cancelled_at === null ? null : (
            <>
              <dt>Annulée le</dt>
              <dd>{formatDateTime(order.cancelled_at)}</dd>
            </>
          )}
          {order.completed_at === null ? null : (
            <>
              <dt>Terminée le</dt>
              <dd>{formatDateTime(order.completed_at)}</dd>
            </>
          )}
        </dl>
      </section>
      <OrderTimeline steps={orderTimelineSteps(order)} />
      <section class="card sk-card">
        <h2>Historique</h2>
        {order.timeline.length === 0 ? (
          <p class="muted">Aucun événement pour le moment.</p>
        ) : (
          <ol class="order-timeline">
            {order.timeline.map((event) => (
              <li class="order-timeline-item">
                <span class="order-timeline-label">
                  {ADMIN_TIMELINE_LABELS[event.type] ?? event.type}
                </span>
                <time class="order-timeline-date" datetime={new Date(event.at).toISOString()}>
                  {formatDateTime(event.at)}
                </time>
              </li>
            ))}
          </ol>
        )}
      </section>
    </Layout>
  );
}

export type AdminDisputesPageProps = AdminPageProps & {
  rows: DisputeDto[];
};

export function AdminDisputesPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
  rows,
}: AdminDisputesPageProps) {
  return (
    <Layout
      title="Litiges"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>Litiges</h1>
      <p class="lede">Tous les litiges ouverts, en cours de résolution ou résolus.</p>
      <div class="table-wrap sk-table-wrap" tabindex={0}>
        <table class="sk-table">
          <thead>
            <tr>
              <th scope="col">Commande</th>
              <th scope="col">Statut</th>
              <th scope="col">Motif</th>
              <th scope="col" class="sk-sticky-col">
                Ouvert le
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td class="empty-state" colspan={4}>
                  Aucun litige pour le moment.
                </td>
              </tr>
            ) : (
              rows.map((row) => (
                <tr>
                  <td>
                    <a href={`/litiges/${row.id}`}>{row.order.listing_title}</a>
                  </td>
                  <td>
                    <DisputeStatusBadge status={row.status} />
                  </td>
                  <td>
                    {disputeReasonLabel(row.reason)} · {disputeStatusLabel(row.status)}
                  </td>
                  <td class="sk-sticky-col">{formatDateTime(row.opened_at)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </Layout>
  );
}

const TRANSACTION_TYPE_LABELS: Record<string, string> = {
  WELCOME_BONUS_MAD: "Bonus de bienvenue (MAD)",
  DEMO_TOPUP_MAD: "Rechargement de démonstration (MAD)",
  BUY_AM: "Achat d'AM",
  SELL_AM: "Vente d'AM",
  LISTING_FEE: "Frais de publication",
  EDIT_FEE: "Frais de modification",
  REMOVAL_FEE: "Frais de retrait",
  OFFER_FEE: "Frais d'offre",
  OFFER_HOLD: "Retenue d'offre",
  OFFER_HOLD_RELEASE: "Libération de la retenue",
  OFFER_HOLD_DIFFERENCE: "Ajustement de la retenue",
  OFFER_HOLD_TO_ESCROW: "Retenue versée au séquestre",
  BUY_NOW_ESCROW: "Achat immédiat versé au séquestre",
  ESCROW_RELEASE: "Versement du séquestre au vendeur",
  ESCROW_REFUND: "Remboursement du séquestre",
  ESCROW_SPLIT: "Partage du séquestre",
  FEE_CREDIT: "Crédit de frais",
};

export type AdminLedgerPageProps = AdminPageProps & {
  accounts: AdminLedgerAccount[];
  transactions: AdminLedgerTransaction[];
  selectedType: string;
  previousHref: string | null;
  nextHref: string | null;
  accountsPreviousHref: string | null;
  accountsNextHref: string | null;
};

export function AdminLedgerPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
  accounts,
  transactions,
  selectedType,
  previousHref,
  nextHref,
  accountsPreviousHref,
  accountsNextHref,
}: AdminLedgerPageProps) {
  return (
    <Layout
      title="Registre"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>Registre</h1>
      <p class="lede">Comptes du registre et transactions équilibrées de la plateforme.</p>
      <section aria-labelledby="admin-ledger-accounts-title">
        <h2 id="admin-ledger-accounts-title">Comptes</h2>
        <div class="table-wrap sk-table-wrap" tabindex={0}>
          <table class="sk-table">
            <thead>
              <tr>
                <th scope="col">Propriétaire</th>
                <th scope="col">Type</th>
                <th scope="col">Devise</th>
                <th scope="col" class="sk-sticky-col">
                  Solde
                </th>
              </tr>
            </thead>
            <tbody>
              {accounts.length === 0 ? (
                <tr>
                  <td class="empty-state" colspan={4}>
                    Aucun compte.
                  </td>
                </tr>
              ) : (
                accounts.map((account) => (
                  <tr>
                    <td>
                      {account.owner_type} {account.owner_id}
                    </td>
                    <td>{account.kind}</td>
                    <td>{account.currency}</td>
                    <td class="sk-sticky-col">
                      {formatMinorAmount(account.balance, account.currency === "AM" ? "AM" : "MAD")}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        <Pagination
          label="Pagination des comptes"
          previousHref={accountsPreviousHref}
          nextHref={accountsNextHref}
        />
      </section>
      <section aria-labelledby="admin-ledger-transactions-title">
        <h2 id="admin-ledger-transactions-title">Transactions</h2>
        <form method="get" action="/admin/registre" class="filter-panel">
          <div class="filter-grid">
            <SelectField id="admin-ledger-type" label="Type" name="type">
              <option value="" selected={selectedType === ""}>
                Tous les types
              </option>
              {TRANSACTION_TYPES.map((type) => (
                <option value={type} selected={selectedType === type}>
                  {TRANSACTION_TYPE_LABELS[type] ?? type}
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
        <div class="table-wrap sk-table-wrap" tabindex={0}>
          <table class="sk-table">
            <thead>
              <tr>
                <th scope="col">Type</th>
                <th scope="col">Date</th>
                <th scope="col">Description</th>
                <th scope="col" class="sk-sticky-col">
                  Détail
                </th>
              </tr>
            </thead>
            <tbody>
              {transactions.length === 0 ? (
                <tr>
                  <td class="empty-state" colspan={4}>
                    Aucune transaction.
                  </td>
                </tr>
              ) : (
                transactions.map((transaction) => (
                  <tr>
                    <td>{transaction.type}</td>
                    <td>{formatDateTime(transaction.created_at)}</td>
                    <td>{transaction.description ?? "—"}</td>
                    <td class="sk-sticky-col">
                      <a href={`/admin/registre/${transaction.id}`}>Détail</a>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        <Pagination
          label="Pagination des transactions"
          previousHref={previousHref}
          nextHref={nextHref}
        />
      </section>
    </Layout>
  );
}

export type AdminLedgerDetailPageProps = AdminPageProps & {
  detail: AdminLedgerTransactionDetail;
};

export function AdminLedgerDetailPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
  detail,
}: AdminLedgerDetailPageProps) {
  const balanced = detail.entries.reduce((sum, entry) => sum + entry.amount, 0) === 0;
  return (
    <Layout
      title="Transaction du registre"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <p>
        <a href="/admin/registre">← Retour au registre</a>
      </p>
      <h1>Transaction du registre</h1>
      {balanced ? <Alert kind="success">Transaction équilibrée.</Alert> : null}
      <section class="card sk-card">
        <dl class="details">
          <dt>Type</dt>
          <dd>{detail.transaction.type}</dd>
          <dt>Date</dt>
          <dd>{formatDateTime(detail.transaction.created_at)}</dd>
          <dt>Description</dt>
          <dd>{detail.transaction.description ?? "—"}</dd>
          <dt>Référence</dt>
          <dd>
            {detail.transaction.reference_type} · {detail.transaction.reference_id}
          </dd>
        </dl>
      </section>
      <div class="table-wrap sk-table-wrap" tabindex={0}>
        <table class="sk-table">
          <thead>
            <tr>
              <th scope="col">Propriétaire</th>
              <th scope="col">Type</th>
              <th scope="col">Devise</th>
              <th scope="col" class="sk-sticky-col">
                Montant
              </th>
            </tr>
          </thead>
          <tbody>
            {detail.entries.map((entry) => (
              <tr>
                <td>
                  {entry.owner_type} {entry.owner_id}
                </td>
                <td>{entry.kind}</td>
                <td>{entry.currency}</td>
                <td class="sk-sticky-col">
                  {formatMinorAmount(entry.amount, entry.currency === "AM" ? "AM" : "MAD")}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Layout>
  );
}

export type AdminEmailsPageProps = AdminPageProps & {
  rows: AdminOutboxItem[];
  previousHref: string | null;
  nextHref: string | null;
};

export function AdminEmailsPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
  rows,
  previousHref,
  nextHref,
}: AdminEmailsPageProps) {
  return (
    <Layout
      title="E-mails"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>E-mails</h1>
      <p class="lede">Boîte d'envoi locale : les courriels simulés et leurs liens.</p>
      <div class="table-wrap sk-table-wrap" tabindex={0}>
        <table class="sk-table">
          <thead>
            <tr>
              <th scope="col">Destinataire</th>
              <th scope="col">Sujet</th>
              <th scope="col">Date</th>
              <th scope="col" class="sk-sticky-col">
                Lien
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td class="empty-state" colspan={4}>
                  Aucun e-mail.
                </td>
              </tr>
            ) : (
              rows.map((row) => (
                <tr>
                  <td>{row.to_email}</td>
                  <td>{row.subject}</td>
                  <td>{formatDateTime(row.created_at)}</td>
                  <td class="sk-sticky-col">
                    {row.token_link === null ? "—" : <a href={row.token_link}>Ouvrir le lien</a>}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      <Pagination label="Pagination des e-mails" previousHref={previousHref} nextHref={nextHref} />
    </Layout>
  );
}

export type AdminAuditFilters = {
  actor: string;
  action: string;
  entityType: string;
  entityId: string;
};

export type AdminAuditPageProps = AdminPageProps & {
  rows: AdminAuditItem[];
  filters: AdminAuditFilters;
  previousHref: string | null;
  nextHref: string | null;
};

export function AdminAuditPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
  rows,
  filters,
  previousHref,
  nextHref,
}: AdminAuditPageProps) {
  return (
    <Layout
      title="Audit"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>Audit</h1>
      <p class="lede">Journal des actions sensibles de la plateforme.</p>
      <form method="get" action="/admin/audit" class="filter-panel">
        <div class="filter-grid">
          <div class="field">
            <label for="admin-audit-actor">Acteur</label>
            <input id="admin-audit-actor" name="actor" type="text" value={filters.actor} />
          </div>
          <div class="field">
            <label for="admin-audit-action">Action</label>
            <input id="admin-audit-action" name="action" type="text" value={filters.action} />
          </div>
          <div class="field">
            <label for="admin-audit-entity-type">Type d'entité</label>
            <input
              id="admin-audit-entity-type"
              name="entity_type"
              type="text"
              value={filters.entityType}
            />
          </div>
          <div class="field">
            <label for="admin-audit-entity-id">Identifiant de l'entité</label>
            <input
              id="admin-audit-entity-id"
              name="entity_id"
              type="text"
              value={filters.entityId}
            />
          </div>
          <div class="filter-submit">
            <button class="sk-btn sk-btn--primary" type="submit">
              Filtrer
            </button>
          </div>
        </div>
      </form>
      <div class="table-wrap sk-table-wrap" tabindex={0}>
        <table class="sk-table">
          <thead>
            <tr>
              <th scope="col">Date</th>
              <th scope="col">Acteur</th>
              <th scope="col">Action</th>
              <th scope="col">Entité</th>
              <th scope="col" class="sk-sticky-col">
                Détail
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td class="empty-state" colspan={5}>
                  Aucun enregistrement d'audit.
                </td>
              </tr>
            ) : (
              rows.map((row) => (
                <tr>
                  <td>{formatDateTime(row.created_at)}</td>
                  <td>{row.actor_id ?? "—"}</td>
                  <td>{row.action}</td>
                  <td>
                    {row.entity_type} · {row.entity_id}
                  </td>
                  <td class="sk-sticky-col">
                    {row.metadata === null ? "—" : JSON.stringify(row.metadata)}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      <Pagination label="Pagination de l'audit" previousHref={previousHref} nextHref={nextHref} />
    </Layout>
  );
}
