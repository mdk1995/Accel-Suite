// Point-based curve editor: drag points on an SVG chart, or use the keyboard
// and the numeric table for exact values. The table is the fully accessible
// path; the chart mirrors it.
//
// Mouse:    drag a point · double-click empty space to add · double-click a point to remove
//           hold Alt while dragging to turn snapping off
// Keyboard: Tab to a point · arrows move it (Shift = fine, Ctrl = coarse)
//           Delete removes · Insert / + adds a point after it · Home / End jump
//           Ctrl+Z / Ctrl+Y undo / redo

import { Interp, POINT_LIMITS, Pt, buildSpline, sorted, toLut, validatePoints } from "./spline";

// A compact viewBox so labels stay readable when the chart is scaled down.
const W = 520, H = 340;
const PAD = { l: 52, r: 14, t: 12, b: 44 };
/** Speed-axis ranges (counts/ms) offered in the editor. */
const X_RANGES = [25, 50, 75, 100, 125, 150, 200, 300, 400, 600, 1000];
const SVG_NS = "http://www.w3.org/2000/svg";

export interface PointEditorOptions {
  onChange(points: Pt[], interp: Interp): void;
}

const fmtX = (v: number) => (Math.round(v * 100) / 100).toString();
const fmtY = (v: number) => (Math.round(v * 1000) / 1000).toString();

export class PointEditor {
  private points: Pt[] = [];
  private interp: Interp = "monotone";
  private selected = 0;
  private undo: Pt[][] = [];
  private redo: Pt[][] = [];
  private xMax = 100;
  private yMax = 2;
  private snap = true;
  private showLut = false;

  private svg: SVGSVGElement;
  private gGrid: SVGGElement;
  private path: SVGPathElement;
  private gLut: SVGGElement;
  private gPts: SVGGElement;
  private table: HTMLTableSectionElement;
  private info: HTMLElement;
  private live: HTMLElement;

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
        <label>Speed range
          <select class="pe-xmax">
            ${X_RANGES.map((v) => `<option value="${v}">0–${v}</option>`).join("")}
          </select>
        </label>
        <button type="button" class="pe-fit">Fit view</button>
        <label class="check"><input type="checkbox" class="pe-snap" checked /> Snap to grid</label>
        <label class="check"><input type="checkbox" class="pe-showlut" /> Show RawAccel points</label>
        <span class="pe-spacer"></span>
        <button type="button" class="pe-undo" aria-keyshortcuts="Control+Z">Undo</button>
        <button type="button" class="pe-redo" aria-keyshortcuts="Control+Y">Redo</button>
      </div>
      <svg class="pe-chart" viewBox="0 0 ${W} ${H}" role="group"
           aria-label="Curve chart. Tab to a point and use the arrow keys to move it."></svg>
      <p class="hint pe-help">
        Drag points (hold Shift for 10× finer movement, Alt to turn off snapping), or Tab to one and use the arrow
        keys (Shift = fine, Ctrl = coarse). Double-click empty space to add a point; double-click a point or press
        Delete to remove it. Ctrl+Z / Ctrl+Y undo and redo.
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
    const mk = <K extends keyof SVGElementTagNameMap>(tag: K, cls: string) => {
      const el = document.createElementNS(SVG_NS, tag);
      el.setAttribute("class", cls);
      this.svg.append(el);
      return el;
    };
    this.gGrid = mk("g", "pe-grid");
    this.path = mk("path", "pe-curve");
    this.gLut = mk("g", "pe-lut");
    this.gPts = mk("g", "pe-points");
    this.table = root.querySelector("tbody")!;
    this.info = root.querySelector(".pe-info")!;
    this.live = root.querySelector(".pe-live")!;

