// Shared chart shell for every curve chart in the app (custom point editor and
// the regular curve preview), so they look and behave the same:
//  - drawn in screen pixels (viewBox = element size): text is always 13 px;
//  - auto-fits its content until the user zooms or pans by hand;
//  - scroll wheel zooms around the cursor (Shift = speed only, Alt =
//    sensitivity only), dragging empty space pans, +/− buttons zoom;
//  - solid gridlines with 1-2-5 ticks, labelled axes, optional speed markers,
//    and a readout strip above the plot.

import { View, decimalsFor, pan, ticks, zoomAt } from "./chart-view";

export const SVG_NS = "http://www.w3.org/2000/svg";
export const CHART_HEIGHT = 320; // px, fallback before the first measure
// The top padding is a strip for the readout and marker labels, so neither covers the plot.
export const PAD = { l: 56, r: 14, t: 52, b: 42 };
const ZOOM_STEP = 1.25;

export interface Marker {
  x: number;
  label: string;
}

export interface SvgChartOptions {
  /** View that shows all content (used while auto-fit is on). */
  fit(markers: Marker[]): View;
  /** Called after the shell has drawn axes; draw the content into `plot`. */
  draw(): void;
  /** Accessible name for the chart. */
  label: string;
  /** Sensitivity at a speed, for the live-speed fill under the curve. */
  curveAt?(x: number): number;
}

/** Toolbar markup for the view controls; pass the container to `bindToolbar`. */
export const VIEW_TOOLBAR_HTML = `
  <button type="button" class="ch-zoom-in" aria-label="Zoom in">+</button>
  <button type="button" class="ch-zoom-out" aria-label="Zoom out">−</button>
  <button type="button" class="ch-fit">Fit view</button>
  <label class="check"><input type="checkbox" class="ch-auto" checked /> Auto-fit</label>
  <label class="check"><input type="checkbox" class="ch-live" /> Live speed</label>
  <span class="ch-view hint" aria-live="polite"></span>`;

export class SvgChart {
  readonly svg: SVGSVGElement;
  /** Clipped to the plot area. */
  readonly plot: SVGGElement;
  /** Unclipped, drawn last (readout strip). */
  readonly overlay: SVGGElement;
  view: View = { x0: 0, x1: 100, y0: 0, y1: 2 };
  width = 520;
  height = CHART_HEIGHT;
  autoFit = true;
  markers: Marker[] = [];

  private grid: SVGGElement;
  private clipRect: SVGRectElement;
  private toolbar: HTMLElement | null = null;
  // Live mouse speed: fill under the curve up to the current speed.
  private live: SVGGElement;
  private liveFill: SVGPathElement;
  private liveLine: SVGLineElement;
  private liveText: SVGTextElement;
  private liveSpeed: number | null = null;

  constructor(container: HTMLElement, private opts: SvgChartOptions) {
    this.svg = document.createElementNS(SVG_NS, "svg");
    this.svg.setAttribute("class", "chart");
    this.svg.setAttribute("role", "group");
    this.svg.setAttribute("aria-label", opts.label);
    container.append(this.svg);

    const defs = this.el("defs", this.svg);
    const clip = this.el("clipPath", defs);
    const clipId = `chart-clip-${Math.random().toString(36).slice(2)}`;
    clip.setAttribute("id", clipId);
    this.clipRect = this.el("rect", clip);
    this.grid = this.el("g", this.svg, "ch-grid");
    this.plot = this.el("g", this.svg, "ch-plot");
    this.plot.setAttribute("clip-path", `url(#${clipId})`);
    // Created first inside the plot, so the fill sits behind the curve.
    this.live = this.el("g", this.plot, "ch-live");
    this.liveFill = this.el("path", this.live, "ch-live-fill");
    this.liveLine = this.el("line", this.live, "ch-live-line");
    this.overlay = this.el("g", this.svg, "ch-overlay");
    this.liveText = this.el("text", this.svg, "ch-live-text");
    this.liveText.setAttribute("aria-hidden", "true");

    this.svg.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
    this.svg.addEventListener("pointerdown", (e) => this.startPan(e));
    new ResizeObserver(() => this.render()).observe(this.svg);
  }

  el<K extends keyof SVGElementTagNameMap>(tag: K, parent: Element, cls = ""): SVGElementTagNameMap[K] {
    const e = document.createElementNS(SVG_NS, tag);
    if (cls) e.setAttribute("class", cls);
    parent.append(e);
    return e;
  }

  /** Wires a toolbar created from VIEW_TOOLBAR_HTML. */
  bindToolbar(bar: HTMLElement) {
    this.toolbar = bar;
    bar.querySelector(".ch-zoom-in")!.addEventListener("click", () => this.zoomCentre(1 / ZOOM_STEP));
    bar.querySelector(".ch-zoom-out")!.addEventListener("click", () => this.zoomCentre(ZOOM_STEP));
    bar.querySelector(".ch-fit")!.addEventListener("click", () => this.setAutoFit(true));
    const box = bar.querySelector<HTMLInputElement>(".ch-auto")!;
    box.addEventListener("change", () => this.setAutoFit(box.checked));
  }

