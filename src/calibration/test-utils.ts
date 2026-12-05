// Synthetic data for tests: human-like flicks as raw 2000 Hz mouse samples,
// and synthetic players with known directional biases.
// Only imported by *.test.ts files.

import type { TrialMetrics } from "./metrics";
import type { TrialRecord } from "./runner";
import { mulberry32, targetView } from "./schedule";

export const K = 0.0308; // deg per count (CS2 sens 1.4) — matches a real run

/** Minimum-jerk position profile, 0→1 over τ ∈ [0, 1]. */
const mj = (tau: number) => {
  const s = Math.min(1, Math.max(0, tau));
  return 10 * s ** 3 - 15 * s ** 4 + 6 * s ** 5;
};

interface Segment {
  startMs: number;
  durMs: number;
  dx: number; // degrees, right
  dy: number; // degrees, up
}

/**
 * Synthesises raw mouse samples like a 2000 Hz mouse: the trajectory is the
 * sum of segments; positions are quantised to whole counts and only non-zero
 * deltas are emitted, as real mice do.
 */
export function synth(segments: Segment[], totalMs: number, pollMs = 0.5): number[] {
  const out: number[] = [];
  let sentX = 0, sentY = 0;
  for (let t = 0; t <= totalMs; t += pollMs) {
    let x = 0, y = 0;
    for (const s of segments) {
      const f = mj((t - s.startMs) / s.durMs);
      x += s.dx * f;
      y += s.dy * f;
    }
    const cx = Math.round(x / K), cy = Math.round(-y / K);
    const dx = cx - sentX, dy = cy - sentY;
    if (dx || dy) {
      out.push(Math.round(t * 100) / 100, dx, dy);
      sentX = cx;
      sentY = cy;
    }
  }
  return out;
}

/** A flick toward a target with a given primary gain and angle error, plus an optional correction. */
export function flick(
  directionDeg: number,
  distanceDeg: number,
  gain: number,
  angleErrDeg: number,
  opts: { reactionMs?: number; primaryMs?: number; gapMs?: number; correct?: boolean } = {},
): TrialRecord {
  const { reactionMs = 200, primaryMs = 180, gapMs = 60, correct = true } = opts;
  const target = targetView({ index: 0, warmup: false, directionDeg, distanceDeg });
  const a = ((directionDeg + angleErrDeg) * Math.PI) / 180;
  const px = distanceDeg * gain * Math.cos(a);
  const py = distanceDeg * gain * Math.sin(a);
  const segs: Segment[] = [{ startMs: reactionMs, durMs: primaryMs, dx: px, dy: py }];
  if (correct) {
    segs.push({ startMs: reactionMs + primaryMs + gapMs, durMs: 120, dx: target.yaw - px, dy: target.pitch - py });
  }
  return {
    index: 0,
    warmup: false,
    directionDeg,
    distanceDeg,
    start: { yaw: 0, pitch: 0 },
    target,
    samples: synth(segs, 900),
    outcome: "hit",
    shotMs: 800,
    end: target,
    endErrorDeg: 0,
    alongDeg: 0,
    acrossDeg: 0,
    closestErrorDeg: 0,
    closestMs: 0,
    ignoredClicks: 0,
  };
}

export interface PlayerModel {
  /** Overall first-flick reach (natural undershoot). */
  reach: number;
  /** Per-half-axis output gain of the player's primary flick (1 = unbiased). */
  gain: { right: number; left: number; up: number; down: number };
  /** Systematic angle error of every flick, degrees counter-clockwise. */
  rotationDeg: number;
  /** Per-flick noise: reach SD (fraction) and angle SD (degrees). Real data: ~0.08 and ~3. */
  reachSd: number;
  angleSd: number;
}

export const BALANCED: PlayerModel = {
  reach: 0.94,
  gain: { right: 1, left: 1, up: 1, down: 1 },
  rotationDeg: 0,
  reachSd: 0.08,
  angleSd: 3,
};

/**
 * TrialMetrics for a synthetic player, skipping raw-sample synthesis (fast
 * enough for bootstrap-heavy tests). `perCell` flicks per direction × distance.
 */
export function syntheticMetrics(model: PlayerModel, perCell: number, seed: number): TrialMetrics[] {
  const r = mulberry32(seed);
  const gauss = () => {
    const u = Math.max(r(), 1e-12), v = r();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  const out: TrialMetrics[] = [];
  let index = 0;
  for (let rep = 0; rep < perCell; rep++) {
    for (const dir of [0, 45, 90, 135, 180, 225, 270, 315]) {
      for (const dist of [15, 35]) {
        const t = targetView({ index: 0, warmup: false, directionDeg: dir, distanceDeg: dist });
        const scale = model.reach * (1 + model.reachSd * gauss());
        const ang = ((model.rotationDeg + model.angleSd * gauss()) * Math.PI) / 180;
        // Intended movement (rotated + scaled), then the player's per-half-axis gain.
        let x = scale * (t.yaw * Math.cos(ang) - t.pitch * Math.sin(ang));
        let y = scale * (t.yaw * Math.sin(ang) + t.pitch * Math.cos(ang));
        x *= x >= 0 ? model.gain.right : model.gain.left;
        y *= y >= 0 ? model.gain.up : model.gain.down;
        const along = (x * t.yaw + y * t.pitch) / dist;
        const cross = (t.yaw * y - t.pitch * x) / dist;
        out.push({
          index: index++,
          directionDeg: dir,
          distanceDeg: dist,
          outcome: "hit",
          reactionMs: 150,
          primaryMs: 200,
          peakSpeedDegPerS: 300,
          primaryGain: along / dist,
          primaryAngleDeg: (Math.atan2(cross, along) * 180) / Math.PI,
          primaryX: x,
          primaryY: y,
          corrections: 1,
        });
      }
    }
  }
  return out;
}
