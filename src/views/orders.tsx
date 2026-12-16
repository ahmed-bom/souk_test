import { formatAm, fromMinor } from "../domain/money.js";
import type { OrderStatusLabel } from "../domain/order.js";
import type { AuthUser } from "../services/auth.service.js";
import type { OrderDetail, OrderListItem } from "../services/order.service.js";
import {
  Alert,
  Badge,
  EmptyState,
  Eyebrow,
  OrderTimeline,
  type OrderTimelineStep,
} from "./components.js";
import { DisputeStatusBadge, disputeReasonLabel, formatRating } from "./disputes.js";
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

export const ORDER_STATUS_LABELS: Record<OrderStatusLabel, string> = {
  funded: "Séquestre",
  shipped: "Expédiée",
  delivered: "Livrée",
  disputed: "Litige",
  refunded: "Remboursée",
  completed: "Terminée",
  split: "Partagée",
  cancelled: "Annulée",
};

const ORDER_STATUS_BADGE_CLASSES: Record<OrderStatusLabel, string> = {
  funded: "badge-order-funded",
  shipped: "badge-order-shipped",
  delivered: "badge-order-delivered",
  disputed: "badge-order-disputed",
  refunded: "badge-order-refunded",
  completed: "badge-order-completed",
  split: "badge-order-split",
  cancelled: "badge-order-cancelled",
};

const TIMELINE_LABELS: Record<string, string> = {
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

function timelineLabel(type: string): string {
  return TIMELINE_LABELS[type] ?? "Événement de commande";
}

export function OrderStatusBadge({ status }: { status: OrderStatusLabel }) {
  return <Badge tone={ORDER_STATUS_BADGE_CLASSES[status]}>{ORDER_STATUS_LABELS[status]}</Badge>;
}

const TIMELINE_STEP_LABELS = ["Commande financée", "Expédiée", "Livrée", "Terminée"] as const;

/**
 * Status progress steps for the order detail pages. Mapping from
 * `order.status` (lowercase labels): funded/shipped/delivered advance one
 * step at a time; disputed freezes on "Livrée"; split ends on "Terminée"
 * with the dispute-resolution meta; completed is all done; cancelled and
 * refunded restart on the first step with the status label as meta.
 */
export function orderTimelineSteps(order: OrderDetail): OrderTimelineStep[] {
  const steps = (states: OrderTimelineStep["state"][], metas: (string | undefined)[] = []) =>
    TIMELINE_STEP_LABELS.map((label, index) => ({
      label,
      state: states[index] ?? "todo",
      meta: metas[index],
    }));
  switch (order.status) {
    case "funded":
      return steps(["active", "todo", "todo", "todo"]);
    case "shipped":
      return steps(["done", "active", "todo", "todo"]);
    case "delivered":
    case "disputed":
      return steps(["done", "done", "active", "todo"]);
    case "split":
      return steps(
        ["done", "done", "done", "active"],
        [undefined, undefined, undefined, "Litige résolu"],
      );
    case "completed":
      return steps(["done", "done", "done", "done"]);
    case "cancelled":
    case "refunded":
      return steps(["active", "todo", "todo", "todo"], [ORDER_STATUS_LABELS[order.status]]);
    default:
      return steps(["active", "todo", "todo", "todo"]);
  }
}

type OrderListPageProps = CommonPageProps & {
  role: "buyer" | "seller";
  rows: OrderListItem[];
};

export function OrderListPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
  role,
  rows,
}: OrderListPageProps) {
  const isBuyer = role === "buyer";
  return (
    <Layout
      title={isBuyer ? "Mes commandes" : "Commandes reçues"}
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <Eyebrow>Contrats actifs</Eyebrow>
      <h1>{isBuyer ? "Mes commandes" : "Commandes reçues"}</h1>
      <p class="lede">
        {isBuyer
          ? "Suivez vos achats, de la mise sous séquestre à la réception."
          : "Suivez les commandes reçues sur vos annonces et expédiez-les dans les délais."}
      </p>
      {rows.length === 0 ? (
        <EmptyState>
          {isBuyer ? "Aucune commande pour le moment." : "Aucune commande reçue pour le moment."}
        </EmptyState>
      ) : (
        <ul class="order-list">
          {rows.map((order) => (
            <li class="order-card sk-card">
              <div class="order-card-header">
                <h2 class="order-card-title">
                  <a href={`/commandes/${order.id}`}>{order.listing_title}</a>
                </h2>
                <OrderStatusBadge status={order.status} />
              </div>
              <p class="order-card-meta">
                {isBuyer ? `Vendeur : ${order.seller_name}` : `Acheteur : ${order.buyer_name}`} ·{" "}
                {formatAm(fromMinor(order.total_am))} · {formatDateTime(order.created_at)}
              </p>
            </li>
          ))}
        </ul>
      )}
    </Layout>
  );
}

