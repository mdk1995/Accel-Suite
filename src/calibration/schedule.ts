// Trial schedule and view-direction math. Pure functions, unit-tested.

import { DIRECTIONS_DEG, DISTANCES_DEG, REPS, TestLength, WARMUP_DISTANCE_DEG } from "./config";

export interface TrialSpec {
  index: number;
  warmup: boolean;
  /** Direction on screen: 0 = right, 90 = up, 180 = left, 270 = down. */
  directionDeg: number;
  distanceDeg: number;
}

/** Deterministic PRNG so a run can be reproduced from its seed. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(arr: T[], rand: () => number): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

type Pair = readonly [number, number]; // [directionDeg, distanceDeg]

/**
 * Orders one block so the hand doesn't wander across the mousepad. The view
 * recentres after every shot but the hand stays where the flick ended, so the
 * net hand offset is the running sum of target vectors. Greedily pick, at
 * random, one of the 3 candidates that keep that sum closest to zero.
 */
function orderBlock(pairs: Pair[], rand: () => number, offset: { yaw: number; pitch: number }): Pair[] {
  const left = shuffle(pairs, rand);
  const out: Pair[] = [];
  while (left.length) {
    const scored = left.map((p, i) => {
      const v = targetView({ index: 0, warmup: false, directionDeg: p[0], distanceDeg: p[1] });
      return { i, v, d: Math.hypot(offset.yaw + v.yaw, offset.pitch + v.pitch) };
    });
    scored.sort((a, b) => a.d - b.d);
    const pick = scored[Math.floor(rand() * Math.min(3, scored.length))];
    offset.yaw += pick.v.yaw;
    offset.pitch += pick.v.pitch;
    out.push(left[pick.i]);
    left.splice(pick.i, 1);
  }
  return out;
}

/**
 * Warm-up (one per direction), then the measured trials in balanced blocks:
 * each block contains every (direction, distance) pair once, so fatigue and
 * learning spread evenly across directions. Order within blocks limits hand
 * drift (see orderBlock).
 */
export function buildSchedule(length: TestLength, seed: number): TrialSpec[] {
  const rand = mulberry32(seed);
  const pairs: Pair[] = DIRECTIONS_DEG.flatMap((d) => DISTANCES_DEG.map((dist) => [d, dist] as const));
  const offset = { yaw: 0, pitch: 0 };
  const out: TrialSpec[] = [];
  const warm: Pair[] = DIRECTIONS_DEG.map((d) => [d, WARMUP_DISTANCE_DEG] as const);
  for (const [d, dist] of orderBlock(warm, rand, offset)) {
    out.push({ index: out.length, warmup: true, directionDeg: d, distanceDeg: dist });
  }
  for (let rep = 0; rep < REPS[length]; rep++) {
    for (const [d, dist] of orderBlock(pairs, rand, offset)) {
      out.push({ index: out.length, warmup: false, directionDeg: d, distanceDeg: dist });
    }
  }
  return out;
}

/** Largest net hand offset (degrees of turn) reached over a schedule. */
export function maxDrift(s: TrialSpec[]): number {
  let yaw = 0, pitch = 0, max = 0;
  for (const t of s) {
    const v = targetView(t);
    yaw += v.yaw;
    pitch += v.pitch;
    max = Math.max(max, Math.hypot(yaw, pitch));
  }
  return max;
}

/**
 * Splits a shot's end error into overshoot (along the target direction;
 * positive = went past) and sideways error (perpendicular; positive =
 * counter-clockwise of the target). Uses the flat yaw/pitch approximation,
 * accurate enough for targets within ~35°.
 */
export function shotError(start: View, target: View, end: View): { along: number; across: number } {
  const ty = target.yaw - start.yaw, tp = target.pitch - start.pitch;
  const len = Math.hypot(ty, tp) || 1;
  const ux = ty / len, uy = tp / len;
  const ey = end.yaw - target.yaw, ep = end.pitch - target.pitch;
  return { along: ey * ux + ep * uy, across: -ey * uy + ep * ux };
}

export interface View {
  yaw: number; // degrees, positive = right
  pitch: number; // degrees, positive = up
}

/** Target view for a trial, relative to the home (straight-ahead) view. */
export function targetView(t: TrialSpec): View {
  const r = (t.directionDeg * Math.PI) / 180;
  return { yaw: t.distanceDeg * Math.cos(r), pitch: t.distanceDeg * Math.sin(r) };
}

export type Vec3 = [number, number, number];

/** Unit vector for a view, in three.js convention (camera looks down -Z). */
export function viewToVector(v: View): Vec3 {
  const y = (v.yaw * Math.PI) / 180;
  const p = (v.pitch * Math.PI) / 180;
  return [Math.cos(p) * Math.sin(y), Math.sin(p), -Math.cos(p) * Math.cos(y)];
}

/** Angle between two views in degrees. */
export function angleBetween(a: View, b: View): number {
  const u = viewToVector(a);
  const w = viewToVector(b);
  const dot = Math.min(1, Math.max(-1, u[0] * w[0] + u[1] * w[1] + u[2] * w[2]));
  return (Math.acos(dot) * 180) / Math.PI;
}

/** Applies a raw mouse delta (counts) to a view. Mouse down (dy > 0) looks down. */
export function applyDelta(v: View, dx: number, dy: number, degPerCount: number): View {
  return {
    yaw: v.yaw + dx * degPerCount,
    pitch: Math.max(-89, Math.min(89, v.pitch - dy * degPerCount)),
  };
}
