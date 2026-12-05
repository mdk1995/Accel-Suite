// Precision directional tuning (fit v2). See docs/precision-tuning.md.
//
// Pools flicks from many runs — even ones recorded with different RawAccel
// settings — by converting each flick back to what the hand did, fits
// absolute per-half-axis gains and rotation robustly, and applies changes in
// proportion to how precisely they're measured (empirical-Bayes shrinkage)
// rather than all-or-nothing.

import type { Curve } from "../curve";
import { RAWACCEL_ROTATION_SIGN } from "./fit";
import type { TrialMetrics } from "./metrics";
import { targetView } from "./schedule";

export type HalfAxis = "right" | "left" | "up" | "down";
export const HALF_AXES: HalfAxis[] = ["right", "left", "up", "down"];

/** The directional part of a RawAccel configuration. */
export interface Directional {
  sensitivity: number;
  lrRatio: number;
  yxRatio: number;
  udRatio: number;
  /** RawAccel's own rotation value (its sign convention). */
  rotation: number;
}

export const NEUTRAL: Directional = { sensitivity: 1, lrRatio: 1, yxRatio: 1, udRatio: 1, rotation: 0 };

export interface TuningRun {
  id: string;
  /** ms since epoch. */
  createdAt: number;
  degPerCount: number;
  /** Settings active during the run; null = not recorded. */
  settings: Directional | null;
  /** Analysed flicks (warm-ups already removed). */
  trials: TrialMetrics[];
  included: boolean;
}

export const TUNING_DEFAULTS = {
  /** Recency half-life in days; null = all included runs count equally. */
  halfLifeDays: null as number | null,
  /** Treat runs without recorded settings as played on neutral settings. */
  assumeNeutralUnknown: false,
  /** Prior SD of real imbalances (log scale ≈ fraction): controls shrinkage. */
  priorSd: 0.03,
  priorSdRotationDeg: 2,
  /** Largest change per apply. */
  maxStep: 0.05,
  maxRotationStepDeg: 3,
  bootstrapIters: 600,
  minTrialsPerDirection: 15,
  seed: 1,
};
export type TuningOptions = typeof TUNING_DEFAULTS & { now: number };

export interface AxisEstimate {
  /** Measured best change vs. current (fraction, +0.02 = +2 %). */
  measured: number;
  /** Standard error of `measured`. */
  se: number;
  /** 95 % interval of `measured`. */
  ci: [number, number];
  /** Fraction of the measured change that is applied (precision-weighted). */
  weight: number;
  /** Change actually proposed (after shrinkage and the per-apply cap). */
  proposed: number;
}

export interface TuningResult {
  ok: boolean;
  message: string;
  runsUsed: number;
  trials: number;
  /** Effective number of flicks after recency weighting. */
  effectiveTrials: number;
  axes: Record<HalfAxis, AxisEstimate>;
  /** Rotation in degrees, counter-clockwise on screen positive. */
  rotation: AxisEstimate;
  current: Directional;
  proposed: Directional;
  /** Worst half-axis resolution: ± this fraction at 95 %. */
  resolution: number;
  /** Additional flicks (at the current mix) to reach ±1 % resolution; 0 if already there. */
  flicksForOnePercent: number;
}

// ---------- conversions ----------

const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;

/** Per-half-axis output gains of a configuration. */
export function gains(d: Directional): Record<HalfAxis, number> {
  return {
    right: d.sensitivity,
    left: d.sensitivity * d.lrRatio,
    down: d.sensitivity * d.yxRatio,
    up: d.sensitivity * d.yxRatio * d.udRatio,
  };
}

export function fromGains(g: Record<HalfAxis, number>, rotation: number): Directional {
  return {
    sensitivity: g.right,
    lrRatio: g.left / g.right,
    yxRatio: g.down / g.right,
    udRatio: g.up / g.down,
    rotation,
  };
}

/** On-screen rotation (CCW positive) that a RawAccel rotation value produces. */
const screenRotation = (raRotation: number) => RAWACCEL_ROTATION_SIGN * raRotation;

export function directionalOf(c: Curve): Directional {
  return { sensitivity: c.sensitivity, lrRatio: c.lrRatio, yxRatio: c.yxRatio, udRatio: c.udRatio, rotation: c.rotation };
}

interface Flick {
  dir: number;
  hx: number; // hand movement in counts (x right, y up)
  hy: number;
  tx: number; // target in counts
  ty: number;
  w: number; // recency weight
}

