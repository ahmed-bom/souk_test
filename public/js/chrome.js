function initAriaCurrent() {
  const path = window.location.pathname;
  for (const link of document.querySelectorAll(".nav-list a[href]")) {
    const href = link.getAttribute("href");
    if (href === null) {
      continue;
    }
    let current = href === path;
    if (!current && href === "/annonces" && path.startsWith("/annonces/")) {
      current = true;
    }
    if (!current && href === "/vendre" && path.startsWith("/vendre/")) {
      current = true;
    }
    if (!current && href === "/admin" && path.startsWith("/admin/")) {
      current = true;
    }
    if (current) {
      link.setAttribute("aria-current", "page");
    } else {
      link.removeAttribute("aria-current");
    }
  }
}

function initMobileNav() {
  const details = document.querySelector(".nav-details");
  if (details === null) {
    return;
  }
  // A closed <details> prunes its links from the accessibility tree even
  // when CSS paints them, so on wide viewports progressively set `open`
  // (the summary toggle is hidden there by CSS at >=769px).
  const wide = window.matchMedia("(min-width: 769px)");
  const syncOpen = () => {
    details.open = wide.matches;
  };
  syncOpen();
  if (typeof wide.addEventListener === "function") {
    wide.addEventListener("change", syncOpen);
  }
  document.addEventListener("keydown", (event) => {
    if (wide.matches || event.key !== "Escape" || !details.open) {
      return;
    }
    details.open = false;
    const summary = details.querySelector("summary");
    if (summary instanceof HTMLElement) {
      summary.focus();
    }
  });
  document.addEventListener("pointerdown", (event) => {
    if (wide.matches || !details.open) {
      return;
    }
    const target = event.target;
    if (target instanceof Node && !details.contains(target)) {
      details.open = false;
    }
  });
}

function initScrollChrome() {
  const header = document.querySelector(".site-header");
  const toTop = document.getElementById("sk-to-top");
  let progress = document.getElementById("sk-scroll-progress");
  if (progress === null && document.body !== null) {
    progress = document.createElement("div");
    progress.id = "sk-scroll-progress";
    document.body.appendChild(progress);
  }
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  let rafId = null;
  const update = () => {
    rafId = null;
    if (header !== null) {
      header.classList.toggle("is-scrolled", window.scrollY > 8);
    }
    if (toTop !== null) {
      const showTop = window.scrollY > 320;
      toTop.classList.toggle("sk-show", showTop);
      toTop.classList.toggle("is-visible", showTop);
    }
    if (progress !== null) {
      const max = document.documentElement.scrollHeight - window.innerHeight;
      const p = max > 0 ? window.scrollY / max : 0;
      const clamped = Math.min(1, Math.max(0, p));
      progress.style.transform = `scaleX(${clamped.toFixed(4)}) translateZ(0)`;
    }
  };
  const schedule = () => {
    if (rafId === null) {
      rafId = window.requestAnimationFrame(update);
    }
  };
  window.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("resize", schedule, { passive: true });
  update();
  if (toTop !== null) {
    toTop.addEventListener("click", () => {
      window.scrollTo({ top: 0, behavior: reduced.matches ? "auto" : "smooth" });
    });
  }
}

function initVaultTabs() {
  const tabs = [...document.querySelectorAll("[data-vault-step]")];
  if (tabs.length === 0) {
    return;
  }
  const panels = [...document.querySelectorAll("[data-vault-panel]")];
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  for (const tab of tabs) {
    tab.addEventListener("click", () => {
      const step = tab.getAttribute("data-vault-step");
      if (step === null) {
        return;
      }
      for (const other of tabs) {
        other.setAttribute("aria-selected", other === tab ? "true" : "false");
      }
      for (const panel of panels) {
        panel.hidden = panel.getAttribute("data-vault-panel") !== step;
      }
      if (reduced.matches) {
        return;
      }
      const shown = panels.find((panel) => panel.getAttribute("data-vault-panel") === step);
      const amounts = shown?.querySelector(".vault-amounts") ?? shown;
      if (amounts instanceof HTMLElement) {
        amounts.classList.remove("pop-balance");
        void amounts.offsetWidth;
        amounts.classList.add("pop-balance");
      }
    });
  }
}

function initPendingSubmit() {
  document.addEventListener(
    "submit",
    (event) => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement)) {
        return;
      }
      if (form.dataset.pending === "true") {
        event.preventDefault();
        return;
      }
      const hasConfirm = form.querySelector("[data-confirm]") !== null;
      const confirmed = form.dataset.confirmed === "true";
      if (hasConfirm && !confirmed) {
        return;
      }
      form.dataset.pending = "true";
      form.setAttribute("aria-busy", "true");
      const submitter =
        event instanceof SubmitEvent && event.submitter instanceof HTMLElement
          ? event.submitter
          : form.querySelector('button[type="submit"], input[type="submit"]');
      if (submitter !== null && submitter instanceof HTMLButtonElement) {
        submitter.disabled = true;
        if (submitter.querySelector(".spinner") === null) {
          const spinner = document.createElement("span");
          spinner.className = "spinner sk-spinner";
          spinner.setAttribute("aria-hidden", "true");
          submitter.appendChild(spinner);
        }
      } else if (submitter !== null && submitter instanceof HTMLInputElement) {
        submitter.disabled = true;
      }
    },
    true,
  );
}

export function initChrome() {
  initAriaCurrent();
  initMobileNav();
  initScrollChrome();
  initVaultTabs();
  initPendingSubmit();
}
