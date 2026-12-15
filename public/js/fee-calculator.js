// PLAN flat fees in minor units: offer 2 AM, buy-now 1 AM (wallet conversion stays 1 AM below).
const OFFER_FEE_MINOR = 200;
const BUY_NOW_FEE_MINOR = 100;

const AMOUNT_FORMAT = new Intl.NumberFormat("fr-MA", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function parseMinor(raw) {
  const normalized = raw.trim().replace(/\s/g, "").replace(",", ".");
  const value = Number.parseFloat(normalized);
  return Number.isFinite(value) ? Math.round(value * 100) : null;
}

function formatMinor(minor, currency) {
  return `${AMOUNT_FORMAT.format(minor / 100)} ${currency}`;
}

function initOfferCalculator() {
  const input = document.getElementById("offer-amount");
  if (input === null) {
    return;
  }
  const form = input.closest("form");
  if (form === null) {
    return;
  }
  const shippingMinor = Number.parseInt(form.dataset.shippingMinor ?? "0", 10) || 0;
  const askMinor = Number.parseInt(form.dataset.askMinor ?? "0", 10) || 0;
  const holdOut = form.querySelector("[data-offer-hold]");
  const totalOut = form.querySelector("[data-offer-total]");
  const savingsOut = form.querySelector("[data-offer-savings]");
  input.addEventListener("input", () => {
    const amountMinor = parseMinor(input.value);
    if (amountMinor === null || amountMinor < 0) {
      return;
    }
    const hold = amountMinor + shippingMinor;
    if (holdOut !== null) {
      holdOut.textContent = formatMinor(hold, "AM");
    }
    if (totalOut !== null) {
      totalOut.textContent = formatMinor(hold + OFFER_FEE_MINOR, "AM");
    }
    if (savingsOut !== null) {
      // Mirror SSR offerPreview: buy-now total (ask + shipping + buyNow fee) minus offer total (hold + offer fee).
      savingsOut.textContent = formatMinor(
        Math.max(0, askMinor + shippingMinor + BUY_NOW_FEE_MINOR - (hold + OFFER_FEE_MINOR)),
        "AM",
      );
    }
  });
}

function initWalletCalculator() {
  const specs = [
    { inputId: "wallet-buy-amount", preview: "buy", currency: "AM" },
    { inputId: "wallet-sell-amount", preview: "sell", currency: "MAD" },
  ];
  for (const spec of specs) {
    const input = document.getElementById(spec.inputId);
    const output = document.querySelector(`[data-wallet-preview="${spec.preview}"]`);
    if (input === null || output === null) {
      continue;
    }
    input.addEventListener("input", () => {
      const amountMinor = parseMinor(input.value);
      if (amountMinor === null || amountMinor <= 0) {
        output.hidden = true;
        output.textContent = "";
        return;
      }
      if (amountMinor <= 100) {
        output.hidden = false;
        output.textContent = "Montant insuffisant pour couvrir les frais de 1 AM.";
        return;
      }
      output.hidden = false;
      output.textContent = `Vous recevrez ${formatMinor(amountMinor - 100, spec.currency)} (frais : 1 AM).`;
    });
  }
}

export function initFeeCalculator() {
  initOfferCalculator();
  initWalletCalculator();
}
