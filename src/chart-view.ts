// View maths for the point editor: which part of the (speed, sensitivity)
// plane is visible, nice tick steps, auto-fit, zoom around a point, pan.
// Pure functions so they can be unit-tested.

import { POINT_LIMITS, Pt } from "./spline";

export interface View {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

/** Hard limits of the viewable area and the smallest allowed spans. */
export const VIEW_LIMITS = {
  xMin: 0,
  xMax: POINT_LIMITS.maxX,
  yMin: 0,
  yMax: POINT_LIMITS.maxY + 0.5,
  minXSpan: 0.5,
  minYSpan: 0.02,
};

/** Largest 1/2/5 × 10^k step that is <= `raw` (or the smallest one above 0). */
export function niceStep(raw: number): number {
  if (!(raw > 0) || !Number.isFinite(raw)) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / p;
  return (m >= 5 ? 5 : m >= 2 ? 2 : 1) * p;
}

/** Tick values covering [a, b] with about `target` intervals. */
export function ticks(a: number, b: number, target = 6): number[] {
  const step = niceStep((b - a) / target);
  const dec = decimalsFor(step);
  const out: number[] = [];
  // Integer multiples of the step, rounded to its decimals: no 1.2000000000000002.
  // "+ 0" turns -0 into 0 so the axis never prints "-0".
  for (let k = Math.ceil(a / step - 1e-9); k <= Math.floor(b / step + 1e-9); k++) {
    out.push(Number((k * step).toFixed(dec)) + 0);
  }
  return out;
}

/** Decimal places needed to print ticks of this step without noise. */
export function decimalsFor(step: number): number {
  return Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
}

/** Keeps a view inside the limits with at least the minimum spans, preserving its size where possible. */
export function clampView(v: View): View {
  const L = VIEW_LIMITS;
  const fit = (a: number, b: number, lo: number, hi: number, minSpan: number): [number, number] => {
    let span = Math.min(hi - lo, Math.max(minSpan, b - a));
    const mid = (a + b) / 2;
    let s = mid - span / 2, e = mid + span / 2;
    if (s < lo) [s, e] = [lo, lo + span];
    if (e > hi) [s, e] = [hi - span, hi];
    return [s, e];
  };
  const [x0, x1] = fit(v.x0, v.x1, L.xMin, L.xMax, L.minXSpan);
  const [y0, y1] = fit(v.y0, v.y1, L.yMin, L.yMax, L.minYSpan);
  return { x0, x1, y0, y1 };
}

/**
 * A view showing every point (and any extra x values, e.g. measured-speed
 * markers) with some headroom. Speed always starts at 0; sensitivity hugs the
 * data so small differences are visible. Edges are rounded to nice steps so
 * small edits rarely move the axes.
 */
export function fitView(points: Pt[], extraX: number[] = []): View {
  const xs = [...points.map((p) => p[0]), ...extraX];
  const ys = points.map((p) => p[1]);
  const right = Math.max(10, ...xs) * 1.08;
  const xStep = niceStep(right / 8);
  const x1 = Math.ceil(right / xStep) * xStep;

  const lo = Math.min(...ys, 1), hi = Math.max(...ys, 1); // always include 1× (no change)
  const pad = Math.max((hi - lo) * 0.15, 0.05);
  const yStep = niceStep((hi - lo + 2 * pad) / 8);
  const y0 = Math.max(0, Math.floor((lo - pad) / yStep) * yStep);
  const y1 = Math.ceil((hi + pad) / yStep) * yStep;
  return clampView({ x0: 0, x1, y0, y1 });
}

/** Zooms by `factor` (< 1 zooms in) around (cx, cy); `axes` limits it to one axis. */
export function zoomAt(v: View, cx: number, cy: number, factor: number, axes: "both" | "x" | "y" = "both"): View {
  const zx = axes !== "y" ? factor : 1;
  const zy = axes !== "x" ? factor : 1;
  return clampView({
    x0: cx - (cx - v.x0) * zx,
    x1: cx + (v.x1 - cx) * zx,
    y0: cy - (cy - v.y0) * zy,
    y1: cy + (v.y1 - cy) * zy,
  });
}

/** Moves the view by (dx, dy) in data units, stopping at the limits. */
export function pan(v: View, dx: number, dy: number): View {
  const L = VIEW_LIMITS;
  const sx = Math.min(Math.max(dx, L.xMin - v.x0), L.xMax - v.x1);
  const sy = Math.min(Math.max(dy, L.yMin - v.y0), L.yMax - v.y1);
  return { x0: v.x0 + sx, x1: v.x1 + sx, y0: v.y0 + sy, y1: v.y1 + sy };
}

/** Snap / arrow-key steps that follow the zoom: about 1/100 of the visible span. */
export function editSteps(v: View): { xs: number; ys: number } {
  return { xs: niceStep((v.x1 - v.x0) / 100), ys: niceStep((v.y1 - v.y0) / 100) };
}
