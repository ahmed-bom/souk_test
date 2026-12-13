export function initDemoClock() {
  const element = document.querySelector("[data-demo-clock]");
  if (element === null) {
    return;
  }
  const simulatedStart = Number(element.dataset.demoClock);
  if (!Number.isFinite(simulatedStart)) {
    return;
  }
  const startedAt = Date.now();
  const formatter = new Intl.DateTimeFormat("fr-MA", {
    dateStyle: "long",
    timeStyle: "short",
  });
  const tick = () => {
    element.textContent = formatter.format(new Date(simulatedStart + (Date.now() - startedAt)));
  };
  // Keep the server-rendered text until the first minute tick.
  window.setInterval(tick, 60000);
}