  // ---------- coordinates ----------
  sx = (x: number) => PAD.l + ((x - this.view.x0) / (this.view.x1 - this.view.x0)) * (this.width - PAD.l - PAD.r);
  sy = (y: number) => this.height - PAD.b - ((y - this.view.y0) / (this.view.y1 - this.view.y0)) * (this.height - PAD.t - PAD.b);

  fromScreen(e: MouseEvent): [number, number] {
    const r = this.svg.getBoundingClientRect();
    const px = e.clientX - r.left, py = e.clientY - r.top, v = this.view;
    return [
      v.x0 + ((px - PAD.l) / (this.width - PAD.l - PAD.r)) * (v.x1 - v.x0),
      v.y0 + ((this.height - PAD.b - py) / (this.height - PAD.t - PAD.b)) * (v.y1 - v.y0),
    ];
  }

  // ---------- view ----------
  /** Refits if auto-fit is on (call after the content changes). */
  refit() {
    if (this.autoFit) this.view = this.opts.fit(this.markers);
  }

  setMarkers(m: Marker[]) {
    this.markers = m;
    this.refit();
    this.render();
  }

  setAutoFit(on: boolean) {
    this.autoFit = on;
    const box = this.toolbar?.querySelector<HTMLInputElement>(".ch-auto");
    if (box) box.checked = on;
    this.refit();
    this.render();
  }

  private manualView(v: View) {
    if (this.autoFit) {
      this.autoFit = false;
      const box = this.toolbar?.querySelector<HTMLInputElement>(".ch-auto");
      if (box) box.checked = false;
    }
    this.view = v;
    this.render();
  }

  private zoomCentre(factor: number) {
    const v = this.view;
    this.manualView(zoomAt(v, (v.x0 + v.x1) / 2, (v.y0 + v.y1) / 2, factor));
  }

  private onWheel(e: WheelEvent) {
    e.preventDefault();
    let delta = e.deltaY || e.deltaX; // Chromium turns Shift+wheel into deltaX
    if (e.deltaMode === 1) delta *= 40;
    const factor = Math.exp(Math.max(-300, Math.min(300, delta)) * 0.0015);
    const [cx, cy] = this.fromScreen(e);
    this.manualView(zoomAt(this.view, cx, cy, factor, e.shiftKey ? "x" : e.altKey ? "y" : "both"));
  }