/** Converts a run's flicks to hand space: H = R(−r) · M⁻¹ · O. */
function toHand(run: TuningRun, settings: Directional, w: number): Flick[] {
  const g = gains(settings);
  const r = rad(-screenRotation(settings.rotation));
  const cs = Math.cos(r), sn = Math.sin(r);
  return run.trials.map((t) => {
    const ox = t.primaryX / run.degPerCount, oy = t.primaryY / run.degPerCount;
    const mx = ox / (ox >= 0 ? g.right : g.left);
    const my = oy / (oy >= 0 ? g.up : g.down);
    const tv = targetView({ index: 0, warmup: false, directionDeg: t.directionDeg, distanceDeg: t.distanceDeg });
    return {
      dir: t.directionDeg,
      hx: mx * cs - my * sn,
      hy: mx * sn + my * cs,
      tx: tv.yaw / run.degPerCount,
      ty: tv.pitch / run.degPerCount,
      w,
    };
  });
}

// ---------- estimation ----------

/** Rotation (deg, CCW) that best turns hand vectors onto targets: weighted circular mean. */
function fitRotation(fl: Flick[], bw: number[]): number {
  let s = 0, c = 0;
  fl.forEach((f, i) => {
    const err = Math.atan2(f.hx * f.ty - f.hy * f.tx, f.hx * f.tx + f.hy * f.ty); // target relative to hand
    const wt = bw[i] * Math.hypot(f.tx, f.ty);
    s += wt * Math.sin(err);
    c += wt * Math.cos(err);
  });
  return deg(Math.atan2(s, c));
}

/**
 * Robust per-half-axis gains m_h with m_h · H_c ≈ T_c (rotation applied first).
 * Huber IRLS on the relative residual (m·H − T) / |T|.
 */
function fitGains(fl: Flick[], bw: number[], rotationDeg: number): Record<HalfAxis, number> {
  const r = rad(rotationDeg), cs = Math.cos(r), sn = Math.sin(r);
  type Obs = { h: number; t: number; len: number; w: number };
  const obs: Record<HalfAxis, Obs[]> = { right: [], left: [], up: [], down: [] };
  fl.forEach((f, i) => {
    const x = f.hx * cs - f.hy * sn, y = f.hx * sn + f.hy * cs;
    const len = Math.hypot(f.tx, f.ty);
    // Components smaller than 15 % of the target carry little information and
    // mostly add noise from the other axis.
    if (Math.abs(f.tx) > 0.15 * len) obs[x >= 0 ? "right" : "left"].push({ h: x, t: f.tx, len, w: bw[i] });
    if (Math.abs(f.ty) > 0.15 * len) obs[y >= 0 ? "up" : "down"].push({ h: y, t: f.ty, len, w: bw[i] });
  });
  const out = {} as Record<HalfAxis, number>;
  for (const h of HALF_AXES) {
    const o = obs[h].filter((q) => Math.sign(q.h) === Math.sign(q.t));
    if (o.length < 3) {
      out[h] = NaN;
      continue;
    }
    let m = o.reduce((s, q) => s + q.w * q.h * q.t, 0) / o.reduce((s, q) => s + q.w * q.h * q.h, 0);
    for (let iter = 0; iter < 12; iter++) {
      const res = o.map((q) => (m * q.h - q.t) / q.len);
      const absSorted = res.map(Math.abs).sort((a, b) => a - b);
      const scale = Math.max(absSorted[absSorted.length >> 1] / 0.6745, 1e-6);
      const k = 1.345 * scale;
      let num = 0, den = 0;
      o.forEach((q, j) => {
        const hw = q.w * (Math.abs(res[j]) <= k ? 1 : k / Math.abs(res[j]));
        num += hw * q.h * q.t;
        den += hw * q.h * q.h;
      });
      const next = num / den;
      if (Math.abs(next - m) < 1e-9 * Math.abs(m)) break;
      m = next;
    }
    out[h] = m;
  }
  return out;
}

/** Fit in hand space, rescaled to keep the current overall sensitivity. Returns log-changes vs. current. */
function fitAll(fl: Flick[], bw: number[], cur: Record<HalfAxis, number>) {
  const rotation = fitRotation(fl, bw);
  const m = fitGains(fl, bw, rotation);
  const gmNew = Math.pow(HALF_AXES.reduce((p, h) => p * m[h], 1), 0.25);
  const gmCur = Math.pow(HALF_AXES.reduce((p, h) => p * cur[h], 1), 0.25);
  const logChange = {} as Record<HalfAxis, number>;
  for (const h of HALF_AXES) logChange[h] = Math.log((m[h] * gmCur) / gmNew / cur[h]);
  return { rotation, logChange };
}

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sd = (xs: number[]) => {
  const m = xs.reduce((s, x) => s + x, 0) / xs.length;
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, xs.length - 1));
};
const clamp = (v: number, lim: number) => Math.max(-lim, Math.min(lim, v));

