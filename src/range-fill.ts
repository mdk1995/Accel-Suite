// Keeps each slider's --p (0..1) in step with its value, for the CSS fill.
// Values set from code don't fire events, so the value setter is wrapped too.

function sync(el: HTMLInputElement) {
  const min = Number(el.min || 0), max = Number(el.max || 100);
  const p = max > min ? (Number(el.value) - min) / (max - min) : 0;
  el.style.setProperty("--p", String(Math.min(1, Math.max(0, p))));
}

export function initRangeFill() {
  const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!;
  Object.defineProperty(HTMLInputElement.prototype, "value", {
    ...desc,
    set(this: HTMLInputElement, v: string) {
      desc.set!.call(this, v);
      if (this.type === "range") sync(this);
    },
  });
  document.addEventListener("input", (e) => {
    const t = e.target;
    if (t instanceof HTMLInputElement && t.type === "range") sync(t);
  });
  document.querySelectorAll<HTMLInputElement>('input[type="range"]').forEach(sync);
  // Sliders added later (curve fields) and min/max changes.
  new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.target instanceof HTMLInputElement && m.target.type === "range") sync(m.target);
      m.addedNodes.forEach((n) => {
        if (n instanceof HTMLElement) n.querySelectorAll<HTMLInputElement>('input[type="range"]').forEach(sync);
      });
    }
  }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["min", "max", "value"] });
}
