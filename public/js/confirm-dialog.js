export function initConfirmDialogs() {
  const triggers = [...document.querySelectorAll("[data-confirm]")];
  if (triggers.length === 0) {
    return;
  }

  const dialog = document.createElement("dialog");
  dialog.className = "confirm-dialog";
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
  cancelButton.className = "button button-secondary";
  cancelButton.textContent = "Annuler";
  const okButton = document.createElement("button");
  okButton.type = "button";
  okButton.className = "button button-danger";
  okButton.textContent = "Confirmer";
  actions.append(cancelButton, okButton);
  dialog.append(closeButton, text, actions);
  document.body.append(dialog);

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
      text.textContent = trigger.dataset.confirm ?? "";
      dialog.showModal();
      cancelButton.focus();
    });
  }
}
