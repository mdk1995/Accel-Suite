// Phase 5: turn measured flicks into suggested directional corrections.
//
// Model (open loop): if output is scaled per half-axis by k, the player's
// next primary flick P becomes roughly k ⊙ P (their hand movement stays the
// same, at least before they adapt). We want every direction to behave like
// the player's average, so we fit k such that k ⊙ P ≈ G · T, where T is the
// target vector and G the player's overall first-flick reach. Natural
// undershoot is kept; only the imbalance between directions is removed.
//
// Output is RELATIVE: multipliers on top of whatever settings were active
// during the test. Phase 6 combines them with the live RawAccel values.

import type { Curve } from "../curve";
import { mulberry32, targetView } from "./schedule";
import { TrialMetrics, median } from "./metrics";

export const FIT_PARAMS = {
  /** Fraction of the measured correction that is applied. */
  damping: 0.6,
  /** Applied per-half-axis multipliers are clamped to this range. */
  kRange: [0.8, 1.25] as [number, number],
  /** Applied rotation is clamped to ±this many degrees. */
  maxRotationDeg: 10,
  bootstrapIters: 2000,
  /**
   * Confidence level for each check. Five checks run at once (4 half-axes +
   * rotation), so 99% each keeps the chance of any false suggestion near 5%.
   */
  confidence: 0.99,
  /** Minimum kept flicks per direction before any suggestion is made. */
  minPerDirection: 15,
};

export type HalfAxis = "right" | "left" | "up" | "down";
export const HALF_AXES: HalfAxis[] = ["right", "left", "up", "down"];

export interface Estimate {
  /** Point estimate (multiplier for half-axes, degrees for rotation). */
  value: number;
  ci: [number, number];
  /** CI excludes "no change" (1 for multipliers, 0 for rotation). */
  significant: boolean;
  /** What would actually be applied: damped, clamped, or neutral if not significant. */
  applied: number;
}

export interface FitResult {
  ok: boolean;
  message: string;
  n: number;
  overallReach: number;
  rotation: Estimate;
  k: Record<HalfAxis, Estimate>;
  /** Median first-flick reach per direction, measured and predicted after applying the suggestion. */
  reachBefore: Record<number, number>;
  reachAfter: Record<number, number>;
  /** Max − min of the per-direction reach (smaller = more even). */
  spreadBefore: number;
  spreadAfter: number;
}

interface Pt {
  dir: number;
  px: number; // primary endpoint, deg, x right
  py: number; // y up
  tx: number; // target vector
  ty: number;
}

const DIRS = [0, 45, 90, 135, 180, 225, 270, 315];
const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;

function toPts(trials: TrialMetrics[]): Pt[] {
  return trials.map((t) => {
    const v = targetView({ index: 0, warmup: false, directionDeg: t.directionDeg, distanceDeg: t.distanceDeg });
    return { dir: t.directionDeg, px: t.primaryX, py: t.primaryY, tx: v.yaw, ty: v.pitch };
  });
}

/** Rotation (deg, + = counter-clockwise) that best aligns primaries with targets: distance-weighted circular mean, negated. */
function fitRotation(pts: Pt[]): number {
  let s = 0, c = 0;
  for (const p of pts) {
    const err = Math.atan2(p.tx * p.py - p.ty * p.px, p.tx * p.px + p.ty * p.py);
    const w = Math.hypot(p.tx, p.ty);
    s += w * Math.sin(err);
    c += w * Math.cos(err);
  }
  return -deg(Math.atan2(s, c));
}

function rotate(p: Pt, degCCW: number): Pt {
  const a = rad(degCCW), cs = Math.cos(a), sn = Math.sin(a);
  return { ...p, px: p.px * cs - p.py * sn, py: p.px * sn + p.py * cs };
}

function reach(p: Pt): number {
  const len2 = p.tx * p.tx + p.ty * p.ty;
  return (p.px * p.tx + p.py * p.ty) / len2;
}

/**
 * Per-half-axis least squares: k = Σ P·(G·T) / Σ P² over flicks whose primary
 * moved in that half-axis. Normalised so the geometric mean of the four is 1
 * (rebalance only: overall sensitivity stays the same).
 */
function fitK(pts: Pt[], G: number): Record<HalfAxis, number> {
  const acc = { right: [0, 0], left: [0, 0], up: [0, 0], down: [0, 0] } as Record<HalfAxis, [number, number]>;
  for (const p of pts) {
    const hx: HalfAxis = p.px >= 0 ? "right" : "left";
    const hy: HalfAxis = p.py >= 0 ? "up" : "down";
    acc[hx][0] += p.px * G * p.tx;
    acc[hx][1] += p.px * p.px;
    acc[hy][0] += p.py * G * p.ty;
    acc[hy][1] += p.py * p.py;
  }
  const k = {} as Record<HalfAxis, number>;
  for (const h of HALF_AXES) k[h] = acc[h][1] > 0 ? acc[h][0] / acc[h][1] : 1;
  const gm = Math.pow(k.right * k.left * k.up * k.down, 0.25);
  for (const h of HALF_AXES) k[h] /= gm;
  return k;
}

