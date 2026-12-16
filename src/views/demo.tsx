import { raw } from "hono/html";
import type { AuthUser } from "../services/auth.service.js";
// raw() is used only for constant French button labels below.
import { Alert } from "./components.js";
import { formatDateTime } from "./format.js";
import { Layout, type NavCounts, type WalletPill } from "./layout.js";

export const DEMO_ACCOUNTS = [
  { key: "admin", name: "Admin Souk" },
  { key: "amina", name: "Amina El Fassi" },
  { key: "youssef", name: "Youssef Bennani" },
  { key: "salma", name: "Salma Ait Ali" },
  { key: "karim", name: "Karim Haddad" },
  { key: "fatima", name: "Fatima Zahra" },
  { key: "mehdi", name: "Mehdi Alaoui" },
  { key: "nadia", name: "Nadia Berrada" },
] as const;

export function DemoAccountsPanel({ csrfToken }: { csrfToken: string }) {
  return (
    <section class="card sk-card demo-panel" aria-labelledby="demo-accounts-title">
      <h2 id="demo-accounts-title">Comptes de démonstration</h2>
      <p class="muted">Connectez-vous en un clic avec un compte de démonstration.</p>
      <div class="demo-accounts">
        {DEMO_ACCOUNTS.map((account) => (
          <form method="post" action={`/demo/login/${account.key}`}>
            <input type="hidden" name="csrf_token" value={csrfToken} />
            <button class="sk-btn sk-btn--secondary" type="submit">
              {account.name}
            </button>
          </form>
        ))}
      </div>
    </section>
  );
}

export type AdminDemoPageProps = {
  user: AuthUser;
  demoMode: boolean;
  demoNow: number;
  csrfToken: string;
  advanceHourKey: string;
  advanceDayKey: string;
  advanceWeekKey: string;
  clockResetKey: string;
  demoResetKey: string;
  errorMessage: string | null;
  walletPill?: WalletPill | undefined;
  navCounts?: NavCounts | undefined;
  currentPath?: string | undefined;
};

export function AdminDemoPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
  advanceHourKey,
  advanceDayKey,
  advanceWeekKey,
  clockResetKey,
  demoResetKey,
  errorMessage,
}: AdminDemoPageProps) {
  return (
    <Layout
      title="Démonstration"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <h1>Démonstration</h1>
      <p class="lede">Contrôlez l'horloge simulée et réinitialisez les données de démonstration.</p>
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      <section class="card sk-card" aria-labelledby="demo-clock-title">
        <h2 id="demo-clock-title">Horloge simulée</h2>
        <p class="demo-simulated-date">Date simulée : {formatDateTime(demoNow)}</p>
        <div class="stack">
          <form method="post" action="/admin/demo/avancer" class="actions">
            <input type="hidden" name="csrf_token" value={csrfToken} />
            <input type="hidden" name="idempotency_key" value={advanceHourKey} />
            <input type="hidden" name="unit" value="hours" />
            <input type="hidden" name="amount" value="1" />
            <button class="sk-btn sk-btn--primary" type="submit">
              {raw("Avancer d'1 heure")}
            </button>
          </form>
          <form method="post" action="/admin/demo/avancer" class="actions">
            <input type="hidden" name="csrf_token" value={csrfToken} />
            <input type="hidden" name="idempotency_key" value={advanceDayKey} />
            <input type="hidden" name="unit" value="days" />
            <input type="hidden" name="amount" value="1" />
            <button class="sk-btn sk-btn--primary" type="submit">
              {raw("Avancer d'1 jour")}
            </button>
          </form>
          <form method="post" action="/admin/demo/avancer" class="actions">
            <input type="hidden" name="csrf_token" value={csrfToken} />
            <input type="hidden" name="idempotency_key" value={advanceWeekKey} />
            <input type="hidden" name="unit" value="days" />
            <input type="hidden" name="amount" value="7" />
            <button class="sk-btn sk-btn--primary" type="submit">
              Avancer de 7 jours
            </button>
          </form>
          <form method="post" action="/admin/demo/horloge/reinitialiser" class="actions">
            <input type="hidden" name="csrf_token" value={csrfToken} />
            <input type="hidden" name="idempotency_key" value={clockResetKey} />
            <button class="sk-btn sk-btn--secondary" type="submit">
              {raw("Réinitialiser l'horloge")}
            </button>
          </form>
        </div>
      </section>
      <section class="card sk-card" aria-labelledby="demo-reset-title">
        <h2 id="demo-reset-title">Réinitialisation complète</h2>
        <p class="muted">
          Les données sont supprimées puis réinitialisées. Vous devrez vous reconnecter ensuite.
        </p>
        <form method="post" action="/admin/demo/reinitialiser" class="actions">
          <input type="hidden" name="csrf_token" value={csrfToken} />
          <input type="hidden" name="idempotency_key" value={demoResetKey} />
          <button
            class="sk-btn sk-btn--danger"
            type="submit"
            data-confirm="Réinitialiser complètement la démo ? Toutes les données actuelles seront perdues."
          >
            Réinitialiser la démo
          </button>
        </form>
      </section>
    </Layout>
  );
}