export function tune(runs: TuningRun[], current: Directional, options: Partial<TuningOptions> & { now: number }): TuningResult {
  const o: TuningOptions = { ...TUNING_DEFAULTS, ...options };
  const DAY = 86_400_000;

  const flicks: Flick[] = [];
  let runsUsed = 0;
  for (const run of runs) {
    if (!run.included || !run.trials.length) continue;
    const settings = run.settings ?? (o.assumeNeutralUnknown ? NEUTRAL : null);
    if (!settings) continue;
    const age = Math.max(0, (o.now - run.createdAt) / DAY);
    const w = o.halfLifeDays ? Math.pow(0.5, age / o.halfLifeDays) : 1;
    flicks.push(...toHand(run, settings, w));
    runsUsed++;
  }

  const zero = (): AxisEstimate => ({ measured: 0, se: NaN, ci: [NaN, NaN], weight: 0, proposed: 0 });
  const base: TuningResult = {
    ok: false, message: "", runsUsed, trials: flicks.length, effectiveTrials: 0,
    axes: { right: zero(), left: zero(), up: zero(), down: zero() }, rotation: zero(),
    current, proposed: { ...current }, resolution: NaN, flicksForOnePercent: NaN,
  };

  if (runsUsed === 0) {
    const selected = runs.filter((r) => r.included).length;
    return {
      ...base,
      message: selected
        ? "None of the selected runs can be used: their RawAccel settings weren't recorded."
        : "No runs selected.",
    };
  }

  const perDir = [0, 45, 90, 135, 180, 225, 270, 315].map((d) => flicks.filter((f) => f.dir === d).length);
  if (Math.min(...perDir) < o.minTrialsPerDirection) {
    const need = o.minTrialsPerDirection - Math.min(...perDir);
    return { ...base, message: `Not enough data: need ${o.minTrialsPerDirection} flicks in every direction (${need} more in the thinnest). Include more runs or record another.` };
  }

  const sumW = flicks.reduce((s, f) => s + f.w, 0);
  const sumW2 = flicks.reduce((s, f) => s + f.w * f.w, 0);
  const effectiveTrials = (sumW * sumW) / sumW2;

  const cur = gains(current);
  const point = fitAll(flicks, flicks.map((f) => f.w), cur);
  if (HALF_AXES.some((h) => !Number.isFinite(point.logChange[h]))) {
    return { ...base, effectiveTrials, message: "Couldn't fit every direction from this data." };
  }

  // Bayesian bootstrap: Dirichlet(1) weights × recency weights.
  const rand = rng(o.seed);
  const boot = { rotation: [] as number[], right: [] as number[], left: [] as number[], up: [] as number[], down: [] as number[] };
  for (let b = 0; b < o.bootstrapIters; b++) {
    const bw = flicks.map((f) => f.w * -Math.log(Math.max(rand(), 1e-12)));
    const f = fitAll(flicks, bw, cur);
    boot.rotation.push(f.rotation);
    for (const h of HALF_AXES) boot[h].push(f.logChange[h]);
  }

  const curScreenRot = screenRotation(current.rotation);
  const estimate = (measured: number, s: number, tau: number, cap: number): AxisEstimate => {
    const weight = (tau * tau) / (tau * tau + s * s);
    return { measured, se: s, ci: [measured - 1.96 * s, measured + 1.96 * s], weight, proposed: clamp(measured * weight, cap) };
  };

  const axes = {} as Record<HalfAxis, AxisEstimate>;
  for (const h of HALF_AXES) axes[h] = estimate(point.logChange[h], sd(boot[h]), o.priorSd, o.maxStep);
  // Rotation: change relative to the current on-screen rotation.
  const rotMeasured = point.rotation; // hand space → the full rotation needed
  const rotation = estimate(rotMeasured - curScreenRot, sd(boot.rotation), o.priorSdRotationDeg, o.maxRotationStepDeg);

  // Proposed gains: current × exp(proposed log change), then keep overall sensitivity.
  const newG = {} as Record<HalfAxis, number>;
  for (const h of HALF_AXES) newG[h] = cur[h] * Math.exp(axes[h].proposed);
  const gmCur = Math.pow(HALF_AXES.reduce((p, h) => p * cur[h], 1), 0.25);
  const gmNew = Math.pow(HALF_AXES.reduce((p, h) => p * newG[h], 1), 0.25);
  for (const h of HALF_AXES) newG[h] *= gmCur / gmNew;
  const newScreenRot = curScreenRot + rotation.proposed;
  const proposed = fromGains(newG, newScreenRot / RAWACCEL_ROTATION_SIGN);

  // Report changes as fractions (exp of log) for readability.
  for (const h of HALF_AXES) {
    const a = axes[h];
    axes[h] = {
      ...a,
      measured: Math.expm1(a.measured),
      ci: [Math.expm1(a.ci[0]), Math.expm1(a.ci[1])],
      proposed: newG[h] / cur[h] - 1,
    };
  }

  const resolution = Math.max(...HALF_AXES.map((h) => 1.96 * axes[h].se));
  const flicksForOnePercent = resolution <= 0.01 ? 0 : Math.ceil(effectiveTrials * ((resolution / 0.01) ** 2 - 1));
  const biggest = Math.max(...HALF_AXES.map((h) => Math.abs(axes[h].proposed)));

  return {
    ok: true,
    message:
      biggest < 0.002 && Math.abs(rotation.proposed) < 0.1
        ? "Balanced within what this data can resolve: no meaningful change."
        : `Suggested rebalance: largest change ${(biggest * 100).toFixed(1)} %.`,
    runsUsed,
    trials: flicks.length,
    effectiveTrials,
    axes,
    rotation,
    current,
    proposed,
    resolution,
    flicksForOnePercent,
  };
}

