export function initParallax() {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    return;
  }
  const hero = document.querySelector(".hero-night");
  if (hero === null) {
    return;
  }
  const layers = [...hero.querySelectorAll("[data-parallax]")];
  if (layers.length === 0) {
    return;
  }
  let rafId = null;
  let nextX = 0;
  let nextY = 0;
  const apply = () => {
    rafId = null;
    for (const layer of layers) {
      const k = Number.parseFloat(layer.getAttribute("data-parallax") ?? "") || 0.2;
      layer.style.transform = `translate3d(${(nextX * k * 28).toFixed(1)}px, ${(nextY * k * 22).toFixed(1)}px, 0)`;
    }
  };
  const schedule = () => {
    if (rafId === null) {
      rafId = requestAnimationFrame(apply);
    }
  };
  hero.addEventListener(
    "pointermove",
    (event) => {
      // Fine pointers only: ignore touch/pen parallax sources.
      if (event.pointerType && event.pointerType !== "mouse") {
        return;
      }
      const rect = hero.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) {
        return;
      }
      nextX = (event.clientX - rect.left) / rect.width - 0.5;
      nextY = (event.clientY - rect.top) / rect.height - 0.5;
      schedule();
    },
    { passive: true },
  );
  hero.addEventListener("pointerleave", () => {
    nextX = 0;
    nextY = 0;
    schedule();
  });
}
