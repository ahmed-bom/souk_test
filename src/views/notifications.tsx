import type { AuthUser } from "../services/auth.service.js";
import type { NotificationDto } from "../services/notification.service.js";
import { Badge, Button, EmptyState, PaginationLinks } from "./components.js";
import { formatDateTime } from "./format.js";
import { Layout, type NavCounts, type WalletPill } from "./layout.js";

export type NotificationsPageProps = {
  user: AuthUser;
  demoMode: boolean;
  demoNow?: number | undefined;
  csrfToken: string;
  rows: NotificationDto[];
  unreadOnly: boolean;
  previousHref: string | null;
  nextHref: string | null;
  navCounts?: NavCounts | undefined;
  walletPill?: WalletPill | undefined;
  currentPath?: string | undefined;
};

export function NotificationsPage({
  walletPill,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
  rows,
  unreadOnly,
  previousHref,
  nextHref,
  navCounts,
}: NotificationsPageProps) {
  const hasUnread = rows.some((row) => row.read_at === null);
  return (
    <Layout
      title="Notifications"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      navCounts={navCounts}
      walletPill={walletPill}
      currentPath={currentPath}
    >
      <h1>Notifications</h1>
      <p class="lede">Suivez l'activité de votre compte, de la vérification aux commandes.</p>
      <div class="actions">
        {unreadOnly ? (
          <a class="sk-btn sk-btn--secondary" href="/notifications">
            Toutes les notifications
          </a>
        ) : (
          <a class="sk-btn sk-btn--secondary" href="/notifications?unread=true">
            Non lues uniquement
          </a>
        )}
        {hasUnread ? (
          <form method="post" action="/notifications/tout-lire">
            <input type="hidden" name="csrf_token" value={csrfToken} />
            <Button>Tout marquer comme lues</Button>
          </form>
        ) : null}
      </div>
      {rows.length === 0 ? (
        <EmptyState>
          {unreadOnly ? "Aucune notification non lue." : "Aucune notification."}
        </EmptyState>
      ) : (
        <ul class="offer-list">
          {rows.map((row) => {
            const unread = row.read_at === null;
            return (
              <li class="offer-card sk-card">
                <div class="offer-card-header">
                  <h2 class="offer-card-title">{row.title}</h2>
                  {unread ? <Badge tone="badge-pending">Non lue</Badge> : null}
                </div>
                <p>{row.body}</p>
                <p class="offer-card-meta">
                  {formatDateTime(row.created_at)}
                  {row.link === null ? null : (
                    <>
                      {" · "}
                      <a href={row.link}>Voir</a>
                    </>
                  )}
                </p>
                {unread ? (
                  <div class="offer-card-actions">
                    <form method="post" action={`/notifications/${row.id}/lire`}>
                      <input type="hidden" name="csrf_token" value={csrfToken} />
                      {unreadOnly ? <input type="hidden" name="unread" value="true" /> : null}
                      <Button variant="secondary" compact>
                        Marquer comme lue
                      </Button>
                    </form>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {previousHref === null && nextHref === null ? null : (
        <PaginationLinks
          label="Pagination des notifications"
          previousHref={previousHref}
          nextHref={nextHref}
          previousText="Précédent"
          nextText="Suivant"
        />
      )}
    </Layout>
  );
}