    const q = <T extends HTMLElement>(s: string) => root.querySelector<T>(s)!;
    q<HTMLSelectElement>(".pe-interp").addEventListener("change", (e) => {
      this.interp = (e.target as HTMLSelectElement).value as Interp;
      this.changed();
    });
    q<HTMLSelectElement>(".pe-xmax").addEventListener("change", (e) => {
      this.xMax = Number((e.target as HTMLSelectElement).value);
      this.fitY();
      this.render();
    });
    q(".pe-fit").addEventListener("click", () => this.fitView());
    q<HTMLInputElement>(".pe-snap").addEventListener("change", (e) => (this.snap = (e.target as HTMLInputElement).checked));
    q<HTMLInputElement>(".pe-showlut").addEventListener("change", (e) => {
      this.showLut = (e.target as HTMLInputElement).checked;
      this.render();
    });
    q(".pe-undo").addEventListener("click", () => this.doUndo());
    q(".pe-redo").addEventListener("click", () => this.doRedo());
    q(".pe-add").addEventListener("click", () => this.insertAfter(this.selected));
    this.svg.addEventListener("dblclick", (e) => {
      if ((e.target as Element).closest(".pe-pt")) return;
      const [x, y] = this.fromScreen(e);
      this.addPoint([x, y]);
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
    this.fitView();
  }

  get value(): { points: Pt[]; interp: Interp } {
    return { points: this.points.map((p) => [p[0], p[1]] as Pt), interp: this.interp };
  }

  // ---------- coordinates ----------

  private sx = (x: number) => PAD.l + (x / this.xMax) * (W - PAD.l - PAD.r);
  private sy = (y: number) => H - PAD.b - (y / this.yMax) * (H - PAD.t - PAD.b);

  private fromScreen(e: MouseEvent): Pt {
    const r = this.svg.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W;
    const py = ((e.clientY - r.top) / r.height) * H;
    const x = ((px - PAD.l) / (W - PAD.l - PAD.r)) * this.xMax;
    const y = ((H - PAD.b - py) / (H - PAD.t - PAD.b)) * this.yMax;
    return [x, y];
  }

  private gridStep() {
    const xs = this.xMax <= 50 ? 0.5 : this.xMax <= 200 ? 1 : 5;
    const ys = this.yMax <= 3 ? 0.01 : 0.05;
    return { xs, ys };
  }

  private snapPt([x, y]: Pt, on: boolean): Pt {
    if (!on) return [x, y];
    const { xs, ys } = this.gridStep();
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

  /** Full re-render + notify. (Callers take the undo snapshot first.) */
  private changed() {
    this.render();
    this.opts.onChange(this.value.points, this.interp);
  }

  /**
   * Moving a point keeps the point count, so its SVG element is updated in
   * place instead of rebuilt: rebuilding would drop keyboard focus and the
   * pointer capture of an ongoing drag.
   */
  private move(i: number, p: Pt, record: boolean, notify = true) {
    if (record) this.snapshot();
    this.points[i] = this.constrain(i, p);
    this.render(true);
    this.updatePointEl(i);
    if (notify) this.opts.onChange(this.value.points, this.interp);
  }

  private updatePointEl(i: number) {
    const g = this.gPts.querySelectorAll<SVGGElement>(".pe-pt")[i];
    if (!g) return;
    const [x, y] = this.points[i];
    for (const c of g.querySelectorAll("circle")) {
      c.setAttribute("cx", this.sx(x).toFixed(1));
      c.setAttribute("cy", this.sy(Math.min(y, this.yMax * 1.05)).toFixed(1));
    }
    g.setAttribute("aria-label", this.label(i));
    g.setAttribute("aria-valuetext", `speed ${fmtX(x)}, sensitivity ${fmtY(y)}`);
    g.setAttribute("aria-valuenow", fmtY(y));
    g.querySelector("title")!.textContent = `${fmtX(x)} counts/ms → ×${fmtY(y)}`;
  }

  private addPoint(p: Pt) {
    if (this.points.length >= POINT_LIMITS.maxPoints) {
      this.say(`At most ${POINT_LIMITS.maxPoints} points.`);
      return;
    }
    const [x, y] = this.snapPt(p, this.snap);
    const i = this.points.findIndex((q) => q[0] > x);
    const at = i < 0 ? this.points.length : i;
    // Reject if too close to a neighbour.
    const near = this.points.some((q) => Math.abs(q[0] - x) < POINT_LIMITS.minDx);
    if (near || x < POINT_LIMITS.minX || x > POINT_LIMITS.maxX) return;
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
      const step = Math.max(1, this.xMax * 0.1);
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

  // ---------- view ----------

  private fitY() {
    const top = Math.max(...this.points.map((p) => p[1]), 1);
    this.yMax = Math.max(1.5, Math.ceil(top * 1.25 * 10) / 10);
  }

  private fitView() {
    const right = Math.max(...this.points.map((p) => p[0]));
    this.xMax = X_RANGES.find((o) => o >= right * 1.1) ?? X_RANGES[X_RANGES.length - 1];
    this.root.querySelector<HTMLSelectElement>(".pe-xmax")!.value = String(this.xMax);
    this.fitY();
    this.render();
  }

  private focusPoint(i: number) {
    requestAnimationFrame(() => this.gPts.querySelectorAll<SVGElement>(".pe-pt")[i]?.focus());
  }

  /** `keepPoints`: leave the point elements alone (see `move`). */
  private render(keepPoints = false) {
    // Grid + axis labels
    this.gGrid.replaceChildren();
    const line = (x1: number, y1: number, x2: number, y2: number, cls = "") => {
      const l = document.createElementNS(SVG_NS, "line");
      Object.entries({ x1, y1, x2, y2 }).forEach(([k, v]) => l.setAttribute(k, String(v)));
      if (cls) l.setAttribute("class", cls);
      this.gGrid.append(l);
    };
    const text = (x: number, y: number, s: string, anchor = "middle") => {
      const t = document.createElementNS(SVG_NS, "text");
      t.setAttribute("x", String(x));
      t.setAttribute("y", String(y));
      t.setAttribute("text-anchor", anchor);
      t.textContent = s;
      this.gGrid.append(t);
    };
    for (let i = 0; i <= 5; i++) {
      const xv = (this.xMax * i) / 5, yv = (this.yMax * i) / 5;
      line(this.sx(xv), PAD.t, this.sx(xv), H - PAD.b);
      line(PAD.l, this.sy(yv), W - PAD.r, this.sy(yv));
      text(this.sx(xv), H - PAD.b + 16, fmtX(xv));
      text(PAD.l - 8, this.sy(yv) + 4, yv.toFixed(2), "end");
    }
    line(PAD.l, this.sy(1), W - PAD.r, this.sy(1), "pe-one");
    text((W + PAD.l) / 2, H - 6, "speed (counts/ms)");
    const yl = document.createElementNS(SVG_NS, "text");
    yl.setAttribute("transform", `translate(14 ${(H - PAD.b + PAD.t) / 2}) rotate(-90)`);
    yl.setAttribute("text-anchor", "middle");
    yl.textContent = "sensitivity ×";
    this.gGrid.append(yl);

    // Curve
    const f = buildSpline(this.points, this.interp);
    let d = "";
    for (let i = 0; i <= 400; i++) {
      const x = (this.xMax * i) / 400;
      const y = Math.min(this.yMax * 1.05, f(x));
      d += `${i ? "L" : "M"}${this.sx(x).toFixed(1)} ${this.sy(y).toFixed(1)}`;
    }
    this.path.setAttribute("d", d);

    // RawAccel sample points (optional)
    this.gLut.replaceChildren();
    const lut = toLut(this.points, this.interp);
    if (this.showLut) {
      for (let i = 0; i < lut.data.length; i += 2) {
        if (lut.data[i] > this.xMax) break;
        const c = document.createElementNS(SVG_NS, "circle");
        c.setAttribute("cx", this.sx(lut.data[i]).toFixed(1));
        c.setAttribute("cy", this.sy(lut.data[i + 1]).toFixed(1));
        c.setAttribute("r", "1.6");
        this.gLut.append(c);
      }
    }

    // Points
    if (!keepPoints) {
      this.gPts.replaceChildren();
      this.points.forEach((p, i) => this.gPts.append(this.makePoint(p, i)));
    }

    // Table
    this.renderTable();

    const err = validatePoints(this.points);
    this.info.textContent = err
      ? err
      : `${this.points.length} control points → ${lut.points} RawAccel points ` +
        `(max deviation ${(lut.maxRelError * 100).toFixed(4)}%).`;
    const undoBtn = this.root.querySelector<HTMLButtonElement>(".pe-undo")!;
    const redoBtn = this.root.querySelector<HTMLButtonElement>(".pe-redo")!;
    undoBtn.disabled = !this.undo.length;
    redoBtn.disabled = !this.redo.length;
  }

  private label(i: number) {
    const [x, y] = this.points[i];
    return `Point ${i + 1} of ${this.points.length}: speed ${fmtX(x)}, sensitivity ${fmtY(y)}`;
  }

  private makePoint([x, y]: Pt, i: number): SVGGElement {
    const g = document.createElementNS(SVG_NS, "g");
    g.setAttribute("class", "pe-pt" + (i === this.selected ? " pe-sel" : ""));
    g.setAttribute("tabindex", i === this.selected ? "0" : "-1");
    g.setAttribute("role", "slider");
    g.setAttribute("aria-label", this.label(i));
    g.setAttribute("aria-valuetext", `speed ${fmtX(x)}, sensitivity ${fmtY(y)}`);
    g.setAttribute("aria-valuenow", fmtY(y));
    g.setAttribute("aria-valuemin", String(POINT_LIMITS.minY));
    g.setAttribute("aria-valuemax", String(POINT_LIMITS.maxY));
    const hit = document.createElementNS(SVG_NS, "circle"); // large invisible hit area
    hit.setAttribute("class", "pe-hit");
    const dot = document.createElementNS(SVG_NS, "circle");
    dot.setAttribute("class", "pe-dot");
    for (const c of [hit, dot]) {
      c.setAttribute("cx", this.sx(x).toFixed(1));
      c.setAttribute("cy", this.sy(Math.min(y, this.yMax * 1.05)).toFixed(1));
    }
    hit.setAttribute("r", "12");
    dot.setAttribute("r", "6");
    const title = document.createElementNS(SVG_NS, "title");
    title.textContent = `${fmtX(x)} counts/ms → ×${fmtY(y)}`;
    g.append(title, hit, dot);

    g.addEventListener("focus", () => {
      this.selected = i;
      this.gPts.querySelectorAll(".pe-pt").forEach((el, j) => {
        el.classList.toggle("pe-sel", j === i);
        el.setAttribute("tabindex", j === i ? "0" : "-1");
      });
      this.table.querySelectorAll("tr").forEach((tr, j) => tr.classList.toggle("pe-row-sel", j === i));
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
    const { xs, ys } = this.gridStep();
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
      // Update in place; notify the app only when the drag ends.
      this.move(i, this.snapPt(virt, snapOn), false, false);
    };
    const onUp = () => {
      g.removeEventListener("pointermove", onMove);
      g.removeEventListener("pointerup", onUp);
      g.removeEventListener("pointercancel", onUp);
      this.changed();
      this.focusPoint(i);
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
