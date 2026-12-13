function readAsDataUrl(file) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      resolve(typeof reader.result === "string" ? reader.result : null);
    });
    reader.addEventListener("error", () => resolve(null));
    reader.readAsDataURL(file);
  });
}

export function initImagePreviews() {
  const inputs = document.querySelectorAll("input[type='file'][data-preview]");
  for (const input of inputs) {
    const targetId = input.dataset.preview;
    if (targetId === undefined) {
      continue;
    }
    const target = document.getElementById(targetId);
    if (target === null) {
      continue;
    }
    input.addEventListener("change", () => {
      const files = [...(input.files ?? [])].filter((file) => file.type.startsWith("image/"));
      if (target instanceof HTMLImageElement) {
        const first = files[0];
        if (first === undefined) {
          target.removeAttribute("src");
          target.hidden = true;
          return;
        }
        void readAsDataUrl(first).then((dataUrl) => {
          if (dataUrl === null) {
            target.removeAttribute("src");
            target.hidden = true;
            return;
          }
          target.src = dataUrl;
          target.hidden = false;
        });
        return;
      }
      target.replaceChildren();
      for (const file of files) {
        void readAsDataUrl(file).then((dataUrl) => {
          if (dataUrl === null) {
            return;
          }
          const img = document.createElement("img");
          img.src = dataUrl;
          img.className = "field-preview-thumb";
          img.alt = "";
          target.append(img);
        });
      }
    });
  }
}
