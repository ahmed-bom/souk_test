import type { AuthUser } from "../services/auth.service.js";
import type { NotificationDto } from "../services/notification.service.js";
import { formatDateTime } from "./format.js";
import { Layout } from "./layout.js";

export type NotificationsPageProps = {
  user: AuthUser;
  demoMode: boolean;
  demoNow?: number | undefined;
  csrfToken: string;
  rows: NotificationDto[];
  unreadOnly: boolean;
  previousHref: string | null;
  nextHref: string | null;
};

export function NotificationsPage({
  user,
  demoMode,
  demoNow,
  csrfToken,
  rows,
  unreadOnly,
  previousHref,
  nextHref,
}: NotificationsPageProps) {
  const hasUnread = rows.some((row) => row.read_at === null);
  return (
    <Layout title="Notifications" user={user} demoMode={demoMode} demoNow={demoNow}>
      <h1>Notifications</h1>
      <p class="lede">Suivez l'activité de votre compte, de la vérification aux commandes.</p>
      <div class="actions">
        {unreadOnly ? (
          <a class="button button-secondary" href="/notifications">
            Toutes les notifications
          </a>
        ) : (
          <a class="button button-secondary" href="/notifications?unread=true">
            Non lues uniquement
          </a>
        )}
        {hasUnread ? (
          <form method="post" action="/notifications/tout-lire">
            <input type="hidden" name="csrf_token" value={csrfToken} />
            <button class="button" type="submit">
              Tout marquer comme lues
            </button>
          </form>
        ) : null}
      </div>
      {rows.length === 0 ? (
        <div class="card empty-state">
          <p>{unreadOnly ? "Aucune notification non lue." : "Aucune notification."}</p>
        </div>
      ) : (
        <ul class="offer-list">
          {rows.map((row) => {
            const unread = row.read_at === null;
            return (
              <li class="offer-card">
                <div class="offer-card-header">
                  <h2 class="offer-card-title">{row.title}</h2>
                  {unread ? <span class="badge badge-pending">Non lue</span> : null}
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
                      <button class="button button-secondary button-compact" type="submit">
                        Marquer comme lue
                      </button>
                    </form>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {previousHref === null && nextHref === null ? null : (
        <nav class="pagination" aria-label="Pagination des notifications">
          {previousHref === null ? (
            <span />
          ) : (
            <a class="button button-secondary" href={previousHref} rel="prev">
              Précédent
            </a>
          )}
          {nextHref === null ? (
            <span />
          ) : (
            <a class="button button-secondary" href={nextHref} rel="next">
              Suivant
            </a>
          )}
        </nav>
      )}
    </Layout>
  );
}
