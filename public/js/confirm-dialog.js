export function initConfirmDialogs() {
  const triggers = [...document.querySelectorAll("[data-confirm]")];
  if (triggers.length === 0) {
    return;
  }

  const dialog = document.createElement("dialog");
  dialog.className = "confirm-dialog";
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
  dialog.append(text, actions);
  document.body.append(dialog);

  let pendingForm = null;

  cancelButton.addEventListener("click", () => {
    dialog.close();
    pendingForm = null;
  });
  okButton.addEventListener("click", () => {
    const form = pendingForm;
    pendingForm = null;
    dialog.close();
    if (form !== null) {
      form.dataset.confirmed = "true";
      form.requestSubmit();
    }
  });
  dialog.addEventListener("cancel", () => {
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
      text.textContent = trigger.dataset.confirm ?? "";
      dialog.showModal();
      cancelButton.focus();
    });
  }
}
