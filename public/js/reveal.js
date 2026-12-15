export function initReveal() {
  // Elements carrying both hooks take the sk path only; the legacy path
  // below is reserved for [data-reveal] elements without [data-sk-reveal].
  const skEls = [...document.querySelectorAll("[data-sk-reveal]:not(.sk-reveal--in)")];
  const legacyEls = [
    ...document.querySelectorAll("[data-reveal]:not(.is-revealed):not([data-sk-reveal])"),
  ];
  if (skEls.length === 0 && legacyEls.length === 0) {
    return;
  }
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduced || !("IntersectionObserver" in window)) {
    for (const el of skEls) {
      el.classList.add("sk-reveal", "sk-reveal--in");
    }
    for (const el of legacyEls) {
      el.classList.add("is-revealed");
    }
    return;
  }

  if (skEls.length > 0) {
    for (const el of skEls) {
      el.classList.add("sk-reveal");
    }
    const skObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            entry.target.classList.add("sk-reveal--in");
            skObserver.unobserve(entry.target);
          }
        }
      },
      { rootMargin: "0px 0px -8% 0px", threshold: 0.08 },
    );
    for (const el of skEls) {
      skObserver.observe(el);
    }
  }

  if (legacyEls.length > 0) {
    // Reveal anything already in view synchronously so the entrance
    // animation-name is present on first paint after hydration.
    for (const el of legacyEls) {
      const rect = el.getBoundingClientRect();
      if (rect.bottom > 0 && rect.top < window.innerHeight) {
        el.classList.add("is-revealed");
      }
    }
    const legacyObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-revealed");
            legacyObserver.unobserve(entry.target);
          }
        }
      },
      { threshold: 0.1, rootMargin: "0px 0px 1200px 0px" },
    );
    for (const el of legacyEls) {
      if (!el.classList.contains("is-revealed")) {
        legacyObserver.observe(el);
      }
    }
  }
}
