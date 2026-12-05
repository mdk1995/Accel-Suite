// "How fast do I actually move my mouse?" — a short capture that measures
// input speed in counts/ms, the unit on the custom curve's x axis.
//
// Two details matter for getting the same number RawAccel sees:
//  1. RawAccel computes speed per mouse report: |movement| ÷ time since the
//     previous report. We do the same (not a smoothed speed).
//  2. RawAccel is a filter driver *below* Windows raw input, so the deltas the
//     app receives have already been scaled by the active RawAccel settings.
//     We undo them: sensitivity and directional ratios exactly, the
//     acceleration curve by solving it backwards numerically.

import { Curve, multiplier } from "./curve";

export interface Sample {
  t: number; // ms
  dx: number; // counts as received (after RawAccel)
  dy: number;
}

/** Undoes RawAccel's output scaling for one report (sensitivity, Y/X, L/R, U/D). */
export function undoScaling(dx: number, dy: number, c: Curve | null): [number, number] {
  if (!c) return [dx, dy];
  const sx = c.sensitivity * (dx < 0 ? c.lrRatio : 1);
  // Mouse y grows downward: dy < 0 is upward movement.
  const sy = c.sensitivity * c.yxRatio * (dy < 0 ? c.udRatio : 1);
  return [dx / sx, dy / sy];
}

/**
 * Solves v_out = v_in · m(v_in) for v_in, where m is the curve's speed-based
 * multiplier (without overall sensitivity, already undone). Exact for "Off" and
 * point curves; for the analytic curves it uses the app's preview model, which
 * approximates RawAccel's gain mode.
 */
export function undoCurve(vOut: number, c: Curve | null): number {
  if (!c || c.mode === "noaccel" || vOut <= 0) return vOut;
  const f = (v: number) => v * multiplier(c, v) - vOut;
  // f is increasing for sensible curves; bracket then bisect.
  let lo = 0, hi = Math.max(1, vOut);
  for (let i = 0; i < 60 && f(hi) < 0; i++) hi *= 2;
  if (f(hi) < 0) return vOut; // can't bracket: give the measured value
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (f(mid) < 0) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * Per-report input speeds (counts/ms). Report intervals shorter than half the
 * typical interval are treated as timestamp jitter and stretched to it, so a
 * single early timestamp can't create a fake speed spike.
 */
export function reportSpeeds(samples: Sample[], curve: Curve | null): number[] {
  if (samples.length < 3) return [];
  const dts = samples.slice(1).map((s, i) => s.t - samples[i].t).filter((d) => d > 0).sort((a, b) => a - b);
  const typical = dts[dts.length >> 1] || 1;
  const out: number[] = [];
  for (let i = 1; i < samples.length; i++) {
    const gap = samples[i].t - samples[i - 1].t;
    // A long gap means the mouse was still; RawAccel clamps time to 100 ms.
    const dt = Math.min(100, Math.max(gap, typical * 0.5));
    const [ux, uy] = undoScaling(samples[i].dx, samples[i].dy, curve);
    const vScaled = Math.hypot(ux, uy) / dt;
    out.push(undoCurve(vScaled, curve));
  }
  return out;
}

export function percentile(sortedAsc: number[], p: number): number {
  if (!sortedAsc.length) return NaN;
  const i = Math.min(sortedAsc.length - 1, Math.max(0, Math.round((sortedAsc.length - 1) * p)));
  return sortedAsc[i];
}

export interface SpeedSummary {
  reports: number;
  /** Reports with real movement (above 0.5 counts/ms). */
  moving: number;
  median: number;
  p95: number;
  p99: number;
  /** 99.9th percentile: "your top speed", robust to a single glitch. */
  top: number;
  max: number;
  /** True when the active curve's acceleration had to be undone approximately. */
  approximate: boolean;
}

export function summarize(speeds: number[], curve: Curve | null): SpeedSummary | null {
  const moving = speeds.filter((v) => v > 0.5).sort((a, b) => a - b);
  if (moving.length < 50) return null;
  return {
    reports: speeds.length,
    moving: moving.length,
    median: percentile(moving, 0.5),
    p95: percentile(moving, 0.95),
    p99: percentile(moving, 0.99),
    top: percentile(moving, 0.999),
    max: moving[moving.length - 1],
    approximate: !!curve && !["noaccel", "lut"].includes(curve.mode),
  };
}

/** Live capture on an element with pointer lock (unadjusted = no Windows acceleration). */
export function captureSpeeds(el: HTMLElement, onSample: (s: Sample) => void) {
  const onRaw = (e: Event) => {
    if (document.pointerLockElement !== el) return;
    const p = e as PointerEvent;
    onSample({ t: p.timeStamp, dx: p.movementX, dy: p.movementY });
  };
  el.addEventListener("pointerrawupdate", onRaw);
  return () => el.removeEventListener("pointerrawupdate", onRaw);
}
