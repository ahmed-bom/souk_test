export function initCountUps() {
  // The header wallet pill is SSR-final (no data-count); only hero stats count.
  const els = [...document.querySelectorAll(".sk-stat-num[data-count]")];
  if (els.length === 0) {
    return;
  }
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduced) {
    return;
  }
  // A flash toast on load signals a balance change: pop the wallet pill
  // once (SSR analogue of the ex triggerBalancePop).
  if (document.querySelector(".toast") !== null) {
    const pill = document.getElementById("header-wallet-pill");
    if (pill !== null) {
      pill.classList.add("pop-balance");
    }
  }
  if (!("requestAnimationFrame" in window)) {
    return;
  }
  const intFmt = new Intl.NumberFormat("fr-MA", { maximumFractionDigits: 0 });
  const minorFmt = new Intl.NumberFormat("fr-MA", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const animate = (el) => {
    const target = Number.parseInt(el.getAttribute("data-count") ?? "", 10) || 0;
    const isMinor = el.getAttribute("data-count-format") === "minor";
    const format = (value) => (isMinor ? minorFmt.format(value / 100) : intFmt.format(value));
    // Durations mirror the ex sources: header countUp 600ms, stat counters 1350ms.
    const dur = isMinor ? 600 : 1350;
    const t0 = performance.now();
    const step = (now) => {
      const p = Math.min(1, (now - t0) / dur);
      const e = 1 - (1 - p) ** 3;
      el.textContent = format(Math.round(target * e));
      if (p < 1) {
        requestAnimationFrame(step);
      } else {
        el.textContent = format(target);
      }
    };
    requestAnimationFrame(step);
  };
  if (!("IntersectionObserver" in window)) {
    for (const el of els) {
      animate(el);
    }
    return;
  }
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          animate(entry.target);
          observer.unobserve(entry.target);
        }
      }
    },
    { threshold: 0.1 },
  );
  for (const el of els) {
    observer.observe(el);
  }
}
