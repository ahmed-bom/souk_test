export function initToasts() {
  const stack = document.getElementById("toast-stack");
  const toasts = [...document.querySelectorAll(".toast")];
  toasts.forEach((toast, index) => {
    toast.classList.add("sk-toast");
    if (stack !== null) {
      stack.appendChild(toast);
    }
    if (index >= 4) {
      toast.hidden = true;
    }
  });
  for (const toast of toasts.slice(0, 4)) {
    let timer = null;
    let leaving = false;
    const clear = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };
    const dismiss = () => {
      if (leaving) {
        return;
      }
      leaving = true;
      clear();
      toast.classList.add("sk-toast--leaving");
      // Ex duration: 280ms removal after the 260ms leaving transition.
      window.setTimeout(() => {
        toast.hidden = true;
      }, 280);
    };
    const arm = () => {
      clear();
      timer = window.setTimeout(dismiss, 6000);
    };
    toast.addEventListener("mouseenter", clear);
    toast.addEventListener("mouseleave", () => {
      if (!leaving && timer === null) {
        arm();
      }
    });
    toast.addEventListener("focusin", clear);
    toast.addEventListener("focusout", (event) => {
      const next = event.relatedTarget;
      if (next instanceof Node && toast.contains(next)) {
        return;
      }
      if (!leaving && timer === null) {
        arm();
      }
    });
    const close = toast.querySelector(".toast-close");
    if (close !== null) {
      close.addEventListener("click", dismiss);
    }
    arm();
  }
}
