import { formatAm, formatMad, fromMinor } from "../domain/money.js";
import type { AuthUser } from "../services/auth.service.js";
import type {
  WalletSummary,
  WalletTransaction,
  WalletTransactionPage,
} from "../services/wallet.service.js";
import { Alert, Button, Eyebrow, StatCard, TextField, Toast } from "./components.js";
import { formatDateTime } from "./format.js";
import { Layout, type NavCounts, type WalletPill } from "./layout.js";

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
  walletPill?: WalletPill | undefined;
  navCounts?: NavCounts | undefined;
  currentPath?: string | undefined;
};

function formatSignedAmount(transaction: WalletTransaction): string {
  const amount = fromMinor(Math.abs(transaction.amount));
  const formatted = transaction.currency === "MAD" ? formatMad(amount) : formatAm(amount);
  return `${transaction.amount < 0 ? "-" : "+"} ${formatted}`;
}

export function WalletLockedPage({
  walletPill,
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
}: {
  user: AuthUser;
  demoMode: boolean;
  demoNow?: number | undefined;
  csrfToken?: string | undefined;
  walletPill?: WalletPill | undefined;
  navCounts?: NavCounts | undefined;
  currentPath?: string | undefined;
}) {
  return (
    <Layout
      title="Portefeuille"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <Eyebrow>Trésorerie & parité</Eyebrow>
      <h1>Portefeuille</h1>
      <section class="card sk-card">
        <Alert kind="info">
          La vérification d'identité est requise pour accéder à votre portefeuille.
        </Alert>
        <p>
          <a class="sk-btn sk-btn--primary" href="/kyc">
            Vérifier mon identité
          </a>
        </p>
      </section>
    </Layout>
  );
}

export function WalletPage({
  navCounts,
  currentPath,

  user,
  demoMode,
  demoNow,
  csrfToken,
  summary,
  transactions,
  formKeys,
  successMessage,
  errorMessage,
  walletPill,
}: WalletPageProps) {
  return (
    <Layout
      title="Portefeuille"
      user={user}
      demoMode={demoMode}
      demoNow={demoNow}
      csrfToken={csrfToken}
      walletPill={walletPill}
      navCounts={navCounts}
      currentPath={currentPath}
    >
      <Eyebrow>Trésorerie & parité</Eyebrow>
      <h1>Portefeuille</h1>
      <p class="lede">Suivez vos soldes de démonstration et convertissez vos MAD en AM.</p>
      {successMessage === null ? null : <Toast>{successMessage}</Toast>}
      {errorMessage === null ? null : <Alert kind="error">{errorMessage}</Alert>}
      <Alert kind="info">
        Toutes les sommes de ce portefeuille sont fictives. Aucun paiement réel n'est effectué.
      </Alert>

      <section class="wallet-section" aria-labelledby="wallet-balances-title">
        <h2 id="wallet-balances-title">Soldes</h2>
        <div class="wallet-stats">
          <StatCard
            label="MAD disponible"
            accent="secondary"
            value={<span class="pop-balance">{formatMad(fromMinor(summary.mad_available))}</span>}
          />
          <StatCard
            label="AM disponible"
            accent="gold"
            value={<span class="pop-balance">{formatAm(fromMinor(summary.am_available))}</span>}
          />
          <StatCard
            label="AM retenu"
            accent="success"
            value={<span class="pop-balance">{formatAm(fromMinor(summary.am_held))}</span>}
          />
          <StatCard
            label="AM en séquestre"
            accent="primary"
            value={<span class="pop-balance">{formatAm(fromMinor(summary.am_escrow))}</span>}
          />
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
        <div
          class="table-wrap sk-table-wrap"
          tabindex={transactions.data.length === 0 ? undefined : 0}
        >
          <table
            class={transactions.data.length === 0 ? "wallet-table-empty sk-table" : "sk-table"}
          >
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
    <section class="card sk-card wallet-form-card" aria-labelledby="wallet-topup-title">
      <h3 id="wallet-topup-title">Recharger des MAD</h3>
      <p class="muted">Ajoutez de faux MAD pour tester vos conversions.</p>
      <form method="post" action="/portefeuille/recharger" class="stack">
        <input type="hidden" name="csrf_token" value={csrfToken} />
        <input type="hidden" name="idempotency_key" value={idempotencyKey} />
        <TextField
          id="wallet-topup-amount"
          label="Montant (MAD)"
          name="amount_mad"
          inputMode="decimal"
          autocomplete="off"
          required
        />
        <ul class="presets" aria-label="Montants suggérés">
          <li class="preset">100 MAD</li>
          <li class="preset">500 MAD</li>
          <li class="preset">1 000 MAD</li>
        </ul>
        <p class="fee-note">Aucun frais pour un rechargement de démonstration.</p>
        <Button>Ajouter des MAD de démonstration</Button>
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
    <section class="card sk-card wallet-form-card" aria-labelledby="wallet-buy-title">
      <h3 id="wallet-buy-title">Acheter des AM</h3>
      <p class="muted">Taux de démonstration : 1 AM = 1 MAD.</p>
      <form method="post" action="/portefeuille/acheter-am" class="stack">
        <input type="hidden" name="csrf_token" value={csrfToken} />
        <input type="hidden" name="idempotency_key" value={idempotencyKey} />
        <TextField
          id="wallet-buy-amount"
          label="Montant (MAD)"
          name="amount_mad"
          inputMode="decimal"
          autocomplete="off"
          required
        />
        <p class="fee-note">Frais de conversion : 1 AM.</p>
        <p class="fee-preview" data-wallet-preview="buy" hidden></p>
        <Button>Acheter des AM</Button>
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
    <section class="card sk-card wallet-form-card" aria-labelledby="wallet-sell-title">
      <h3 id="wallet-sell-title">Vendre des AM</h3>
      <p class="muted">Taux de démonstration : 1 AM = 1 MAD.</p>
      <form method="post" action="/portefeuille/vendre-am" class="stack">
        <input type="hidden" name="csrf_token" value={csrfToken} />
        <input type="hidden" name="idempotency_key" value={idempotencyKey} />
        <TextField
          id="wallet-sell-amount"
          label="Montant (AM)"
          name="amount_am"
          inputMode="decimal"
          autocomplete="off"
          required
        />
        <p class="fee-note">Frais de conversion : 1 AM.</p>
        <p class="fee-preview" data-wallet-preview="sell" hidden></p>
        <Button>Vendre des AM</Button>
      </form>
    </section>
  );
}
