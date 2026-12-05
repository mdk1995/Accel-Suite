// Preview chart for the built-in curve types (Off, Classic, Natural, Power).
// Uses the same SvgChart as the custom point editor, so both charts scale,
// zoom and read the same way. Hovering shows the value under the cursor.

import { fitView } from "./chart-view";
import { Curve, outputSens } from "./curve";
import { Pt } from "./spline";
import { Marker, SvgChart, VIEW_TOOLBAR_HTML } from "./svg-chart";

/** Range the preview samples when fitting: enough to show where the curve settles. */
const SAMPLE_TO = 120;

export class CurvePreview {
  private chart: SvgChart;
  private path: SVGPathElement;
  private summary: HTMLElement;
  private curve: Curve | null = null;
  private hoverX: number | null = null;

  constructor(root: HTMLElement) {
    root.innerHTML = `
      <div class="toolbar cp-view-bar" role="group" aria-label="Chart view">${VIEW_TOOLBAR_HTML}</div>
      <div class="cp-host"></div>
      <p class="hint cp-summary"></p>`;
    this.summary = root.querySelector(".cp-summary")!;
    this.chart = new SvgChart(root.querySelector(".cp-host")!, {
      label: "Sensitivity curve preview",
      fit: (markers) => fitView(this.samples(), markers.map((m) => m.x)),
      draw: () => this.draw(),
      curveAt: (x) => (this.curve ? outputSens(this.curve, x) : 1),
    });
    this.chart.bindToolbar(root.querySelector(".cp-view-bar")!);
    this.path = this.chart.el("path", this.chart.plot, "ch-curve");

    // Readout follows the cursor.
    this.chart.svg.addEventListener("pointermove", (e) => {
      const [x] = this.chart.fromScreen(e);
      const v = this.chart.view;
      this.hoverX = x >= v.x0 && x <= v.x1 ? x : null;
      this.drawReadout();
    });
    this.chart.svg.addEventListener("pointerleave", () => {
      this.hoverX = null;
      this.drawReadout();
    });
  }

  setCurve(c: Curve) {
    this.curve = c;
    this.chart.refit();
    this.chart.render();
    this.summary.textContent = this.describe(c);
  }

  setMarkers(m: Marker[]) {
    this.chart.setMarkers(m);
  }

  /** Live mouse speed (counts/ms) or null. */
  setLive(speed: number | null) {
    this.chart.setLive(speed);
  }

  private samples(): Pt[] {
    if (!this.curve) return [[0, 1], [100, 1]];
    const out: Pt[] = [];
    for (let i = 0; i <= 60; i++) {
      const x = (SAMPLE_TO * i) / 60;
      out.push([x, outputSens(this.curve, x)]);
    }
    return out;
  }

  private draw() {
    if (!this.curve) return;
    const c = this.chart, v = c.view;
    const n = Math.max(50, Math.floor(c.width / 2));
    let d = "";
    for (let i = 0; i <= n; i++) {
      const x = v.x0 + ((v.x1 - v.x0) * i) / n;
      d += `${i ? "L" : "M"}${c.sx(x).toFixed(1)} ${c.sy(outputSens(this.curve, x)).toFixed(1)}`;
    }
    this.path.setAttribute("d", d);
    this.drawReadout();
  }

  private drawReadout() {
    if (!this.curve || this.hoverX == null) {
      this.chart.drawReadout(null);
      return;
    }
    this.chart.drawReadout([
      { text: `speed ${this.hoverX.toFixed(1)}`, strong: true },
      { text: `sensitivity ×${outputSens(this.curve, this.hoverX).toFixed(3)}` },
    ]);
  }

  /** Text alternative for screen readers. */
  private describe(c: Curve): string {
    const at = [0, 10, 25, 50, 100].map((v) => `×${outputSens(c, v).toFixed(2)} at ${v}`);
    return `Sensitivity by speed (counts/ms): ${at.join(", ")}. Approximate preview; RawAccel computes the exact curve.`;
  }
}
