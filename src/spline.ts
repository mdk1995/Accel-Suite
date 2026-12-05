// Point-based curves: control points → smooth spline → RawAccel lookup table.
//
// RawAccel's lookup ("lut") mode takes up to 257 (speed, sensitivity) points
// and interpolates LINEARLY between them, holding the end values flat outside
// the range. We let the user edit a few control points, fit a spline through
// them, and sample it adaptively so RawAccel's straight segments follow the
// spline to within a tiny error.

export type Pt = [x: number, y: number];
export type Interp = "monotone" | "natural" | "linear";

/** Limits for user-edited control points. */
export const POINT_LIMITS = {
  minPoints: 2,
  maxPoints: 64,
  minX: 0,
  maxX: 1000, // counts/ms
  minY: 0.01, // sensitivity multiplier
  maxY: 20,
  /** Neighbouring control points must be at least this far apart in x. */
  minDx: 0.01,
};

/** RawAccel's LUT capacity (LUT_POINTS_CAPACITY in rawaccel-base.hpp). */
export const LUT_MAX_POINTS = 257;

export function validatePoints(pts: Pt[]): string | null {
  const L = POINT_LIMITS;
  if (pts.length < L.minPoints) return `A curve needs at least ${L.minPoints} points.`;
  if (pts.length > L.maxPoints) return `A curve can have at most ${L.maxPoints} points.`;
  for (let i = 0; i < pts.length; i++) {
    const [x, y] = pts[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) return `Point ${i + 1} has an invalid number.`;
    if (x < L.minX || x > L.maxX) return `Point ${i + 1}: speed must be between ${L.minX} and ${L.maxX}.`;
    if (y < L.minY || y > L.maxY) return `Point ${i + 1}: sensitivity must be between ${L.minY} and ${L.maxY}.`;
    if (i > 0 && x - pts[i - 1][0] < L.minDx) {
      return `Points ${i} and ${i + 1} are too close together (speeds must increase by at least ${L.minDx}).`;
    }
  }
  return null;
}

/** Sorted copy (by x). The editor keeps points sorted; this is for safety. */
export function sorted(pts: Pt[]): Pt[] {
  return [...pts].map((p) => [p[0], p[1]] as Pt).sort((a, b) => a[0] - b[0]);
}

/**
 * Builds an evaluator f(x) through the points. Outside the point range it
 * holds the end values, exactly like RawAccel.
 */
export function buildSpline(input: Pt[], interp: Interp): (x: number) => number {
  const pts = sorted(input);
  const n = pts.length;
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  if (n === 1) return () => ys[0];

  const segment = (x: number) => {
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (xs[mid] <= x) lo = mid;
      else hi = mid;
    }
    return lo;
  };
  const clampEnds = (f: (x: number) => number) => (x: number) =>
    x <= xs[0] ? ys[0] : x >= xs[n - 1] ? ys[n - 1] : f(x);

  if (interp === "linear" || n === 2) {
    return clampEnds((x) => {
      const i = segment(x);
      const t = (x - xs[i]) / (xs[i + 1] - xs[i]);
      return ys[i] + (ys[i + 1] - ys[i]) * t;
    });
  }

  if (interp === "monotone") {
    // Fritsch–Carlson: cubic Hermite with tangents limited so the curve never
    // overshoots the data (no bumps between points).
    const h = xs.slice(1).map((x, i) => x - xs[i]);
    const d = h.map((hi, i) => (ys[i + 1] - ys[i]) / hi);
    const m = new Array<number>(n);
    m[0] = d[0];
    m[n - 1] = d[n - 2];
    for (let i = 1; i < n - 1; i++) {
      if (d[i - 1] * d[i] <= 0) m[i] = 0;
      else {
        // Weighted harmonic mean (Fritsch–Butland), stays within the limits.
        const w1 = 2 * h[i] + h[i - 1], w2 = h[i] + 2 * h[i - 1];
        m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]);
      }
    }
    // End tangents: keep them from overshooting too.
    for (const [i, k] of [[0, 0], [n - 1, n - 2]] as const) {
      if (d[k] === 0) m[i] = 0;
      else if (Math.sign(m[i]) !== Math.sign(d[k])) m[i] = 0;
      else if (Math.abs(m[i]) > 3 * Math.abs(d[k])) m[i] = 3 * d[k];
    }
    return clampEnds((x) => {
      const i = segment(x);
      const hh = h[i];
      const t = (x - xs[i]) / hh;
      const t2 = t * t, t3 = t2 * t;
      return (2 * t3 - 3 * t2 + 1) * ys[i] + (t3 - 2 * t2 + t) * hh * m[i] +
        (-2 * t3 + 3 * t2) * ys[i + 1] + (t3 - t2) * hh * m[i + 1];
    });
  }

  // Natural cubic spline: second derivative zero at both ends. Smoothest, but
  // can overshoot between points.
  const h = xs.slice(1).map((x, i) => x - xs[i]);
  const a = new Array<number>(n).fill(0), b = new Array<number>(n).fill(1), c = new Array<number>(n).fill(0);
  const r = new Array<number>(n).fill(0);
  for (let i = 1; i < n - 1; i++) {
    a[i] = h[i - 1];
    b[i] = 2 * (h[i - 1] + h[i]);
    c[i] = h[i];
    r[i] = 6 * ((ys[i + 1] - ys[i]) / h[i] - (ys[i] - ys[i - 1]) / h[i - 1]);
  }
  // Thomas algorithm for the tridiagonal system (M[0] = M[n-1] = 0).
  const cp = new Array<number>(n).fill(0), rp = new Array<number>(n).fill(0);
  for (let i = 1; i < n - 1; i++) {
    const den = b[i] - a[i] * cp[i - 1];
    cp[i] = c[i] / den;
    rp[i] = (r[i] - a[i] * rp[i - 1]) / den;
  }
  const M = new Array<number>(n).fill(0);
  for (let i = n - 2; i >= 1; i--) M[i] = rp[i] - cp[i] * M[i + 1];
  return clampEnds((x) => {
    const i = segment(x);
    const hh = h[i];
    const A = xs[i + 1] - x, B = x - xs[i];
    return (M[i] * A ** 3 + M[i + 1] * B ** 3) / (6 * hh) +
      (ys[i] / hh - (M[i] * hh) / 6) * A + (ys[i + 1] / hh - (M[i + 1] * hh) / 6) * B;
  });
}