type OrderDetailPageProps = CommonPageProps & {
  order: OrderDetail;
  canShip: boolean;
  canConfirm: boolean;
  canCancel: boolean;
  canDispute: boolean;
  canReview: boolean;
  csrfToken: string;
  shipKey: string;
  confirmKey: string;
  flashMessage: string | null;
  errorMessage: string | null;
};

export function OrderDetailPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  order,
  canShip,
  canConfirm,
  canCancel,
  canDispute,
  canReview,
  csrfToken,
  shipKey,
  confirmKey,
  flashMessage,
  errorMessage,
}: OrderDetailPageProps) {
  const hasActions = canShip || canConfirm || canCancel || canDispute || canReview;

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
      <h1>Commande</h1>
      {flashMessage === null ? null : <Alert kind="success">{flashMessage}</Alert>}
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      <section class="card sk-card">
        <div class="status-heading">
          <h2 class="order-card-title">
            <a href={`/annonces/${order.listing_id}`}>{order.listing_title}</a>
          </h2>
          <OrderStatusBadge status={order.status} />
        </div>
        <p class="muted">Commandé le {formatDateTime(order.created_at)}</p>
        <dl class="price-list">
          <div class="price-row">
            <dt>Prix de l'article</dt>
            <dd>{formatAm(fromMinor(order.item_price_am))}</dd>
          </div>
          <div class="price-row">
            <dt>Frais de livraison</dt>
            <dd>{order.shipping_am === 0 ? "Gratuite" : formatAm(fromMinor(order.shipping_am))}</dd>
          </div>
          <div class="price-row">
            <dt>Total</dt>
            <dd>{formatAm(fromMinor(order.total_am))}</dd>
          </div>
          <div class="price-row">
            <dt>Frais de service</dt>
            <dd>{formatAm(fromMinor(order.fee_am))}</dd>
          </div>
          <div class="price-row">
            <dt>Séquestre</dt>
            <dd>{formatAm(fromMinor(order.escrow_am))}</dd>
          </div>
          {order.carrier === null ? null : (
            <div class="price-row">
              <dt>Transporteur</dt>
              <dd>{order.carrier}</dd>
            </div>
          )}
          {order.tracking_number === null ? null : (
            <div class="price-row">
              <dt>Numéro de suivi</dt>
              <dd>{order.tracking_number}</dd>
            </div>
          )}
          {order.shipped_at === null ? null : (
            <div class="price-row">
              <dt>Expédiée le</dt>
              <dd>{formatDateTime(order.shipped_at)}</dd>
            </div>
          )}
          {order.delivered_at === null ? null : (
            <div class="price-row">
              <dt>Livrée le</dt>
              <dd>{formatDateTime(order.delivered_at)}</dd>
            </div>
          )}
          {order.dispute_window_ends_at === null || order.delivered_at === null ? null : (
            <div class="price-row">
              <dt>Litige possible jusqu'au</dt>
              <dd>{formatDateTime(order.dispute_window_ends_at)}</dd>
            </div>
          )}
          {order.cancelled_at === null ? null : (
            <div class="price-row">
              <dt>Annulée le</dt>
              <dd>{formatDateTime(order.cancelled_at)}</dd>
            </div>
          )}
          {order.completed_at === null ? null : (
            <div class="price-row">
              <dt>Terminée le</dt>
              <dd>{formatDateTime(order.completed_at)}</dd>
            </div>
          )}
        </dl>
      </section>
      <section class="card sk-card">
        <h2>Parties</h2>
        <dl class="details">
          <dt>Vendeur</dt>
          <dd>
            <span class="order-party-name">{order.seller.name}</span>
            <span class="order-party-email">{order.seller.email}</span>
          </dd>
          <dt>Acheteur</dt>
          <dd>
            <span class="order-party-name">{order.buyer.name}</span>
            <span class="order-party-email">{order.buyer.email}</span>
          </dd>
        </dl>
      </section>
      {hasActions ? (
        <section class="card sk-card">
          <h2>Actions</h2>
          {canShip ? (
            <form method="post" action={`/commandes/${order.id}/expedier`} class="stack">
              <input type="hidden" name="csrf_token" value={csrfToken} />
              <input type="hidden" name="idempotency_key" value={shipKey} />
              <div class="field">
                <label for="carrier">Transporteur</label>
                <input
                  id="carrier"
                  name="carrier"
                  type="text"
                  autocomplete="off"
                  maxlength={80}
                  required
                />
              </div>
              <div class="field">
                <label for="tracking-number">Numéro de suivi</label>
                <input
                  id="tracking-number"
                  name="tracking_number"
                  type="text"
                  autocomplete="off"
                  maxlength={120}
                  required
                />
              </div>
              <button class="sk-btn sk-btn--primary" type="submit">
                Expédier
              </button>
            </form>
          ) : null}
          {canConfirm || canCancel || canDispute || canReview ? (
            <div class="order-actions">
              {canConfirm ? (
                <form method="post" action={`/commandes/${order.id}/confirmer`}>
                  <input type="hidden" name="csrf_token" value={csrfToken} />
                  <input type="hidden" name="idempotency_key" value={confirmKey} />
                  <button class="sk-btn sk-btn--primary" type="submit">
                    Confirmer la réception
                  </button>
                </form>
              ) : null}
              {canCancel ? (
                <a class="sk-btn sk-btn--secondary" href={`/commandes/${order.id}/annuler`}>
                  Annuler la commande
                </a>
              ) : null}
              {canDispute ? (
                <a class="sk-btn sk-btn--primary" href={`/commandes/${order.id}/litige`}>
                  Ouvrir un litige
                </a>
              ) : null}
              {canReview ? (
                <a class="sk-btn sk-btn--primary" href={`/commandes/${order.id}/avis`}>
                  Laisser un avis
                </a>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}
      {order.dispute === null ? null : (
        <section class="card sk-card">
          <div class="status-heading">
            <h2>Litige</h2>
            <DisputeStatusBadge status={order.dispute.status} />
          </div>
          <dl class="details">
            <dt>Motif</dt>
            <dd>{disputeReasonLabel(order.dispute.reason)}</dd>
            <dt>Description</dt>
            <dd>{order.dispute.description}</dd>
            {order.dispute.resolution_note === null ? null : (
              <>
                <dt>Note de résolution</dt>
                <dd>{order.dispute.resolution_note}</dd>
              </>
            )}
          </dl>
          <p>
            <a class="sk-btn sk-btn--secondary" href={`/litiges/${order.dispute.id}`}>
              Voir le litige
            </a>
          </p>
        </section>
      )}
      {order.review === null ? null : (
        <section class="card sk-card">
          <h2>Avis de l'acheteur</h2>
          <p class="seller-rating">{formatRating(order.review.rating)}</p>
          {order.review.comment === null ? null : <p>{order.review.comment}</p>}
          <p class="muted">Publié le {formatDateTime(order.review.created_at)}</p>
        </section>
      )}
      <OrderTimeline steps={orderTimelineSteps(order)} />
      <section class="card sk-card">
        <h2>Historique</h2>
        {order.timeline.length === 0 ? (
          <p class="muted">Aucun événement pour le moment.</p>
        ) : (
          <ol class="order-timeline">
            {order.timeline.map((event) => (
              <li class="order-timeline-item">
                <span class="order-timeline-label">{timelineLabel(event.type)}</span>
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

type OrderCancelPageProps = CommonPageProps & {
  order: OrderDetail;
  canConfirm: boolean;
  csrfToken: string;
  idempotencyKey: string;
  errorMessage: string | null;
};

export function OrderCancelPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  order,
  canConfirm,
  csrfToken,
  idempotencyKey,
  errorMessage,
}: OrderCancelPageProps) {
  return (
    <Layout
      title="Annuler la commande"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>Annuler la commande</h1>
      <p class="lede">{order.listing_title}</p>
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      <section class="card sk-card">
        <div class="status-heading">
          <h2 class="order-card-title">{order.listing_title}</h2>
          <OrderStatusBadge status={order.status} />
        </div>
        <dl class="price-list">
          <div class="price-row">
            <dt>Total</dt>
            <dd>{formatAm(fromMinor(order.total_am))}</dd>
          </div>
          <div class="price-row">
            <dt>Séquestre</dt>
            <dd>{formatAm(fromMinor(order.escrow_am))}</dd>
          </div>
        </dl>
        <p>
          L'annulation rembourse le montant sous séquestre sur votre portefeuille. Les frais de
          service restent acquis à la plateforme.
        </p>
        {canConfirm ? null : <Alert kind="info">Cette commande ne peut plus être annulée.</Alert>}
        <form method="post" action={`/commandes/${order.id}/annuler`} class="stack">
          <input type="hidden" name="csrf_token" value={csrfToken} />
          <input type="hidden" name="idempotency_key" value={idempotencyKey} />
          <button class="sk-btn sk-btn--danger" type="submit" disabled={!canConfirm}>
            Confirmer l'annulation
          </button>
        </form>
        <p>
          <a class="sk-btn sk-btn--secondary" href={`/commandes/${order.id}`}>
            Retour à la commande
          </a>
        </p>
      </section>
    </Layout>
  );
}