  /** Dragging empty space pans. Content handlers stop propagation to opt out. */
  private startPan(e: PointerEvent) {
    if (e.button !== 0) return;
    const start = { x: e.clientX, y: e.clientY };
    const v0 = this.view;
    let moved = false;
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - start.x, dy = ev.clientY - start.y;
      if (!moved && Math.hypot(dx, dy) < 4) return; // a click, not a pan
      if (!moved) {
        moved = true;
        this.svg.setPointerCapture(e.pointerId);
        this.svg.classList.add("panning");
      }
      const ux = (v0.x1 - v0.x0) / (this.width - PAD.l - PAD.r);
      const uy = (v0.y1 - v0.y0) / (this.height - PAD.t - PAD.b);
      this.manualView(pan(v0, -dx * ux, dy * uy));
    };
    const onUp = () => {
      this.svg.removeEventListener("pointermove", onMove);
      this.svg.removeEventListener("pointerup", onUp);
      this.svg.removeEventListener("pointercancel", onUp);
      this.svg.classList.remove("panning");
    };
    this.svg.addEventListener("pointermove", onMove);
    this.svg.addEventListener("pointerup", onUp);
    this.svg.addEventListener("pointercancel", onUp);
  }

  // ---------- drawing ----------
  render() {
    // Measure on every render (resize callbacks can be delayed): 1 unit = 1 px.
    const box = this.svg.getBoundingClientRect();
    if (box.width > 50) this.width = Math.round(box.width);
    if (box.height > 50) this.height = Math.round(box.height); // set by CSS, grows with the window
    const W = this.width, H = this.height, v = this.view;
    this.svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    this.clipRect.setAttribute("x", String(PAD.l));
    this.clipRect.setAttribute("y", String(PAD.t));
    this.clipRect.setAttribute("width", String(Math.max(0, W - PAD.l - PAD.r)));
    this.clipRect.setAttribute("height", String(H - PAD.t - PAD.b));

    this.grid.replaceChildren();
    const line = (x1: number, y1: number, x2: number, y2: number, cls = "") => {
      const l = this.el("line", this.grid, cls);
      Object.entries({ x1, y1, x2, y2 }).forEach(([k, val]) => l.setAttribute(k, val.toFixed(1)));
    };
    const text = (x: number, y: number, s: string, anchor = "middle", cls = "") => {
      const t = this.el("text", this.grid, cls);
      t.setAttribute("x", x.toFixed(1));
      t.setAttribute("y", y.toFixed(1));
      t.setAttribute("text-anchor", anchor);
      t.textContent = s;
      return t;
    };
    const xt = ticks(v.x0, v.x1, Math.max(3, Math.floor((W - PAD.l - PAD.r) / 70)));
    const yt = ticks(v.y0, v.y1, Math.max(3, Math.min(5, Math.floor((H - PAD.t - PAD.b) / 45))));
    const xd = decimalsFor(xt[1] - xt[0] || 1), yd = decimalsFor(yt[1] - yt[0] || 1);
    for (const x of xt) {
      line(this.sx(x), PAD.t, this.sx(x), H - PAD.b);
      text(this.sx(x), H - PAD.b + 17, x.toFixed(xd));
    }
    for (const y of yt) {
      line(PAD.l, this.sy(y), W - PAD.r, this.sy(y));
      text(PAD.l - 8, this.sy(y) + 4, y.toFixed(yd), "end");
    }
    if (v.y0 <= 1 && v.y1 >= 1) line(PAD.l, this.sy(1), W - PAD.r, this.sy(1), "ch-ref");
    text((W + PAD.l) / 2, H - 6, "Speed (counts/ms)");
    const yl = text(0, 0, "Sensitivity (×)");
    yl.setAttribute("transform", `translate(14 ${((H - PAD.b + PAD.t) / 2).toFixed(1)}) rotate(-90)`);
    for (const m of this.markers) {
      if (m.x < v.x0 || m.x > v.x1) continue;
      line(this.sx(m.x), PAD.t, this.sx(m.x), H - PAD.b, "ch-marker");
      text(this.sx(m.x) + 4, PAD.t - 5, m.label, "start", "ch-marker-label");
    }

    const fmt = (n: number, d: number) => (Math.round(n * 10 ** d) / 10 ** d).toString();
    const readout = this.toolbar?.querySelector(".ch-view");
    if (readout) {
      readout.textContent =
        `Showing speed ${fmt(v.x0, 2)} to ${fmt(v.x1, 2)}, sensitivity ${fmt(v.y0, 3)} to ${fmt(v.y1, 3)}` +
        (this.autoFit ? "" : " (zoomed by hand)");
    }
    this.opts.draw();
    this.drawLive();
  }

  /** Current mouse speed (counts/ms), or null to hide the live fill. Cheap: no full redraw. */
  setLive(speed: number | null) {
    this.liveSpeed = speed;
    this.drawLive();
  }

  private drawLive() {
    const s = this.liveSpeed, f = this.opts.curveAt, v = this.view;
    const show = s != null && f != null && s > v.x0;
    this.live.style.display = show ? "" : "none";
    this.liveText.style.display = s != null ? "" : "none";
    if (s != null) {
      this.liveText.setAttribute("x", String(PAD.l));
      this.liveText.setAttribute("y", "21");
      this.liveText.textContent = `Live: ${s.toFixed(1)} counts/ms`;
    }
    if (!show) return;
    const end = Math.min(s!, v.x1);
    const n = Math.max(8, Math.round(((end - v.x0) / (v.x1 - v.x0)) * 120));
    const base = this.sy(v.y0).toFixed(1);
    let d = `M${this.sx(v.x0).toFixed(1)} ${base}`;
    for (let i = 0; i <= n; i++) {
      const x = v.x0 + ((end - v.x0) * i) / n;
      d += `L${this.sx(x).toFixed(1)} ${this.sy(f!(x)).toFixed(1)}`;
    }
    d += `L${this.sx(end).toFixed(1)} ${base}Z`;
    this.liveFill.setAttribute("d", d);
    const x = this.sx(end).toFixed(1);
    this.liveLine.setAttribute("x1", x);
    this.liveLine.setAttribute("x2", x);
    this.liveLine.setAttribute("y1", String(PAD.t));
    this.liveLine.setAttribute("y2", base);
  }

  /** Draws a labelled box, right-aligned in the strip above the plot. Pass null to hide it. */
  drawReadout(parts: { text: string; strong?: boolean }[] | null) {
    this.overlay.replaceChildren();
    if (!parts) return;
    const bg = this.el("rect", this.overlay, "ch-readout-bg");
    const t = this.el("text", this.overlay, "ch-readout");
    const right = this.width - PAD.r - 8;
    t.setAttribute("x", String(right));
    t.setAttribute("y", "21");
    t.setAttribute("text-anchor", "end");
    parts.forEach((p, i) => {
      const s = this.el("tspan", t, p.strong ? "ch-readout-strong" : "");
      s.textContent = (i ? "   " : "") + p.text;
    });
    const bb = t.getBBox(), pad = 6;
    bg.setAttribute("x", String(bb.x - pad));
    bg.setAttribute("y", String(bb.y - pad + 2));
    bg.setAttribute("width", String(bb.width + 2 * pad));
    bg.setAttribute("height", String(bb.height + 2 * pad - 4));
    bg.setAttribute("rx", "0"); // square, like the rest of the app
  }
}
