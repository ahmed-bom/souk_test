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
  const toTop = document.getElementById("to-top");
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  const update = () => {
    if (header !== null) {
      header.classList.toggle("is-scrolled", window.scrollY > 8);
    }
    if (toTop !== null) {
      toTop.classList.toggle("is-visible", window.scrollY > 600);
    }
  };
  window.addEventListener("scroll", update, { passive: true });
  update();
  if (toTop !== null) {
    toTop.addEventListener("click", () => {
      window.scrollTo({ top: 0, behavior: reduced.matches ? "auto" : "smooth" });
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
          spinner.className = "spinner";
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
  initPendingSubmit();
}
