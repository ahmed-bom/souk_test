import { formatAm, formatMad, fromMinor } from "../domain/money.js";
import type { AuthUser } from "../services/auth.service.js";
import type {
  WalletSummary,
  WalletTransaction,
  WalletTransactionPage,
} from "../services/wallet.service.js";
import { Alert } from "./components.js";
import { formatDateTime } from "./format.js";
import { Layout } from "./layout.js";

export type WalletFormKeys = {
  topUp: string;
  buyAm: string;
  sellAm: string;
};

export type WalletPageProps = {
  user: AuthUser;
  demoMode: boolean;
  demoNow?: number | undefined;
  csrfToken: string;
  summary: WalletSummary;
  transactions: WalletTransactionPage;
  formKeys: WalletFormKeys;
  successMessage: string | null;
  errorMessage: string | null;
};

function formatSignedAmount(transaction: WalletTransaction): string {
  const amount = fromMinor(Math.abs(transaction.amount));
  const formatted = transaction.currency === "MAD" ? formatMad(amount) : formatAm(amount);
  return `${transaction.amount < 0 ? "-" : "+"} ${formatted}`;
}

export function WalletLockedPage({
  user,
  demoMode,
  demoNow,
}: {
  user: AuthUser;
  demoMode: boolean;
  demoNow?: number | undefined;
}) {
  return (
    <Layout title="Portefeuille" user={user} demoMode={demoMode} demoNow={demoNow}>
      <h1>Portefeuille</h1>
      <section class="auth-panel">
        <Alert kind="info">
          La vérification d'identité est requise pour accéder à votre portefeuille.
        </Alert>
        <p>
          <a class="button" href="/kyc">
            Vérifier mon identité
          </a>
        </p>
      </section>
    </Layout>
  );
}