function fitAll(pts: Pt[]) {
  const G = median(pts.map(reach));
  const rotation = fitRotation(pts);
  const k = fitK(pts.map((p) => rotate(p, rotation)), G);
  return { G, rotation, k };
}

function applyTo(p: Pt, rotation: number, k: Record<HalfAxis, number>): Pt {
  const r = rotate(p, rotation);
  return { ...r, px: r.px * (r.px >= 0 ? k.right : k.left), py: r.py * (r.py >= 0 ? k.up : k.down) };
}

function reachByDir(pts: Pt[]): Record<number, number> {
  const out: Record<number, number> = {};
  for (const d of DIRS) {
    const r = pts.filter((p) => p.dir === d).map(reach);
    if (r.length) out[d] = median(r);
  }
  return out;
}

const spread = (r: Record<number, number>) => {
  const v = Object.values(r);
  return v.length ? Math.max(...v) - Math.min(...v) : 0;
};

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function fitCorrections(trials: TrialMetrics[], seed = 1): FitResult {
  const P = FIT_PARAMS;
  const pts = toPts(trials);
  const counts = DIRS.map((d) => pts.filter((p) => p.dir === d).length);
  const neutral = (v: number): Estimate => ({ value: v, ci: [v, v], significant: false, applied: v });
  const empty: FitResult = {
    ok: false, message: "", n: pts.length, overallReach: NaN,
    rotation: neutral(0),
    k: { right: neutral(1), left: neutral(1), up: neutral(1), down: neutral(1) },
    reachBefore: reachByDir(pts), reachAfter: reachByDir(pts),
    spreadBefore: 0, spreadAfter: 0,
  };
  if (Math.min(...counts) < P.minPerDirection) {
    const need = P.minPerDirection - Math.min(...counts);
    return { ...empty, message: `Not enough data yet: need at least ${P.minPerDirection} flicks in every direction (${need} more in the thinnest one).` };
  }

  const point = fitAll(pts);

  // Stratified bootstrap: resample within each direction to keep the balance.
  const byDir = DIRS.map((d) => pts.filter((p) => p.dir === d));
  const rand = mulberry32(seed);
  const rots: number[] = [];
  const ks: Record<HalfAxis, number[]> = { right: [], left: [], up: [], down: [] };
  for (let i = 0; i < P.bootstrapIters; i++) {
    const sample: Pt[] = [];
    for (const group of byDir) for (let j = 0; j < group.length; j++) sample.push(group[Math.floor(rand() * group.length)]);
    const f = fitAll(sample);
    rots.push(f.rotation);
    for (const h of HALF_AXES) ks[h].push(f.k[h]);
  }
  const tail = (1 - P.confidence) / 2;
  const ci = (xs: number[]): [number, number] => {
    const s = [...xs].sort((a, b) => a - b);
    return [s[Math.floor(s.length * tail)], s[Math.min(s.length - 1, Math.floor(s.length * (1 - tail)))]];
  };

  const rotCI = ci(rots);
  const rotSig = rotCI[0] > 0 || rotCI[1] < 0;
  const rotation: Estimate = {
    value: point.rotation,
    ci: rotCI,
    significant: rotSig,
    applied: rotSig ? clamp(point.rotation * P.damping, -P.maxRotationDeg, P.maxRotationDeg) : 0,
  };

  const k = {} as Record<HalfAxis, Estimate>;
  for (const h of HALF_AXES) {
    const c = ci(ks[h]);
    const sig = c[0] > 1 || c[1] < 1;
    k[h] = {
      value: point.k[h],
      ci: c,
      significant: sig,
      applied: sig ? clamp(1 + (point.k[h] - 1) * P.damping, P.kRange[0], P.kRange[1]) : 1,
    };
  }

  const appliedK = Object.fromEntries(HALF_AXES.map((h) => [h, k[h].applied])) as Record<HalfAxis, number>;
  const after = pts.map((p) => applyTo(p, rotation.applied, appliedK));
  const reachBefore = reachByDir(pts);
  const reachAfter = reachByDir(after);
  const anything = rotation.significant || HALF_AXES.some((h) => k[h].significant);

  return {
    ok: true,
    message: anything
      ? "Found directional differences larger than the measurement noise."
      : "No meaningful directional difference: your aim is already balanced. No change suggested.",
    n: pts.length,
    overallReach: point.G,
    rotation,
    k,
    reachBefore,
    reachAfter,
    spreadBefore: spread(reachBefore),
    spreadAfter: spread(reachAfter),
  };
}

