export function initToasts() {
  for (const toast of document.querySelectorAll(".toast")) {
    let timer = null;
    const arm = () => {
      timer = window.setTimeout(() => {
        toast.hidden = true;
      }, 6000);
    };
    toast.addEventListener("mouseenter", () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    });
    toast.addEventListener("mouseleave", () => {
      if (timer === null) {
        arm();
      }
    });
    toast.addEventListener("focusin", () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    });
    arm();
  }
}
