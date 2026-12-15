export function initDemoClock() {
  const elements = new Set(document.querySelectorAll("[data-demo-clock], #casablanca-clock"));
  for (const element of elements) {
    const simulatedStart = Number(element.dataset.demoClock);
    if (!Number.isFinite(simulatedStart)) {
      continue;
    }
    const startedAt = Date.now();
    const formatter = new Intl.DateTimeFormat("fr-MA", {
      timeZone: "Africa/Casablanca",
      dateStyle: "long",
      timeStyle: "short",
    });
    const tick = () => {
      element.textContent = formatter.format(new Date(simulatedStart + (Date.now() - startedAt)));
    };
    // Keep the server-rendered text until the first minute tick.
    window.setInterval(tick, 60000);
  }
}
