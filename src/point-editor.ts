// Point-based curve editor: drag points on an SVG chart, or use the keyboard
// and the numeric table for exact values. The table is the fully accessible
// path; the chart mirrors it.
//
// Mouse:    drag a point (Shift = 10× finer, Alt = no snapping)
//           double-click empty space to add · double-click a point to remove
//           wheel = zoom around the cursor (Shift = speed only, Alt = sensitivity only)
//           drag empty space = pan
// Keyboard: Tab to a point · arrows move it (Shift = fine, Ctrl = coarse)
//           Delete removes · Insert / + adds a point after it · Home / End jump
//           Ctrl+Z / Ctrl+Y undo / redo
//
// The chart is drawn in screen pixels (re-laid out when its size changes), so
// text stays the same size at any window width. The view auto-fits the points
// after each edit until the user zooms or pans by hand.

import { View, decimalsFor, editSteps, fitView, niceStep, pan, ticks, zoomAt } from "./chart-view";
import { Interp, POINT_LIMITS, Pt, buildSpline, sorted, toLut, validatePoints } from "./spline";

const CHART_HEIGHT = 320; // px
// The top padding holds a strip for the selected-point readout and marker labels,
// so neither can cover the plot.
const PAD = { l: 56, r: 14, t: 52, b: 42 }; // px
const SVG_NS = "http://www.w3.org/2000/svg";
const ZOOM_STEP = 1.25; // per button press

export interface PointEditorOptions {
  onChange(points: Pt[], interp: Interp): void;
  /** "Measure my speed" was pressed. */
  onMeasure?(): void;
}

const fmtX = (v: number) => (Math.round(v * 100) / 100).toString();
const fmtY = (v: number) => (Math.round(v * 1000) / 1000).toString();

export class PointEditor {
  private points: Pt[] = [];
  private interp: Interp = "monotone";
  private selected = 0;
  private undo: Pt[][] = [];
  private redo: Pt[][] = [];
  private view: View = { x0: 0, x1: 100, y0: 0, y1: 2 };
  private autoFit = true;
  private width = 520; // px, updated from the element's size
  private snap = true;
  private showLut = false;
  private markers: { x: number; label: string }[] = [];

  private svg: SVGSVGElement;
  private clipRect: SVGRectElement;
  private gGrid: SVGGElement;
  private gPlot: SVGGElement;
  private path: SVGPathElement;
  private gLut: SVGGElement;
  private gPts: SVGGElement;
  private gReadout: SVGGElement;
  private readoutBg: SVGRectElement;
  private readoutText: SVGTextElement;
  private table: HTMLTableSectionElement;
  private info: HTMLElement;
  private live: HTMLElement;
  private viewInfo: HTMLElement;
  private autoBox: HTMLInputElement;

