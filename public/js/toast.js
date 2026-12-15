export function initToasts() {
  for (const toast of document.querySelectorAll(".toast")) {
    let timer = null;
    const clear = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };
    const arm = () => {
      clear();
      timer = window.setTimeout(() => {
        toast.hidden = true;
      }, 6000);
    };
    toast.addEventListener("mouseenter", clear);
    toast.addEventListener("mouseleave", () => {
      if (timer === null) {
        arm();
      }
    });
    toast.addEventListener("focusin", clear);
    toast.addEventListener("focusout", (event) => {
      const next = event.relatedTarget;
      if (next instanceof Node && toast.contains(next)) {
        return;
      }
      if (timer === null) {
        arm();
      }
    });
    const close = toast.querySelector(".toast-close");
    if (close !== null) {
      close.addEventListener("click", () => {
        clear();
        toast.hidden = true;
      });
    }
    arm();
  }
}
