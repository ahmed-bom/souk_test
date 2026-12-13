function countdownLabel(targetMs, nowMs) {
  const diff = targetMs - nowMs;
  if (diff <= 0) {
    return "Expirée";
  }
  const totalMinutes = Math.floor(diff / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) {
    return `Expire dans ${days} j ${hours} h`;
  }
  if (hours > 0) {
    return `Expire dans ${hours} h ${String(minutes).padStart(2, "0")} min`;
  }
  return `Expire dans ${minutes} min`;
}

export function initCountdowns() {
  const elements = document.querySelectorAll("[data-countdown]");
  for (const element of elements) {
    const targetMs = Date.parse(element.dataset.countdown ?? "");
    if (Number.isNaN(targetMs)) {
      continue;
    }
    const update = () => {
      element.textContent = countdownLabel(targetMs, Date.now());
    };
    update();
    window.setInterval(update, 30000);
  }
}
