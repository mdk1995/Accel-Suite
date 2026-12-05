// Point-based curve editor: drag points on the chart, or use the keyboard and
// the numeric table for exact values. The table is the fully accessible path;
// the chart mirrors it. Chart behaviour (pixel layout, auto-fit, zoom, pan)
// comes from the shared SvgChart.
//
// Mouse:    drag a point (Shift = 10× finer, Alt = no snapping)
//           double-click empty space to add, double-click a point to remove
// Keyboard: Tab to a point, arrows move it (Shift = fine, Ctrl = coarse)
//           Delete removes, Insert or + adds a point after it, Home / End jump
//           Ctrl+Z / Ctrl+Y undo and redo

import { editSteps, fitView, niceStep } from "./chart-view";
import { Interp, POINT_LIMITS, Pt, buildSpline, sorted, toLut, validatePoints } from "./spline";
import { Marker, SVG_NS, SvgChart, VIEW_TOOLBAR_HTML } from "./svg-chart";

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
  private snap = true;
  private showLut = false;

  private chart: SvgChart;
  private path!: SVGPathElement;
  private gLut!: SVGGElement;
  private gPts!: SVGGElement;
  private table: HTMLTableSectionElement;
  private info: HTMLElement;
  private live: HTMLElement;

  constructor(private root: HTMLElement, private opts: PointEditorOptions) {
    root.classList.add("pe");
    root.innerHTML = `
      <div class="toolbar" role="group" aria-label="Curve editor options">
        <label>Spline
          <select class="pe-interp">
            <option value="monotone">Smooth, no overshoot (recommended)</option>
            <option value="natural">Smoothest (may overshoot)</option>
            <option value="linear">Straight lines</option>
          </select>
        </label>
        <label class="check"><input type="checkbox" class="pe-snap" checked /> Snap to grid</label>
        <label class="check"><input type="checkbox" class="pe-showlut" /> Show RawAccel points</label>
        <span class="spacer"></span>
        <button type="button" class="pe-measure">Measure my speed</button>
        <button type="button" class="pe-undo" aria-keyshortcuts="Control+Z">Undo</button>
        <button type="button" class="pe-redo" aria-keyshortcuts="Control+Y">Redo</button>
      </div>
      <div class="toolbar pe-view-bar" role="group" aria-label="Chart view">${VIEW_TOOLBAR_HTML}</div>
      <div class="pe-chart-host"></div>
      <p class="hint pe-help">
        Drag points (Shift for 10× finer movement, Alt to turn off snapping), or Tab to one and use the arrow keys
        (Shift is fine, Ctrl is coarse). Double-click empty space to add a point; double-click a point or press
        Delete to remove it. Scroll to zoom around the cursor (Shift: speed only, Alt: sensitivity only) and drag
        empty space to pan. Zooming in makes snapping and arrow-key steps finer.
      </p>
      <p class="pe-info hint" aria-live="polite"></p>
      <p class="sr-only pe-live" aria-live="assertive"></p>
      <table class="results pe-table">
        <caption class="hint">Exact values. Speed in counts/ms, sensitivity as a multiplier (1 means unchanged).</caption>
        <thead><tr><th scope="col">Point</th><th scope="col">Speed</th><th scope="col">Sensitivity</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
        <tbody></tbody>
      </table>
      <button type="button" class="pe-add">Add point</button>`;

    this.chart = new SvgChart(root.querySelector(".pe-chart-host")!, {
      label: "Curve chart. Tab to a point and use the arrow keys to move it.",
      fit: (markers) => fitView(this.points, markers.map((m) => m.x)),
      draw: () => this.drawContent(),
      curveAt: (x) => buildSpline(this.points, this.interp)(x),
    });
    this.chart.bindToolbar(root.querySelector(".pe-view-bar")!);
    this.path = this.chart.el("path", this.chart.plot, "ch-curve");
    this.gLut = this.chart.el("g", this.chart.plot, "pe-lut");
    this.gPts = this.chart.el("g", this.chart.plot, "pe-points");
    this.table = root.querySelector("tbody")!;
    this.info = root.querySelector(".pe-info")!;
    this.live = root.querySelector(".pe-live")!;

    const q = <T extends HTMLElement>(s: string) => root.querySelector<T>(s)!;
    q<HTMLSelectElement>(".pe-interp").addEventListener("change", (e) => {
      this.interp = (e.target as HTMLSelectElement).value as Interp;
      this.changed();
    });
    q<HTMLInputElement>(".pe-snap").addEventListener("change", (e) => (this.snap = (e.target as HTMLInputElement).checked));
    q<HTMLInputElement>(".pe-showlut").addEventListener("change", (e) => {
      this.showLut = (e.target as HTMLInputElement).checked;
      this.chart.render();
    });
    q(".pe-measure").addEventListener("click", () => this.opts.onMeasure?.());
    q(".pe-undo").addEventListener("click", () => this.doUndo());
    q(".pe-redo").addEventListener("click", () => this.doRedo());
    q(".pe-add").addEventListener("click", () => this.insertAfter(this.selected));

    this.chart.svg.addEventListener("dblclick", (e) => {
      if ((e.target as Element).closest(".pe-pt")) return;
      this.addPoint(this.chart.fromScreen(e));
    });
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
    this.chart.setAutoFit(true);
  }

  get value(): { points: Pt[]; interp: Interp } {
    return { points: this.points.map((p) => [p[0], p[1]] as Pt), interp: this.interp };
  }

  /** Measured-speed lines; included in auto-fit. */
  setMarkers(markers: Marker[]) {
    this.chart.setMarkers(markers);
  }

  /** Live mouse speed (counts/ms) or null. */
  setLive(speed: number | null) {
    this.chart.setLive(speed);
  }

  /** Turns auto-fit back on so `x` is in view; returns the right edge of the view. */
  showUpTo(x: number): number {
    this.chart.setAutoFit(true);
    if (this.chart.view.x1 < x) {
      this.chart.view = fitView(this.points, [x, ...this.chart.markers.map((m) => m.x)]);
      this.chart.render();
    }
    return Math.round(this.chart.view.x1);
  }

  // ---------- edits ----------

  private snapPt([x, y]: Pt, on: boolean): Pt {
    if (!on) return [x, y];
    const { xs, ys } = editSteps(this.chart.view);
    return [Math.round(x / xs) * xs, Math.round(y / ys) * ys];
  }

  /** Keeps a point inside limits and strictly between its neighbours. */
  private constrain(i: number, [x, y]: Pt): Pt {
    const L = POINT_LIMITS;
    const lo = i > 0 ? this.points[i - 1][0] + L.minDx : L.minX;
    const hi = i < this.points.length - 1 ? this.points[i + 1][0] - L.minDx : L.maxX;
    return [Math.min(hi, Math.max(lo, x)), Math.min(L.maxY, Math.max(L.minY, y))];
  }

  private snapshot() {
    this.undo.push(this.points.map((p) => [p[0], p[1]] as Pt));
    if (this.undo.length > 200) this.undo.shift();
    this.redo = [];
  }

  /** Refit (if auto) + redraw + notify. Callers take the undo snapshot first. */
  private changed() {
    this.chart.refit();
    this.chart.render();
    this.opts.onChange(this.value.points, this.interp);
  }

  /** `live`: during a drag the view stays put and the app is notified when it ends. */
  private move(i: number, p: Pt, record: boolean, live = false) {
    if (record) this.snapshot();
    this.points[i] = this.constrain(i, p);
    if (live) this.chart.render();
    else this.changed();
  }

  private addPoint(p: Pt) {
    if (this.points.length >= POINT_LIMITS.maxPoints) {
      this.say(`A curve can have at most ${POINT_LIMITS.maxPoints} points.`);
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
      const v = this.chart.view;
      this.addPoint([Math.min(POINT_LIMITS.maxX, a[0] + Math.max(1, niceStep((v.x1 - v.x0) / 10))), a[1]]);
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

  // ---------- drawing (called by the chart after it draws the axes) ----------

  private drawContent() {
    const c = this.chart, v = c.view;
    const f = buildSpline(this.points, this.interp);
    const n = Math.max(50, Math.floor(c.width / 2));
    let d = "";
    for (let i = 0; i <= n; i++) {
      const x = v.x0 + ((v.x1 - v.x0) * i) / n;
      d += `${i ? "L" : "M"}${c.sx(x).toFixed(1)} ${c.sy(f(x)).toFixed(1)}`;
    }
    this.path.setAttribute("d", d);

    this.gLut.replaceChildren();
    const lut = toLut(this.points, this.interp);
    if (this.showLut) {
      for (let i = 0; i < lut.data.length; i += 2) {
        const x = lut.data[i];
        if (x < v.x0 || x > v.x1) continue;
        const dot = c.el("circle", this.gLut);
        dot.setAttribute("cx", c.sx(x).toFixed(1));
        dot.setAttribute("cy", c.sy(lut.data[i + 1]).toFixed(1));
        dot.setAttribute("r", "1.8");
      }
    }

    this.syncPoints();
    const p = this.points[this.selected];
    c.drawReadout(p ? [{ text: `Point ${this.selected + 1}`, strong: true }, { text: `speed ${p[0].toFixed(2)}` }, { text: `sensitivity ×${p[1].toFixed(3)}` }] : null);
    this.renderTable();

    const err = validatePoints(this.points);
    this.info.textContent = err
      ? err
      : `${this.points.length} control points become ${lut.points} RawAccel points ` +
        `(largest difference from the spline: ${(lut.maxRelError * 100).toFixed(4)}%).`;
    this.root.querySelector<HTMLButtonElement>(".pe-undo")!.disabled = !this.undo.length;
    this.root.querySelector<HTMLButtonElement>(".pe-redo")!.disabled = !this.redo.length;
  }

  /**
   * Point elements are updated in place when the count is unchanged, so moving
   * points or the view never drops keyboard focus or an ongoing drag's pointer
   * capture. They're only rebuilt when points are added or removed.
   */
  private syncPoints() {
    if (this.gPts.querySelectorAll(".pe-pt").length !== this.points.length) {
      this.gPts.replaceChildren();
      this.points.forEach((_, i) => this.gPts.append(this.makePoint(i)));
    }
    this.gPts.querySelectorAll<SVGGElement>(".pe-pt").forEach((g, i) => this.updatePointEl(g, i));
  }

  private label(i: number) {
    const [x, y] = this.points[i];
    return `Point ${i + 1} of ${this.points.length}: speed ${fmtX(x)}, sensitivity ${fmtY(y)}`;
  }

  private updatePointEl(g: SVGGElement, i: number) {
    const [x, y] = this.points[i];
    for (const c of g.querySelectorAll("circle")) {
      c.setAttribute("cx", this.chart.sx(x).toFixed(1));
      c.setAttribute("cy", this.chart.sy(y).toFixed(1));
    }
    g.classList.toggle("pe-sel", i === this.selected);
    g.setAttribute("tabindex", i === this.selected ? "0" : "-1");
    g.setAttribute("aria-label", this.label(i));
    g.setAttribute("aria-valuetext", `speed ${fmtX(x)}, sensitivity ${fmtY(y)}`);
    g.setAttribute("aria-valuenow", fmtY(y));
    g.querySelector("title")!.textContent = `${fmtX(x)} counts/ms: ×${fmtY(y)}`;
  }

  private makePoint(i: number): SVGGElement {
    const g = document.createElementNS(SVG_NS, "g");
    g.setAttribute("class", "pe-pt");
    g.setAttribute("role", "slider");
    g.setAttribute("aria-valuemin", String(POINT_LIMITS.minY));
    g.setAttribute("aria-valuemax", String(POINT_LIMITS.maxY));
    g.append(document.createElementNS(SVG_NS, "title"));
    const hit = this.chart.el("circle", g, "pe-hit"); // large invisible hit area
    hit.setAttribute("r", "12");
    const dot = this.chart.el("circle", g, "pe-dot");
    dot.setAttribute("r", "6");

    g.addEventListener("focus", () => {
      this.selected = i;
      this.gPts.querySelectorAll(".pe-pt").forEach((el, j) => {
        el.classList.toggle("pe-sel", j === i);
        el.setAttribute("tabindex", j === i ? "0" : "-1");
      });
      this.table.querySelectorAll("tr").forEach((tr, j) => tr.classList.toggle("pe-row-sel", j === i));
      this.chart.render();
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
    const { xs, ys } = editSteps(this.chart.view);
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
    e.stopPropagation(); // a point drag, not a pan
    this.selected = i;
    g.focus();
    g.setPointerCapture(e.pointerId);
    this.snapshot();
    // Relative dragging: the point follows the pointer's movement from where it
    // was grabbed (no jump), and Shift makes the movement 10× finer.
    let last = this.chart.fromScreen(e);
    let virt: Pt = [...this.points[i]];
    const onMove = (ev: PointerEvent) => {
      const now = this.chart.fromScreen(ev);
      const k = ev.shiftKey ? 0.1 : 1;
      virt = [virt[0] + (now[0] - last[0]) * k, virt[1] + (now[1] - last[1]) * k];
      last = now;
      this.move(i, this.snapPt(virt, this.snap && !ev.altKey && !ev.shiftKey), false, true);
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