  constructor(private root: HTMLElement, private opts: PointEditorOptions) {
    root.classList.add("pe");
    root.innerHTML = `
      <div class="pe-toolbar" role="group" aria-label="Curve editor options">
        <label>Spline
          <select class="pe-interp">
            <option value="monotone">Smooth, no overshoot (recommended)</option>
            <option value="natural">Smoothest (may overshoot)</option>
            <option value="linear">Straight lines</option>
          </select>
        </label>
        <label class="check"><input type="checkbox" class="pe-snap" checked /> Snap to grid</label>
        <label class="check"><input type="checkbox" class="pe-showlut" /> Show RawAccel points</label>
        <span class="pe-spacer"></span>
        <button type="button" class="pe-measure">Measure my speed</button>
        <button type="button" class="pe-undo" aria-keyshortcuts="Control+Z">Undo</button>
        <button type="button" class="pe-redo" aria-keyshortcuts="Control+Y">Redo</button>
      </div>
      <div class="pe-toolbar" role="group" aria-label="Chart view">
        <button type="button" class="pe-zoom-in" aria-label="Zoom in">+</button>
        <button type="button" class="pe-zoom-out" aria-label="Zoom out">−</button>
        <button type="button" class="pe-fit">Fit view</button>
        <label class="check"><input type="checkbox" class="pe-auto" checked /> Auto-fit to points</label>
        <span class="pe-view hint" aria-live="polite"></span>
      </div>
      <svg class="pe-chart" height="${CHART_HEIGHT}" role="group"
           aria-label="Curve chart. Tab to a point and use the arrow keys to move it."></svg>
      <p class="hint pe-help">
        Drag points (Shift = 10× finer, Alt = no snapping), or Tab to one and use the arrow keys (Shift = fine,
        Ctrl = coarse). Double-click empty space to add a point; double-click a point or press Delete to remove it.
        Scroll to zoom around the cursor (Shift = speed only, Alt = sensitivity only), drag empty space to pan.
        Zooming in makes snapping and arrow-key steps finer. Ctrl+Z / Ctrl+Y undo and redo.
      </p>
      <p class="pe-info hint" aria-live="polite"></p>
      <p class="sr-only pe-live" aria-live="assertive"></p>
      <table class="results pe-table">
        <caption class="hint">Exact values. Speed in counts/ms, sensitivity as a multiplier (1 = unchanged).</caption>
        <thead><tr><th scope="col">#</th><th scope="col">Speed</th><th scope="col">Sensitivity</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
        <tbody></tbody>
      </table>
      <button type="button" class="pe-add">Add point</button>`;

    this.svg = root.querySelector("svg")!;
    const mk = <K extends keyof SVGElementTagNameMap>(tag: K, cls: string, parent: Element = this.svg) => {
      const el = document.createElementNS(SVG_NS, tag);
      if (cls) el.setAttribute("class", cls);
      parent.append(el);
      return el;
    };
    // Everything plotted is clipped to the plot area, so zoomed-out-of-view
    // parts don't spill over the axis labels.
    const defs = mk("defs", "");
    const clip = mk("clipPath", "", defs);
    const clipId = `pe-clip-${Math.random().toString(36).slice(2)}`;
    clip.setAttribute("id", clipId);
    this.clipRect = mk("rect", "", clip);
    this.gGrid = mk("g", "pe-grid");
    this.gPlot = mk("g", "pe-plot");
    this.gPlot.setAttribute("clip-path", `url(#${clipId})`);
    this.path = mk("path", "pe-curve", this.gPlot);
    this.gLut = mk("g", "pe-lut", this.gPlot);
    this.gPts = mk("g", "pe-points", this.gPlot);
    // Selected point's exact values, top-right of the plot (drawn last = on top).
    this.gReadout = mk("g", "pe-readout");
    this.gReadout.setAttribute("aria-hidden", "true"); // the points and table already expose these values
    this.readoutBg = mk("rect", "pe-readout-bg", this.gReadout);
    this.readoutText = mk("text", "", this.gReadout);
    this.table = root.querySelector("tbody")!;
    this.info = root.querySelector(".pe-info")!;
    this.live = root.querySelector(".pe-live")!;
    this.viewInfo = root.querySelector(".pe-view")!;
    this.autoBox = root.querySelector(".pe-auto")!;

    const q = <T extends HTMLElement>(s: string) => root.querySelector<T>(s)!;
    q<HTMLSelectElement>(".pe-interp").addEventListener("change", (e) => {
      this.interp = (e.target as HTMLSelectElement).value as Interp;
      this.changed();
    });
    q(".pe-fit").addEventListener("click", () => this.setAutoFit(true));
    this.autoBox.addEventListener("change", () => this.setAutoFit(this.autoBox.checked));
    q(".pe-zoom-in").addEventListener("click", () => this.zoomCentre(1 / ZOOM_STEP));
    q(".pe-zoom-out").addEventListener("click", () => this.zoomCentre(ZOOM_STEP));
    q<HTMLInputElement>(".pe-snap").addEventListener("change", (e) => (this.snap = (e.target as HTMLInputElement).checked));
    q<HTMLInputElement>(".pe-showlut").addEventListener("change", (e) => {
      this.showLut = (e.target as HTMLInputElement).checked;
      this.render();
    });
    q(".pe-measure").addEventListener("click", () => this.opts.onMeasure?.());
    q(".pe-undo").addEventListener("click", () => this.doUndo());
    q(".pe-redo").addEventListener("click", () => this.doRedo());
    q(".pe-add").addEventListener("click", () => this.insertAfter(this.selected));

    this.svg.addEventListener("dblclick", (e) => {
      if ((e.target as Element).closest(".pe-pt")) return;
      this.addPoint(this.fromScreen(e));
    });
    this.svg.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
    this.svg.addEventListener("pointerdown", (e) => this.startPan(e));
    root.addEventListener("keydown", (e) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      if (e.key === "z" && !e.shiftKey) {
        e.preventDefault();
        this.doUndo();
      } else if (e.key === "y" || (e.key === "z" && e.shiftKey)) {
        e.preventDefault();
        this.doRedo();
      }
    });