// ---------- correction scale ----------

/** Allowed correction scale (0 = no change, 1 = as suggested, 5 = five times the change). */
export const SCALE_RANGE: [number, number] = [0, 5];
/** Upper limit when the user unlocks the scale to experiment. RawAccel's own limits still apply. */
export const UNLOCKED_SCALE_MAX = 50;
/** RawAccel's accepted ranges (match the Rust-side validation). */
const RATIO_LIMITS: [number, number] = [0.5, 2];
const ROTATION_LIMIT = 45;

export interface ScaledProposal {
  settings: Directional;
  /** Change per half-axis versus current, as a fraction. */
  change: Record<HalfAxis, number>;
  /** On-screen rotation change, degrees (counter-clockwise positive). */
  rotationChange: number;
  /** True if a value hit RawAccel's limits and was held there. */
  limited: boolean;
}

/**
 * Multiplies the suggested correction by `scale`. Gains scale in log space, so
 * ×2 means twice the change in each direction (1.02 becomes 1.0404), and the
 * overall sensitivity stays the same. Rotation scales linearly. Results are
 * kept inside RawAccel's accepted ranges.
 */
export function scaledProposal(r: TuningResult, scale: number, maxScale = SCALE_RANGE[1]): ScaledProposal {
  const s = Math.min(maxScale, Math.max(SCALE_RANGE[0], Number.isFinite(scale) ? scale : 1));
  const cur = gains(r.current);
  const g = {} as Record<HalfAxis, number>;
  for (const h of HALF_AXES) g[h] = cur[h] * Math.pow(1 + r.axes[h].proposed, s);
  // Keep overall sensitivity (geometric mean of the four gains).
  const gm = (x: Record<HalfAxis, number>) => Math.pow(HALF_AXES.reduce((p, h) => p * x[h], 1), 0.25);
  const k = gm(cur) / gm(g);
  for (const h of HALF_AXES) g[h] *= k;

  const rotationChange = r.rotation.proposed * s;
  const wantRot = (screenRotation(r.current.rotation) + rotationChange) / RAWACCEL_ROTATION_SIGN;
  const raw = fromGains(g, wantRot);
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  const settings: Directional = {
    sensitivity: raw.sensitivity,
    lrRatio: clamp(raw.lrRatio, ...RATIO_LIMITS),
    yxRatio: clamp(raw.yxRatio, ...RATIO_LIMITS),
    udRatio: clamp(raw.udRatio, ...RATIO_LIMITS),
    rotation: clamp(raw.rotation, -ROTATION_LIMIT, ROTATION_LIMIT),
  };
  const limited =
    settings.lrRatio !== raw.lrRatio || settings.yxRatio !== raw.yxRatio ||
    settings.udRatio !== raw.udRatio || settings.rotation !== raw.rotation;
  const fin = gains(settings);
  const change = {} as Record<HalfAxis, number>;
  for (const h of HALF_AXES) change[h] = fin[h] / cur[h] - 1;
  return { settings, change, rotationChange, limited };
}