// ---------- Combining with the active RawAccel settings ----------

/** Allowed range for RawAccel ratios (matches the Rust-side validation). */
export const RATIO_RANGE: [number, number] = [0.5, 2];
export const ROTATION_RANGE: [number, number] = [-45, 45];

/**
 * Direction of RawAccel's "Degrees of rotation" relative to this module's
 * convention (counter-clockwise positive on screen, y up). Verified on real
 * hardware (RawAccel 1.7, 2026-12-05): rotation +20° turned movement
 * CLOCKWISE on screen, −20° counter-clockwise. That fits RawAccel rotating in
 * mouse coordinates, where y grows downward: a mathematically positive angle
 * there appears clockwise on screen. So the signs are opposite.
 */
export const RAWACCEL_ROTATION_SIGN = -1;

export interface Combined {
  curve: Curve;
  /** Plain-language notes about what was and wasn't changed. */
  notes: string[];
}

/**
 * Applies the suggested half-axis multipliers on top of the settings that were
 * active during the test. RawAccel's effective gains per half-axis are:
 *
 *   right = S        left = S·LR
 *   down  = S·YX     up   = S·YX·UD
 *
 * so multiplying each by k gives:
 *
 *   S' = S·k_right   LR' = LR·k_left / k_right
 *   YX' = YX·k_down / k_right   UD' = UD·k_up / k_down
 *
 * Rotation: RawAccel rotates input before the multipliers, and the fit is done
 * in the same order, so the correction adds to the current rotation. (Exact
 * when the current ratios are near 1; for strongly uneven ratios the order of
 * rotation and scaling differs slightly — the verify run covers that.)
 */
export function combineWithCurrent(current: Curve, fit: FitResult): Combined {
  const k = Object.fromEntries(HALF_AXES.map((h) => [h, fit.k[h].applied])) as Record<HalfAxis, number>;
  const clampRatio = (v: number) => clamp(v, RATIO_RANGE[0], RATIO_RANGE[1]);
  const wantRotation = current.rotation + RAWACCEL_ROTATION_SIGN * fit.rotation.applied;
  const curve: Curve = {
    ...current,
    sensitivity: current.sensitivity * k.right,
    lrRatio: clampRatio(current.lrRatio * (k.left / k.right)),
    yxRatio: clampRatio(current.yxRatio * (k.down / k.right)),
    udRatio: clampRatio(current.udRatio * (k.up / k.down)),
    rotation: clamp(wantRotation, ROTATION_RANGE[0], ROTATION_RANGE[1]),
  };
  const notes: string[] = [];
  if (fit.rotation.significant) {
    // Report in RawAccel's own sign so it matches what RawAccel's GUI will show.
    const delta = RAWACCEL_ROTATION_SIGN * fit.rotation.applied;
    const dir = fit.rotation.applied >= 0 ? "counter-clockwise" : "clockwise";
    notes.push(
      `RawAccel rotation changes by ${delta >= 0 ? "+" : ""}${delta.toFixed(1)}° ` +
        `(turns your movement ${Math.abs(fit.rotation.applied).toFixed(1)}° ${dir} on screen).`,
    );
  }
  if (curve.rotation !== wantRotation) {
    notes.push(`Rotation hit the allowed range (±${ROTATION_RANGE[1]}°) and was limited.`);
  }
  if (
    curve.lrRatio !== current.lrRatio * (k.left / k.right) ||
    curve.yxRatio !== current.yxRatio * (k.down / k.right) ||
    curve.udRatio !== current.udRatio * (k.up / k.down)
  ) {
    notes.push(`Some ratios hit the allowed range (${RATIO_RANGE[0]} to ${RATIO_RANGE[1]}) and were limited.`);
  }
  if (current.mode !== "noaccel") {
    notes.push(
      "Your curve uses acceleration. Directional multipliers interact with it, so the real effect may differ " +
        "slightly from the prediction; a verify run will show it.",
    );
  }
  return { curve, notes };
}

/** Stable key for "same RawAccel settings" (null = unknown). */
export function settingsKey(c: Curve | null | undefined): string {
  if (!c) return "unknown";
  const r = (v: number) => (Math.round(v * 1e4) / 1e4).toString();
  return [c.mode, c.gain, r(c.sensitivity), r(c.acceleration), r(c.exponentClassic), r(c.decayRate),
    r(c.limit), r(c.scale), r(c.exponentPower), r(c.inputOffset), r(c.cap),
    r(c.yxRatio), r(c.lrRatio), r(c.udRatio), r(c.rotation),
    // A point curve is defined by its table, not the parameters above.
    c.mode === "lut" ? (c.lutData ?? []).map(r).join(",") : ""].join("|");
}