export function WalletPage({
  user,
  demoMode,
  demoNow,
  csrfToken,
  summary,
  transactions,
  formKeys,
  successMessage,
  errorMessage,
}: WalletPageProps) {
  return (
    <Layout title="Portefeuille" user={user} demoMode={demoMode} demoNow={demoNow}>
      <h1>Portefeuille</h1>
      <p class="lede">Suivez vos soldes de démonstration et convertissez vos MAD en AM.</p>
      {successMessage === null ? null : <Alert kind="success">{successMessage}</Alert>}
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      <Alert kind="info">
        Toutes les sommes de ce portefeuille sont fictives. Aucun paiement réel n'est effectué.
      </Alert>

      <section class="wallet-section" aria-labelledby="wallet-balances-title">
        <h2 id="wallet-balances-title">Soldes</h2>
        <div class="wallet-stats">
          <article class="stat-card">
            <span class="stat-label">MAD disponible</span>
            <p class="stat-value">{formatMad(fromMinor(summary.mad_available))}</p>
          </article>
          <article class="stat-card">
            <span class="stat-label">AM disponible</span>
            <p class="stat-value">{formatAm(fromMinor(summary.am_available))}</p>
          </article>
          <article class="stat-card">
            <span class="stat-label">AM retenu</span>
            <p class="stat-value">{formatAm(fromMinor(summary.am_held))}</p>
          </article>
          <article class="stat-card">
            <span class="stat-label">AM en séquestre</span>
            <p class="stat-value">{formatAm(fromMinor(summary.am_escrow))}</p>
          </article>
        </div>
      </section>

      <section class="wallet-section" aria-labelledby="wallet-actions-title">
        <h2 id="wallet-actions-title">Recharger et convertir</h2>
        <div class="wallet-forms">
          <WalletTopUpForm csrfToken={csrfToken} idempotencyKey={formKeys.topUp} />
          <WalletBuyForm csrfToken={csrfToken} idempotencyKey={formKeys.buyAm} />
          <WalletSellForm csrfToken={csrfToken} idempotencyKey={formKeys.sellAm} />
        </div>
      </section>

      <section class="wallet-section" aria-labelledby="wallet-transactions-title">
        <h2 id="wallet-transactions-title">Transactions récentes</h2>
        <p class="muted">
          {transactions.total === 1
            ? "1 transaction au total."
            : `${transactions.total} transactions au total.`}
        </p>
        <div class="table-wrap">
          <table class={transactions.data.length === 0 ? "wallet-table-empty" : undefined}>
            <thead>
              <tr>
                <th scope="col">Date</th>
                <th scope="col">Description</th>
                <th scope="col">Montant</th>
              </tr>
            </thead>
            <tbody>
              {transactions.data.length === 0 ? (
                <tr>
                  <td class="empty-state" colspan={3}>
                    Aucune transaction pour le moment.
                  </td>
                </tr>
              ) : (
                transactions.data.map((transaction) => (
                  <tr>
                    <td>{formatDateTime(transaction.created_at)}</td>
                    <td>{transaction.description ?? transaction.type}</td>
                    <td class="transaction-amount">{formatSignedAmount(transaction)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </Layout>
  );
}

function WalletTopUpForm({
  csrfToken,
  idempotencyKey,
}: {
  csrfToken: string;
  idempotencyKey: string;
}) {
  return (
    <section class="card wallet-form-card" aria-labelledby="wallet-topup-title">
      <h3 id="wallet-topup-title">Recharger des MAD</h3>
      <p class="muted">Ajoutez de faux MAD pour tester vos conversions.</p>
      <form method="post" action="/portefeuille/recharger" class="stack">
        <input type="hidden" name="csrf_token" value={csrfToken} />
        <input type="hidden" name="idempotency_key" value={idempotencyKey} />
        <div class="field">
          <label for="wallet-topup-amount">Montant (MAD)</label>
          <input
            id="wallet-topup-amount"
            name="amount_mad"
            type="text"
            inputmode="decimal"
            autocomplete="off"
            required
          />
        </div>
        <ul class="presets" aria-label="Montants suggérés">
          <li class="preset">100 MAD</li>
          <li class="preset">500 MAD</li>
          <li class="preset">1 000 MAD</li>
        </ul>
        <p class="fee-note">Aucun frais pour un rechargement de démonstration.</p>
        <button class="button" type="submit">
          Ajouter des MAD de démonstration
        </button>
      </form>
    </section>
  );
}

function WalletBuyForm({
  csrfToken,
  idempotencyKey,
}: {
  csrfToken: string;
  idempotencyKey: string;
}) {
  return (
    <section class="card wallet-form-card" aria-labelledby="wallet-buy-title">
      <h3 id="wallet-buy-title">Acheter des AM</h3>
      <p class="muted">Taux de démonstration : 1 AM = 1 MAD.</p>
      <form method="post" action="/portefeuille/acheter-am" class="stack">
        <input type="hidden" name="csrf_token" value={csrfToken} />
        <input type="hidden" name="idempotency_key" value={idempotencyKey} />
        <div class="field">
          <label for="wallet-buy-amount">Montant (MAD)</label>
          <input
            id="wallet-buy-amount"
            name="amount_mad"
            type="text"
            inputmode="decimal"
            autocomplete="off"
            required
          />
        </div>
        <p class="fee-note">Frais de conversion : 1 AM.</p>
        <button class="button" type="submit">
          Acheter des AM
        </button>
      </form>
    </section>
  );
}

function WalletSellForm({
  csrfToken,
  idempotencyKey,
}: {
  csrfToken: string;
  idempotencyKey: string;
}) {
  return (
    <section class="card wallet-form-card" aria-labelledby="wallet-sell-title">
      <h3 id="wallet-sell-title">Vendre des AM</h3>
      <p class="muted">Taux de démonstration : 1 AM = 1 MAD.</p>
      <form method="post" action="/portefeuille/vendre-am" class="stack">
        <input type="hidden" name="csrf_token" value={csrfToken} />
        <input type="hidden" name="idempotency_key" value={idempotencyKey} />
        <div class="field">
          <label for="wallet-sell-amount">Montant (AM)</label>
          <input
            id="wallet-sell-amount"
            name="amount_am"
            type="text"
            inputmode="decimal"
            autocomplete="off"
            required
          />
        </div>
        <p class="fee-note">Frais de conversion : 1 AM.</p>
        <button class="button" type="submit">
          Vendre des AM
        </button>
      </form>
    </section>
  );
}
