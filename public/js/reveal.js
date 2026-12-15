export function initReveal() {
  const els = [...document.querySelectorAll("[data-reveal]:not(.is-revealed)")];
  if (els.length === 0) {
    return;
  }
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduced || !("IntersectionObserver" in window)) {
    for (const el of els) {
      el.classList.add("is-revealed");
    }
    return;
  }
  // Reveal anything already in view synchronously so the entrance
  // animation-name is present on first paint after hydration.
  for (const el of els) {
    const rect = el.getBoundingClientRect();
    if (rect.bottom > 0 && rect.top < window.innerHeight) {
      el.classList.add("is-revealed");
    }
  }
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          entry.target.classList.add("is-revealed");
          observer.unobserve(entry.target);
        }
      }
    },
    { threshold: 0.1, rootMargin: "0px 0px 1200px 0px" },
  );
  for (const el of els) {
    if (!el.classList.contains("is-revealed")) {
      observer.observe(el);
    }
  }
}