export interface LutResult {
  /** Flat [x0, y0, x1, y1, ...] for RawAccel's "data" array. */
  data: number[];
  points: number;
  /** Largest gap between RawAccel's straight-line version and the spline (relative to y). */
  maxRelError: number;
}

/**
 * Samples the spline into at most `maxPoints` LUT points. Starts from the
 * control points (always kept exactly) and repeatedly splits the segment where
 * the straight line strays furthest from the spline, until the error is
 * negligible or the budget is used.
 */
export function toLut(input: Pt[], interp: Interp, maxPoints = LUT_MAX_POINTS): LutResult {
  const pts = sorted(input);
  const f = buildSpline(pts, interp);
  const xs = pts.map((p) => p[0]);
  const MIN_WIDTH = 0.02; // keeps x strictly increasing even after float32 rounding
  const TOL = 1e-5;

  // Error of the straight line across [a, b], probed at several interior points.
  const segErr = (a: number, b: number) => {
    const fa = f(a), fb = f(b);
    let worst = 0, at = (a + b) / 2;
    for (const t of [0.25, 0.5, 0.75]) {
      const x = a + (b - a) * t;
      const e = Math.abs(f(x) - (fa + (fb - fa) * t)) / Math.max(Math.abs(f(x)), 1e-9);
      if (e > worst) {
        worst = e;
        at = x;
      }
    }
    return { worst, at };
  };

  while (xs.length < maxPoints && interp !== "linear") {
    let best = -1, bestErr = TOL, bestAt = 0;
    for (let i = 0; i < xs.length - 1; i++) {
      if (xs[i + 1] - xs[i] < 2 * MIN_WIDTH) continue;
      const { worst, at } = segErr(xs[i], xs[i + 1]);
      if (worst > bestErr) {
        bestErr = worst;
        best = i;
        bestAt = at;
      }
    }
    if (best < 0) break;
    const lo = xs[best] + MIN_WIDTH, hi = xs[best + 1] - MIN_WIDTH;
    xs.splice(best + 1, 0, Math.min(hi, Math.max(lo, bestAt)));
  }

  let maxRelError = 0;
  for (let i = 0; i < xs.length - 1; i++) maxRelError = Math.max(maxRelError, segErr(xs[i], xs[i + 1]).worst);

  const data: number[] = [];
  for (const x of xs) data.push(x, f(x));
  return { data, points: xs.length, maxRelError };
}

/**
 * Reduces a dense LUT (e.g. read back from RawAccel) to a few editable control
 * points (Ramer–Douglas–Peucker), keeping the shape within `tol` (relative).
 */
export function simplify(dense: Pt[], tol = 0.002, maxPoints = POINT_LIMITS.maxPoints): Pt[] {
  if (dense.length <= 2) return dense.map((p) => [p[0], p[1]] as Pt);
  const keep = new Array<boolean>(dense.length).fill(false);
  keep[0] = keep[dense.length - 1] = true;
  const stack: [number, number][] = [[0, dense.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop()!;
    let worst = 0, idx = -1;
    for (let i = s + 1; i < e; i++) {
      const t = (dense[i][0] - dense[s][0]) / (dense[e][0] - dense[s][0]);
      const yl = dense[s][1] + (dense[e][1] - dense[s][1]) * t;
      const err = Math.abs(dense[i][1] - yl) / Math.max(Math.abs(dense[i][1]), 1e-9);
      if (err > worst) {
        worst = err;
        idx = i;
      }
    }
    if (idx >= 0 && worst > tol) {
      keep[idx] = true;
      stack.push([s, idx], [idx, e]);
    }
  }
  let out = dense.filter((_, i) => keep[i]).map((p) => [p[0], p[1]] as Pt);
  // Too many: fall back to evenly spaced picks (always keeping the ends).
  if (out.length > maxPoints) {
    const step = (out.length - 1) / (maxPoints - 1);
    out = Array.from({ length: maxPoints }, (_, i) => out[Math.round(i * step)]);
  }
  return out;
}

/** A sensible starting curve: gentle, linear-ish ramp from 1× to 1.5×. */
export const DEFAULT_POINTS: Pt[] = [
  [0, 1],
  [10, 1.05],
  [30, 1.25],
  [60, 1.45],
  [100, 1.5],
];
