export function initConfirmDialogs() {
  const triggers = [...document.querySelectorAll("[data-confirm]")];
  if (triggers.length === 0) {
    return;
  }

  // Adopt the static #sk-modal shell when present; only the fallback
  // path creates a dialog element.
  let dialog = document.getElementById("sk-modal");
  if (dialog === null) {
    dialog = document.createElement("dialog");
    dialog.className = "confirm-dialog";
    document.body.append(dialog);
  }
  const alreadyBound = dialog.dataset.bound === "true";
  if (!alreadyBound) {
    dialog.dataset.bound = "true";
    if (dialog.querySelector("#sk-modal-title") === null) {
      const title = document.createElement("h2");
      title.id = "sk-modal-title";
      title.className = "visually-hidden";
      title.textContent = "Confirmation";
      dialog.setAttribute("aria-labelledby", "sk-modal-title");
      dialog.append(title);
    }
    const closeButton = document.createElement("button");
    closeButton.type = "button";
    closeButton.className = "dialog-close";
    closeButton.setAttribute("aria-label", "Fermer");
    closeButton.innerHTML = '<span aria-hidden="true">×</span>';
    const text = document.createElement("p");
    text.className = "confirm-text";
    const actions = document.createElement("div");
    actions.className = "offer-actions";
    const cancelButton = document.createElement("button");
    cancelButton.type = "button";
    cancelButton.className = "sk-btn sk-btn--secondary";
    cancelButton.dataset.confirmCancel = "";
    cancelButton.textContent = "Annuler";
    const okButton = document.createElement("button");
    okButton.type = "button";
    okButton.className = "sk-btn sk-btn--danger";
    okButton.dataset.confirmOk = "";
    okButton.textContent = "Confirmer";
    actions.append(cancelButton, okButton);
    dialog.append(closeButton, text, actions);
  }
  const titleEl = dialog.querySelector("#sk-modal-title");
  const text = dialog.querySelector(".confirm-text");
  const closeButton = dialog.querySelector(".dialog-close");
  const cancelButton = dialog.querySelector("[data-confirm-cancel]");
  const okButton = dialog.querySelector("[data-confirm-ok]");

  let pendingForm = null;
  let pendingSubmitter = null;
  let confirmedSubmit = false;

  const refocusSubmitter = () => {
    if (pendingSubmitter instanceof HTMLElement) {
      pendingSubmitter.focus();
    }
  };

  const closeAndRefocus = () => {
    if (dialog.open) {
      dialog.close();
    }
    pendingForm = null;
    refocusSubmitter();
    pendingSubmitter = null;
  };

  if (!alreadyBound && closeButton !== null && cancelButton !== null && okButton !== null) {
    closeButton.addEventListener("click", closeAndRefocus);
    cancelButton.addEventListener("click", closeAndRefocus);
    okButton.addEventListener("click", () => {
      const form = pendingForm;
      const submitter = pendingSubmitter;
      pendingForm = null;
      pendingSubmitter = null;
      confirmedSubmit = true;
      dialog.close();
      confirmedSubmit = false;
      if (form !== null) {
        form.dataset.confirmed = "true";
        form.requestSubmit(
          submitter instanceof HTMLButtonElement || submitter instanceof HTMLInputElement
            ? submitter
            : undefined,
        );
      }
    });
    dialog.addEventListener("cancel", () => {
      pendingForm = null;
    });
    dialog.addEventListener("close", () => {
      if (!confirmedSubmit) {
        refocusSubmitter();
      }
      pendingSubmitter = null;
      pendingForm = null;
    });
  }

  for (const trigger of triggers) {
    const form = trigger.closest("form");
    if (form === null || form.dataset.confirmBound === "true") {
      continue;
    }
    form.dataset.confirmBound = "true";
    form.addEventListener("submit", (event) => {
      if (form.dataset.confirmed === "true") {
        form.dataset.confirmed = "";
        return;
      }
      event.preventDefault();
      pendingForm = form;
      pendingSubmitter =
        event instanceof SubmitEvent && event.submitter instanceof HTMLElement
          ? event.submitter
          : trigger instanceof HTMLElement
            ? trigger
            : null;
      // Title (visually hidden, aria-labelledby target) and the visible
      // paragraph stay in sync: the confirm string is readable once.
      const confirmText = trigger.dataset.confirm ?? "";
      if (titleEl !== null) {
        titleEl.textContent = confirmText;
      }
      if (text !== null) {
        text.textContent = confirmText;
      }
      dialog.showModal();
      if (cancelButton !== null) {
        cancelButton.focus();
      }
    });
  }
}
