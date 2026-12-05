// Phase 4: per-trial movement analysis. Pure functions, no DOM.
//
// For each flick we find the *primary submovement*: the first fast, ballistic
// movement toward the target, before any corrective adjustments. Its endpoint
// shows the player's open-loop aim in that direction — the thing directional
// sensitivity can fix. Final click position mixes in corrections and is a
// weaker signal.
//
// Pipeline per trial:
//   raw counts → degrees → 1 ms bins → velocity → smoothed speed
//   → onset / peak / primary end → primary vector vs target vector.

import type { RunData, TrialRecord } from "./runner";

/** Tunables, exported for tests and future adjustment. */
export const METRIC_PARAMS = {
  binMs: 1,
  /** Moving-average half-width for speed smoothing (ms). */
  smoothHalfMs: 7,
  /** Onset/offset threshold as a fraction of peak speed. */
  onsetFrac: 0.1,
  /** A speed minimum ends the primary submovement if below this fraction of peak. */
  endMinFrac: 0.5,
  /** A later speed peak counts as a corrective submovement above this fraction of the primary peak. */
  correctionFrac: 0.15,
  /** Ignore trials whose peak speed is below this (deg/s): no real flick. */
  minPeakDegPerS: 30,
};

export interface TrialMetrics {
  index: number;
  directionDeg: number;
  distanceDeg: number;
  outcome: TrialRecord["outcome"];
  /** Time from target appearing to movement start (ms). */
  reactionMs: number;
  /** Duration of the primary submovement (ms). */
  primaryMs: number;
  peakSpeedDegPerS: number;
  /** Primary endpoint projected on the target direction ÷ target distance. 1 = perfect, <1 undershoot. */
  primaryGain: number;
  /** Signed angle from target direction to primary movement (deg, + = counter-clockwise). */
  primaryAngleDeg: number;
  /** Primary endpoint in view coordinates relative to start (deg; x = right, y = up). */
  primaryX: number;
  primaryY: number;
  /** Number of corrective submovements after the primary. */
  corrections: number;
}

export type Excluded = { index: number; reason: string };

/** Converts a trial's raw samples into per-bin displacement in degrees (x right, y up). */
export function binTrial(samples: number[], degPerCount: number, binMs = METRIC_PARAMS.binMs) {
  if (samples.length < 3) return { x: [] as number[], y: [] as number[] };
  const lastT = samples[samples.length - 3];
  const n = Math.max(1, Math.ceil((lastT + 1e-9) / binMs) + 1);
  const x = new Array<number>(n).fill(0);
  const y = new Array<number>(n).fill(0);
  for (let i = 0; i < samples.length; i += 3) {
    const b = Math.min(n - 1, Math.max(0, Math.floor(samples[i] / binMs)));
    x[b] += samples[i + 1] * degPerCount;
    y[b] -= samples[i + 2] * degPerCount; // mouse down (+dy) = look down
  }
  return { x, y };
}

/** Centred moving average. */
export function smooth(v: number[], half: number): number[] {
  const out = new Array<number>(v.length).fill(0);
  let sum = 0;
  let lo = 0, hi = -1;
  for (let i = 0; i < v.length; i++) {
    const a = Math.max(0, i - half), b = Math.min(v.length - 1, i + half);
    while (hi < b) sum += v[++hi];
    while (lo < a) sum -= v[lo++];
    out[i] = sum / (b - a + 1);
  }
  return out;
}

export function analyzeTrial(t: TrialRecord, degPerCount: number): TrialMetrics | Excluded {
  const P = METRIC_PARAMS;
  const { x, y } = binTrial(t.samples, degPerCount);
  if (x.length < 10) return { index: t.index, reason: "no movement" };

  // Speed in deg/s from smoothed per-bin displacement.
  const sx = smooth(x, P.smoothHalfMs / P.binMs);
  const sy = smooth(y, P.smoothHalfMs / P.binMs);
  const speed = sx.map((vx, i) => (Math.hypot(vx, sy[i]) * 1000) / P.binMs);

  let peak = 0;
  for (let i = 1; i < speed.length; i++) if (speed[i] > speed[peak]) peak = i;
  const peakSpeed = speed[peak];
  if (peakSpeed < P.minPeakDegPerS) return { index: t.index, reason: "no flick (too slow)" };

  // The primary peak is the first *major* peak, not necessarily the global max:
  // if a correction happens to be faster we still want the first movement.
  let first = peak;
  for (let i = 1; i < peak; i++) {
    if (speed[i] >= 0.6 * peakSpeed && speed[i] >= speed[i - 1] && speed[i] >= speed[i + 1]) {
      first = i;
      break;
    }
  }
  const pk = speed[first];

  let onset = first;
  while (onset > 0 && speed[onset - 1] > P.onsetFrac * pk) onset--;

  // End: speed drops below the onset threshold, or reaches a local minimum
  // below endMinFrac of peak and then rises again (a correction begins).
  let end = first;
  while (end < speed.length - 1) {
    const s = speed[end];
    if (s < P.onsetFrac * pk) break;
    if (s < P.endMinFrac * pk && speed[end + 1] > s && speed[end - 1] >= s) break;
    end++;
  }

  // Displacement from start to the end of the primary submovement (raw, unsmoothed).
  let px = 0, py = 0;
  for (let i = 0; i <= end; i++) {
    px += x[i];
    py += y[i];
  }

  // Corrective submovements: later speed peaks above correctionFrac of primary peak,
  // separated by a dip below half of themselves.
  let corrections = 0;
  let armed = false;
  let localMax = 0;
  for (let i = end + 1; i < speed.length; i++) {
    const s = speed[i];
    if (!armed && s > P.correctionFrac * pk) {
      armed = true;
      localMax = s;
    } else if (armed) {
      localMax = Math.max(localMax, s);
      if (s < 0.5 * localMax && s < P.correctionFrac * pk) {
        corrections++;
        armed = false;
      }
    }
  }
  if (armed) corrections++;

  const tx = t.target.yaw - t.start.yaw;
  const ty = t.target.pitch - t.start.pitch;
  const tlen = Math.hypot(tx, ty);
  const along = (px * tx + py * ty) / tlen;
  const cross = (tx * py - ty * px) / tlen;

  return {
    index: t.index,
    directionDeg: t.directionDeg,
    distanceDeg: t.distanceDeg,
    outcome: t.outcome,
    reactionMs: onset * P.binMs,
    primaryMs: (end - onset) * P.binMs,
    peakSpeedDegPerS: pk,
    primaryGain: along / tlen,
    primaryAngleDeg: (Math.atan2(cross, along) * 180) / Math.PI,
    primaryX: px,
    primaryY: py,
    corrections,
  };
}