    // Lay out in real pixels whenever the chart's width changes.
    new ResizeObserver(() => {
      const w = Math.round(this.svg.getBoundingClientRect().width);
      if (w > 50 && w !== this.width) {
        this.width = w;
        this.render();
      }
    }).observe(this.svg);
  }

  // ---------- public ----------

  set(points: Pt[], interp: Interp) {
    this.points = sorted(points);
    this.interp = interp;
    this.selected = 0;
    this.undo = [];
    this.redo = [];
    this.root.querySelector<HTMLSelectElement>(".pe-interp")!.value = interp;
    this.gPts.replaceChildren(); // new point set: rebuild elements
    this.setAutoFit(true);
  }

  get value(): { points: Pt[]; interp: Interp } {
    return { points: this.points.map((p) => [p[0], p[1]] as Pt), interp: this.interp };
  }

  /** Vertical reference lines on the speed axis (e.g. measured speeds). Included in auto-fit. */
  setMarkers(markers: { x: number; label: string }[]) {
    this.markers = markers;
    this.refit();
    this.render();
  }

  /** Turns auto-fit back on so `x` (and the points) are in view; returns the right edge of the view. */
  showUpTo(x: number): number {
    this.setAutoFit(true);
    if (this.view.x1 < x) {
      this.view = fitView(this.points, [x, ...this.markers.map((m) => m.x)]);
      this.render();
    }
    return Math.round(this.view.x1);
  }

  // ---------- view ----------

  private get height() {
    return CHART_HEIGHT;
  }

  private sx = (x: number) => PAD.l + ((x - this.view.x0) / (this.view.x1 - this.view.x0)) * (this.width - PAD.l - PAD.r);
  private sy = (y: number) => this.height - PAD.b - ((y - this.view.y0) / (this.view.y1 - this.view.y0)) * (this.height - PAD.t - PAD.b);

  private fromScreen(e: MouseEvent): Pt {
    const r = this.svg.getBoundingClientRect();
    const px = e.clientX - r.left, py = e.clientY - r.top;
    const v = this.view;
    return [
      v.x0 + ((px - PAD.l) / (this.width - PAD.l - PAD.r)) * (v.x1 - v.x0),
      v.y0 + ((this.height - PAD.b - py) / (this.height - PAD.t - PAD.b)) * (v.y1 - v.y0),
    ];
  }

  private refit() {
    if (this.autoFit) this.view = fitView(this.points, this.markers.map((m) => m.x));
  }

  private setAutoFit(on: boolean) {
    this.autoFit = on;
    this.autoBox.checked = on;
    this.refit();
    this.render();
  }

  /** Any manual zoom or pan takes over from auto-fit. */
  private manualView(v: View) {
    if (this.autoFit) {
      this.autoFit = false;
      this.autoBox.checked = false;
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
    // Chromium turns Shift+wheel into horizontal scrolling (deltaX).
    let delta = e.deltaY || e.deltaX;
    if (e.deltaMode === 1) delta *= 40; // lines → pixels
    const factor = Math.exp(Math.max(-300, Math.min(300, delta)) * 0.0015);
    const [cx, cy] = this.fromScreen(e);
    const axes = e.shiftKey ? "x" : e.altKey ? "y" : "both";
    this.manualView(zoomAt(this.view, cx, cy, factor, axes));
  }

  private startPan(e: PointerEvent) {
    if (e.button !== 0 || (e.target as Element).closest(".pe-pt")) return;
    const start = { x: e.clientX, y: e.clientY };
    const v0 = this.view;
    let moved = false;
    const onMove = (ev: PointerEvent) => {
      const dxPx = ev.clientX - start.x, dyPx = ev.clientY - start.y;
      if (!moved && Math.hypot(dxPx, dyPx) < 4) return; // a click, not a pan
      if (!moved) {
        moved = true;
        this.svg.setPointerCapture(e.pointerId);
        this.svg.classList.add("pe-panning");
      }
      const ux = (v0.x1 - v0.x0) / (this.width - PAD.l - PAD.r);
      const uy = (v0.y1 - v0.y0) / (this.height - PAD.t - PAD.b);
      this.manualView(pan(v0, -dxPx * ux, dyPx * uy));
    };
    const onUp = () => {
      this.svg.removeEventListener("pointermove", onMove);
      this.svg.removeEventListener("pointerup", onUp);
      this.svg.removeEventListener("pointercancel", onUp);
      this.svg.classList.remove("pe-panning");
    };
    this.svg.addEventListener("pointermove", onMove);
    this.svg.addEventListener("pointerup", onUp);
    this.svg.addEventListener("pointercancel", onUp);
  }

  private snapPt([x, y]: Pt, on: boolean): Pt {
    if (!on) return [x, y];
    const { xs, ys } = editSteps(this.view);
    return [Math.round(x / xs) * xs, Math.round(y / ys) * ys];
  }

  /** Keeps a point inside limits and strictly between its neighbours. */
  private constrain(i: number, [x, y]: Pt): Pt {
    const L = POINT_LIMITS;
    const lo = i > 0 ? this.points[i - 1][0] + L.minDx : L.minX;
    const hi = i < this.points.length - 1 ? this.points[i + 1][0] - L.minDx : L.maxX;
    return [Math.min(hi, Math.max(lo, x)), Math.min(L.maxY, Math.max(L.minY, y))];
  }

  // ---------- edits ----------

  private snapshot() {
    this.undo.push(this.points.map((p) => [p[0], p[1]] as Pt));
    if (this.undo.length > 200) this.undo.shift();
    this.redo = [];
  }

  /** Refit (if auto) + re-render + notify. Callers take the undo snapshot first. */
  private changed() {
    this.refit();
    this.render();
    this.opts.onChange(this.value.points, this.interp);
  }

  /**
   * `live`: during a drag the view stays put (the axes shouldn't move under the
   * cursor) and the app is only notified when the drag ends.
   */
  private move(i: number, p: Pt, record: boolean, live = false) {
    if (record) this.snapshot();
    this.points[i] = this.constrain(i, p);
    if (live) this.render();
    else this.changed();
  }

  private addPoint(p: Pt) {
    if (this.points.length >= POINT_LIMITS.maxPoints) {
      this.say(`At most ${POINT_LIMITS.maxPoints} points.`);
      return;
    }
    const [x, y] = this.snapPt(p, this.snap);
    const near = this.points.some((q) => Math.abs(q[0] - x) < POINT_LIMITS.minDx);
    if (near || x < POINT_LIMITS.minX || x > POINT_LIMITS.maxX) return;
    const i = this.points.findIndex((q) => q[0] > x);
    const at = i < 0 ? this.points.length : i;
    this.snapshot();
    this.points.splice(at, 0, [x, Math.min(POINT_LIMITS.maxY, Math.max(POINT_LIMITS.minY, y))]);
    this.selected = at;
    this.changed();
    this.focusPoint(at);
    this.say(`Added point ${at + 1}.`);
  }

  private insertAfter(i: number) {
    const a = this.points[i], b = this.points[i + 1];
    if (b) {
      const x = (a[0] + b[0]) / 2;
      this.addPoint([x, buildSpline(this.points, this.interp)(x)]);
    } else {
      const step = Math.max(1, niceStep((this.view.x1 - this.view.x0) / 10));
      this.addPoint([Math.min(POINT_LIMITS.maxX, a[0] + step), a[1]]);
    }
  }

  private remove(i: number) {
    if (this.points.length <= POINT_LIMITS.minPoints) {
      this.say(`A curve needs at least ${POINT_LIMITS.minPoints} points.`);
      return;
    }
    this.snapshot();
    this.points.splice(i, 1);
    this.selected = Math.min(i, this.points.length - 1);
    this.changed();
    this.focusPoint(this.selected);
    this.say(`Removed point ${i + 1}.`);
  }

  private doUndo() {
    const prev = this.undo.pop();
    if (!prev) return;
    this.redo.push(this.points);
    this.points = prev;
    this.selected = Math.min(this.selected, this.points.length - 1);
    this.changed();
    this.say("Undone.");
  }

  private doRedo() {
    const next = this.redo.pop();
    if (!next) return;
    this.undo.push(this.points);
    this.points = next;
    this.selected = Math.min(this.selected, this.points.length - 1);
    this.changed();
    this.say("Redone.");
  }

  private say(msg: string) {
    this.live.textContent = msg;
  }

  private focusPoint(i: number) {
    requestAnimationFrame(() => this.gPts.querySelectorAll<SVGElement>(".pe-pt")[i]?.focus());
  }

  // ---------- drawing ----------

  private render() {
    // Read the real width on every render (not only from the resize observer,
    // whose callbacks can be delayed), so 1 SVG unit is always 1 CSS pixel.
    const measured = Math.round(this.svg.getBoundingClientRect().width);
    if (measured > 50) this.width = measured;
    const W = this.width, H = this.height, v = this.view;
    this.svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    this.svg.setAttribute("width", String(W));
    this.clipRect.setAttribute("x", String(PAD.l));
    this.clipRect.setAttribute("y", String(PAD.t));
    this.clipRect.setAttribute("width", String(Math.max(0, W - PAD.l - PAD.r)));
    this.clipRect.setAttribute("height", String(H - PAD.t - PAD.b));

    // Grid, ticks, axis titles
    this.gGrid.replaceChildren();
    const line = (x1: number, y1: number, x2: number, y2: number, cls = "") => {
      const l = document.createElementNS(SVG_NS, "line");
      Object.entries({ x1, y1, x2, y2 }).forEach(([k, val]) => l.setAttribute(k, val.toFixed(1)));
      if (cls) l.setAttribute("class", cls);
      this.gGrid.append(l);
    };
    const text = (x: number, y: number, s: string, anchor = "middle", cls = "") => {
      const t = document.createElementNS(SVG_NS, "text");
      t.setAttribute("x", x.toFixed(1));
      t.setAttribute("y", y.toFixed(1));
      t.setAttribute("text-anchor", anchor);
      if (cls) t.setAttribute("class", cls);
      t.textContent = s;
      this.gGrid.append(t);
      return t;
    };
    const xt = ticks(v.x0, v.x1, Math.max(3, Math.floor((W - PAD.l - PAD.r) / 70)));
    const yt = ticks(v.y0, v.y1, Math.max(3, Math.floor((H - PAD.t - PAD.b) / 40)));
    const xd = decimalsFor(xt[1] - xt[0] || 1), yd = decimalsFor(yt[1] - yt[0] || 1);
    for (const x of xt) {
      line(this.sx(x), PAD.t, this.sx(x), H - PAD.b);
      text(this.sx(x), H - PAD.b + 17, x.toFixed(xd));
    }
    for (const y of yt) {
      line(PAD.l, this.sy(y), W - PAD.r, this.sy(y));
      text(PAD.l - 8, this.sy(y) + 4, y.toFixed(yd), "end");
    }
    if (v.y0 <= 1 && v.y1 >= 1) line(PAD.l, this.sy(1), W - PAD.r, this.sy(1), "pe-one");
    text((W + PAD.l) / 2, H - 6, "speed (counts/ms)");
    const yl = text(0, 0, "sensitivity ×");
    yl.setAttribute("transform", `translate(14 ${((H - PAD.b + PAD.t) / 2).toFixed(1)}) rotate(-90)`);
    for (const m of this.markers) {
      if (m.x < v.x0 || m.x > v.x1) continue;
      line(this.sx(m.x), PAD.t, this.sx(m.x), H - PAD.b, "pe-marker");
      text(this.sx(m.x) + 4, PAD.t - 5, m.label, "start", "pe-marker-label");
    }

    // Curve (sampled per ~2 px across the visible range)
    const f = buildSpline(this.points, this.interp);
    const n = Math.max(50, Math.floor((W - PAD.l - PAD.r) / 2));
    let d = "";
    for (let i = 0; i <= n; i++) {
      const x = v.x0 + ((v.x1 - v.x0) * i) / n;
      d += `${i ? "L" : "M"}${this.sx(x).toFixed(1)} ${this.sy(f(x)).toFixed(1)}`;
    }
    this.path.setAttribute("d", d);

    // RawAccel sample points (optional)
    this.gLut.replaceChildren();
    const lut = toLut(this.points, this.interp);
    if (this.showLut) {
      for (let i = 0; i < lut.data.length; i += 2) {
        const x = lut.data[i];
        if (x < v.x0 || x > v.x1) continue;
        const c = document.createElementNS(SVG_NS, "circle");
        c.setAttribute("cx", this.sx(x).toFixed(1));
        c.setAttribute("cy", this.sy(lut.data[i + 1]).toFixed(1));
        c.setAttribute("r", "1.8");
        this.gLut.append(c);
      }
    }

    this.syncPoints();
    this.updateReadout();
    this.renderTable();

    const err = validatePoints(this.points);
    this.info.textContent = err
      ? err
      : `${this.points.length} control points → ${lut.points} RawAccel points ` +
        `(max deviation ${(lut.maxRelError * 100).toFixed(4)}%).`;
    this.viewInfo.textContent =
      `Showing speed ${fmtX(v.x0)}–${fmtX(v.x1)}, sensitivity ${fmtY(v.y0)}–${fmtY(v.y1)}` +
      (this.autoFit ? "" : " (manual zoom)");
    this.root.querySelector<HTMLButtonElement>(".pe-undo")!.disabled = !this.undo.length;
    this.root.querySelector<HTMLButtonElement>(".pe-redo")!.disabled = !this.redo.length;
  }

  /**
   * Point elements are updated in place when the count is unchanged, so moving
   * points or the view never drops keyboard focus or an ongoing drag's pointer
   * capture. They're only rebuilt when points are added or removed.
   */
  private syncPoints() {
    const els = this.gPts.querySelectorAll<SVGGElement>(".pe-pt");
    if (els.length !== this.points.length) {
      this.gPts.replaceChildren();
      this.points.forEach((_, i) => this.gPts.append(this.makePoint(i)));
    }
    this.gPts.querySelectorAll<SVGGElement>(".pe-pt").forEach((g, i) => this.updatePointEl(g, i));
  }

  /** Box in the plot's top-right corner with the selected point's exact values. */
  private updateReadout() {
    const p = this.points[this.selected];
    if (!p) {
      this.gReadout.setAttribute("display", "none");
      return;
    }
    this.gReadout.removeAttribute("display");
    const t = this.readoutText;
    t.textContent = "";
    const line = (s: string, dy: number, cls = "") => {
      const span = document.createElementNS(SVG_NS, "tspan");
      span.setAttribute("dy", String(dy));
      if (cls) span.setAttribute("class", cls);
      span.textContent = s;
      t.append(span);
      return span;
    };
    // One line in the strip above the plot, right-aligned.
    const right = this.width - PAD.r - 8;
    t.setAttribute("text-anchor", "end");
    t.setAttribute("x", String(right));
    t.setAttribute("y", "21");
    line(`Point ${this.selected + 1}`, 0, "pe-readout-title");
    line(`   speed ${p[0].toFixed(2)}`, 0);
    line(`   sens ×${p[1].toFixed(3)}`, 0);
    // Size the background to the text.
    const bb = t.getBBox();
    const pad = 6;
    this.readoutBg.setAttribute("x", String(bb.x - pad));
    this.readoutBg.setAttribute("y", String(bb.y - pad + 2));
    this.readoutBg.setAttribute("width", String(bb.width + 2 * pad));
    this.readoutBg.setAttribute("height", String(bb.height + 2 * pad - 4));
    this.readoutBg.setAttribute("rx", "5");
  }

  private label(i: number) {
    const [x, y] = this.points[i];
    return `Point ${i + 1} of ${this.points.length}: speed ${fmtX(x)}, sensitivity ${fmtY(y)}`;
  }

  private updatePointEl(g: SVGGElement, i: number) {
    const [x, y] = this.points[i];
    for (const c of g.querySelectorAll("circle")) {
      c.setAttribute("cx", this.sx(x).toFixed(1));
      c.setAttribute("cy", this.sy(y).toFixed(1));
    }
    g.classList.toggle("pe-sel", i === this.selected);
    g.setAttribute("tabindex", i === this.selected ? "0" : "-1");
    g.setAttribute("aria-label", this.label(i));
    g.setAttribute("aria-valuetext", `speed ${fmtX(x)}, sensitivity ${fmtY(y)}`);
    g.setAttribute("aria-valuenow", fmtY(y));
    g.querySelector("title")!.textContent = `${fmtX(x)} counts/ms → ×${fmtY(y)}`;
  }

  private makePoint(i: number): SVGGElement {
    const g = document.createElementNS(SVG_NS, "g");
    g.setAttribute("class", "pe-pt");
    g.setAttribute("role", "slider");
    g.setAttribute("aria-valuemin", String(POINT_LIMITS.minY));
    g.setAttribute("aria-valuemax", String(POINT_LIMITS.maxY));
    const title = document.createElementNS(SVG_NS, "title");
    const hit = document.createElementNS(SVG_NS, "circle"); // large invisible hit area
    hit.setAttribute("class", "pe-hit");
    hit.setAttribute("r", "12");
    const dot = document.createElementNS(SVG_NS, "circle");
    dot.setAttribute("class", "pe-dot");
    dot.setAttribute("r", "6");
    g.append(title, hit, dot);

    g.addEventListener("focus", () => {
      this.selected = i;
      this.gPts.querySelectorAll(".pe-pt").forEach((el, j) => {
        el.classList.toggle("pe-sel", j === i);
        el.setAttribute("tabindex", j === i ? "0" : "-1");
      });
      this.table.querySelectorAll("tr").forEach((tr, j) => tr.classList.toggle("pe-row-sel", j === i));
      this.updateReadout();
    });
    g.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      this.remove(i);
    });
    g.addEventListener("keydown", (e) => this.onKey(e, i));
    g.addEventListener("pointerdown", (e) => this.startDrag(e, i, g));
    return g;
  }

  private onKey(e: KeyboardEvent, i: number) {
    this.selected = i; // don't rely on the focus event alone
    const { xs, ys } = editSteps(this.view);
    const mul = e.shiftKey ? 0.1 : e.ctrlKey ? 10 : 1;
    const [x, y] = this.points[i];
    const moves: Record<string, Pt> = {
      ArrowLeft: [x - xs * mul, y],
      ArrowRight: [x + xs * mul, y],
      ArrowUp: [x, y + ys * mul],
      ArrowDown: [x, y - ys * mul],
    };
    if (moves[e.key]) {
      e.preventDefault();
      this.move(i, moves[e.key], true);
      this.say(this.label(i));
    } else if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      this.remove(i);
    } else if (e.key === "Insert" || e.key === "+") {
      e.preventDefault();
      this.insertAfter(i);
    } else if (e.key === "Home" || e.key === "End" || e.key === "PageUp" || e.key === "PageDown") {
      e.preventDefault();
      const j = e.key === "Home" ? 0 : e.key === "End" ? this.points.length - 1
        : Math.max(0, Math.min(this.points.length - 1, i + (e.key === "PageDown" ? 1 : -1)));
      this.focusPoint(j);
    }
  }

  private startDrag(e: PointerEvent, i: number, g: SVGGElement) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation(); // not a pan
    this.selected = i;
    g.focus();
    g.setPointerCapture(e.pointerId);
    this.snapshot();
    // Relative dragging: the point follows the pointer's movement from where it
    // was grabbed (no jump), and Shift makes the movement 10× finer.
    let last = this.fromScreen(e);
    let virt: Pt = [...this.points[i]];
    const onMove = (ev: PointerEvent) => {
      const now = this.fromScreen(ev);
      const k = ev.shiftKey ? 0.1 : 1;
      virt = [virt[0] + (now[0] - last[0]) * k, virt[1] + (now[1] - last[1]) * k];
      last = now;
      // Fine drags skip snapping, so Shift really gives sub-grid precision.
      const snapOn = this.snap && !ev.altKey && !ev.shiftKey;
      this.move(i, this.snapPt(virt, snapOn), false, true);
    };
    const onUp = () => {
      g.removeEventListener("pointermove", onMove);
      g.removeEventListener("pointerup", onUp);
      g.removeEventListener("pointercancel", onUp);
      this.changed(); // refit + notify once, at the end
    };
    g.addEventListener("pointermove", onMove);
    g.addEventListener("pointerup", onUp);
    g.addEventListener("pointercancel", onUp);
  }

  private renderTable() {
    // Don't rebuild while the user is typing in it (keeps focus and caret).
    if (this.root.querySelector(".pe-table")!.contains(document.activeElement) && this.table.rows.length === this.points.length) {
      this.points.forEach(([x, y], i) => {
        const [ix, iy] = this.table.rows[i].querySelectorAll("input");
        if (document.activeElement !== ix) ix.value = fmtX(x);
        if (document.activeElement !== iy) iy.value = fmtY(y);
      });
      return;
    }
    this.table.replaceChildren();
    this.points.forEach(([x, y], i) => {
      const tr = document.createElement("tr");
      if (i === this.selected) tr.className = "pe-row-sel";
      tr.innerHTML = `
        <th scope="row">${i + 1}</th>
        <td><input type="number" step="0.01" min="${POINT_LIMITS.minX}" max="${POINT_LIMITS.maxX}"
             aria-label="Point ${i + 1} speed" value="${fmtX(x)}" /></td>
        <td><input type="number" step="0.001" min="${POINT_LIMITS.minY}" max="${POINT_LIMITS.maxY}"
             aria-label="Point ${i + 1} sensitivity" value="${fmtY(y)}" /></td>
        <td><button type="button" aria-label="Remove point ${i + 1}">Remove</button></td>`;
      const [ix, iy] = tr.querySelectorAll("input");
      const commit = () => {
        const nx = Number(ix.value), ny = Number(iy.value);
        if (!Number.isFinite(nx) || !Number.isFinite(ny)) return;
        // Typing an x past a neighbour is allowed here: re-sort instead of clamping.
        this.snapshot();
        this.points[i] = [nx, Math.min(POINT_LIMITS.maxY, Math.max(POINT_LIMITS.minY, ny))];
        this.points = sorted(this.points);
        this.changed();
      };
      ix.addEventListener("change", commit);
      iy.addEventListener("change", commit);
      tr.querySelector("button")!.addEventListener("click", () => this.remove(i));
      this.table.append(tr);
    });
  }
}
