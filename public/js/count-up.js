export function initCountUps() {
  const els = [...document.querySelectorAll("[data-count]")];
  if (els.length === 0) {
    return;
  }
  if (
    window.matchMedia("(prefers-reduced-motion: reduce)").matches ||
    !("requestAnimationFrame" in window)
  ) {
    return;
  }
  const fmt = new Intl.NumberFormat("fr-MA");
  for (const el of els) {
    const target = Number.parseInt(el.getAttribute("data-count") ?? "", 10) || 0;
    const t0 = performance.now();
    const dur = 480;
    const step = (now) => {
      const p = Math.min(1, (now - t0) / dur);
      const e = 1 - (1 - p) ** 3;
      el.textContent = fmt.format(Math.round(target * e));
      if (p < 1) {
        requestAnimationFrame(step);
      } else {
        el.textContent = fmt.format(target);
      }
    };
    requestAnimationFrame(step);
  }
}