// ---------- Aggregation ----------

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function mad(xs: number[], med: number): number {
  return median(xs.map((v) => Math.abs(v - med)));
}

/** Seeded PRNG for reproducible bootstrap intervals. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 95% bootstrap interval of the median. */
export function bootstrapMedianCI(xs: number[], iters = 2000, seed = 1): [number, number] {
  if (xs.length < 2) return [NaN, NaN];
  const r = rng(seed);
  const meds: number[] = [];
  const buf = new Array<number>(xs.length);
  for (let k = 0; k < iters; k++) {
    for (let i = 0; i < xs.length; i++) buf[i] = xs[Math.floor(r() * xs.length)];
    meds.push(median(buf));
  }
  meds.sort((a, b) => a - b);
  return [meds[Math.floor(iters * 0.025)], meds[Math.floor(iters * 0.975)]];
}

export interface DirectionStats {
  directionDeg: number;
  n: number;
  gain: number;
  gainCI: [number, number];
  angleDeg: number;
  angleCI: [number, number];
  reactionMs: number;
  primaryMs: number;
  corrections: number;
}

export interface RunAnalysis {
  trials: TrialMetrics[];
  excluded: Excluded[];
  byDirection: DirectionStats[];
  /** Median primary gain across all directions (the player's overall reach). */
  overallGain: number;
}

const DIRS = [0, 45, 90, 135, 180, 225, 270, 315];
/** Smallest spread assumed for primary gain when flagging outliers. */
const MIN_GAIN_SPREAD = 0.05;

/**
 * Analyses one or more runs together. Warm-ups are skipped. Outliers (primary
 * gain more than 3.5 MADs from its direction's median) are excluded.
 */
export function analyzeRuns(runs: RunData[]): RunAnalysis {
  const all: TrialMetrics[] = [];
  const excluded: Excluded[] = [];
  for (const run of runs) {
    if (run.version !== 2) continue;
    for (const t of run.trials) {
      if (t.warmup) continue;
      const m = analyzeTrial(t, run.degPerCount);
      if ("reason" in m) excluded.push(m);
      else all.push(m);
    }
  }

  const kept: TrialMetrics[] = [];
  for (const d of DIRS) {
    const ts = all.filter((t) => t.directionDeg === d);
    if (!ts.length) continue;
    const med = median(ts.map((t) => t.primaryGain));
    // Scaled MAD (≈ standard deviation for normal data), floored so a tight
    // cluster of flicks doesn't make ordinary variation look like an outlier.
    const spread = Math.max(1.4826 * mad(ts.map((t) => t.primaryGain), med), MIN_GAIN_SPREAD);
    for (const t of ts) {
      if (Math.abs(t.primaryGain - med) > 3.5 * spread) excluded.push({ index: t.index, reason: "outlier" });
      else kept.push(t);
    }
  }

  const byDirection = DIRS.flatMap((d, i) => {
    const ts = kept.filter((t) => t.directionDeg === d);
    if (!ts.length) return [];
    const gains = ts.map((t) => t.primaryGain);
    const angles = ts.map((t) => t.primaryAngleDeg);
    return [{
      directionDeg: d,
      n: ts.length,
      gain: median(gains),
      gainCI: bootstrapMedianCI(gains, 2000, 11 + i),
      angleDeg: median(angles),
      angleCI: bootstrapMedianCI(angles, 2000, 101 + i),
      reactionMs: median(ts.map((t) => t.reactionMs)),
      primaryMs: median(ts.map((t) => t.primaryMs)),
      corrections: ts.reduce((s, t) => s + t.corrections, 0) / ts.length,
    }];
  });

  return {
    trials: kept,
    excluded,
    byDirection,
    overallGain: kept.length ? median(kept.map((t) => t.primaryGain)) : NaN,
  };
}
