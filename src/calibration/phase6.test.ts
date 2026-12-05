import { describe, expect, it } from "vitest";
import { DEFAULT_CURVE, Curve } from "../curve";
import { FitResult, HALF_AXES, RAWACCEL_ROTATION_SIGN, combineWithCurrent, fitCorrections, settingsKey } from "./fit";
import { compareGroups } from "./compare";
import type { RunData, TrialRecord } from "./runner";
import { DEFAULT_SETTINGS } from "./config";
import { BALANCED, PlayerModel, syntheticMetrics } from "./test-utils";

/** Effective per-half-axis gains of a RawAccel configuration. */
function gains(c: Curve) {
  return {
    right: c.sensitivity,
    left: c.sensitivity * c.lrRatio,
    down: c.sensitivity * c.yxRatio,
    up: c.sensitivity * c.yxRatio * c.udRatio,
  };
}

function fakeFit(k: Partial<Record<"right" | "left" | "up" | "down", number>>, rotation = 0): FitResult {
  const est = (v: number, sig: boolean) => ({ value: v, ci: [v, v] as [number, number], significant: sig, applied: v });
  return {
    ok: true, message: "", n: 320, overallReach: 0.94,
    rotation: est(rotation, rotation !== 0),
    k: {
      right: est(k.right ?? 1, k.right !== undefined),
      left: est(k.left ?? 1, k.left !== undefined),
      up: est(k.up ?? 1, k.up !== undefined),
      down: est(k.down ?? 1, k.down !== undefined),
    },
    reachBefore: {}, reachAfter: {}, spreadBefore: 0, spreadAfter: 0,
  };
}

describe("combineWithCurrent", () => {
  it("multiplies each half-axis gain by its k, from neutral settings", () => {
    const cur: Curve = { ...DEFAULT_CURVE, sensitivity: 1.2 };
    const { curve } = combineWithCurrent(cur, fakeFit({ down: 1.05, up: 0.98, left: 1.02 }));
    const g0 = gains(cur), g1 = gains(curve);
    expect(g1.right / g0.right).toBeCloseTo(1, 10);
    expect(g1.left / g0.left).toBeCloseTo(1.02, 10);
    expect(g1.down / g0.down).toBeCloseTo(1.05, 10);
    expect(g1.up / g0.up).toBeCloseTo(0.98, 10);
  });

  it("works on top of existing directional settings", () => {
    const cur: Curve = { ...DEFAULT_CURVE, sensitivity: 0.9, lrRatio: 1.1, yxRatio: 0.95, udRatio: 1.05 };
    const k = { right: 1.03, left: 0.97, up: 1.04, down: 0.96 };
    const { curve } = combineWithCurrent(cur, fakeFit(k));
    const g0 = gains(cur), g1 = gains(curve);
    for (const h of HALF_AXES) expect(g1[h] / g0[h]).toBeCloseTo(k[h], 10);
  });

  it("uses RawAccel's verified sign: positive RawAccel rotation is clockwise on screen", () => {
    expect(RAWACCEL_ROTATION_SIGN).toBe(-1);
  });

  it("adds the rotation correction to the current rotation in RawAccel's sign, and says so", () => {
    const cur: Curve = { ...DEFAULT_CURVE, rotation: 2 };
    // Fit wants movement turned 3° clockwise (−3° in our CCW-positive convention).
    const res = combineWithCurrent(cur, fakeFit({}, -3));
    expect(res.curve.rotation).toBeCloseTo(5, 10); // RawAccel +3° = clockwise
    expect(res.notes.join(" ")).toMatch(/RawAccel rotation changes by \+3\.0° \(turns your movement 3\.0° clockwise/);
  });

  it("leaves rotation alone when it isn't significant", () => {
    const cur: Curve = { ...DEFAULT_CURVE, rotation: 2 };
    expect(combineWithCurrent(cur, fakeFit({ down: 1.05 })).curve.rotation).toBe(2);
  });

  it("limits rotation to ±45° and says so", () => {
    const res = combineWithCurrent({ ...DEFAULT_CURVE, rotation: 44 }, fakeFit({}, -5));
    expect(res.curve.rotation).toBe(45);
    expect(res.notes.join(" ")).toMatch(/limited/);
  });

  it("end to end: flicks that curve 4° counter-clockwise get a damped clockwise correction", () => {
    const fit = fitCorrections(syntheticMetrics({ ...BALANCED, rotationDeg: 4 }, 20, 3), 3);
    const res = combineWithCurrent({ ...DEFAULT_CURVE }, fit);
    // Clockwise on screen = positive in RawAccel; about 0.6 × 4° after damping.
    expect(res.curve.rotation).toBeGreaterThan(1.5);
    expect(res.curve.rotation).toBeLessThan(3.5);
  });

  it("limits ratios to RawAccel's allowed range and says so", () => {
    const cur: Curve = { ...DEFAULT_CURVE, lrRatio: 1.9 };
    const res = combineWithCurrent(cur, fakeFit({ left: 1.25, right: 0.9 }));
    expect(res.curve.lrRatio).toBe(2);
    expect(res.notes.join(" ")).toMatch(/limited/);
  });

  it("end to end: a down-weak player's suggestion raises downward gain only", () => {
    const model: PlayerModel = { ...BALANCED, gain: { ...BALANCED.gain, down: 0.88 } };
    const fit = fitCorrections(syntheticMetrics(model, 20, 7), 7);
    const cur: Curve = { ...DEFAULT_CURVE };
    const g0 = gains(cur), g1 = gains(combineWithCurrent(cur, fit).curve);
    expect(g1.down / g0.down).toBeGreaterThan(1.03);
    // Every half-axis changes by exactly its applied multiplier (1 when not significant).
    for (const h of HALF_AXES) expect(g1[h] / g0[h]).toBeCloseTo(fit.k[h].applied, 10);
    expect(fit.k.down.applied).toBeGreaterThan(Math.max(fit.k.right.applied, fit.k.left.applied, fit.k.up.applied));
  });
});

describe("settingsKey", () => {
  it("matches identical settings, separates different ones, and handles unknown", () => {
    expect(settingsKey({ ...DEFAULT_CURVE })).toBe(settingsKey({ ...DEFAULT_CURVE }));
    expect(settingsKey({ ...DEFAULT_CURVE, udRatio: 1.02 })).not.toBe(settingsKey(DEFAULT_CURVE));
    expect(settingsKey(null)).toBe("unknown");
    expect(settingsKey(undefined)).toBe("unknown");
  });
});

describe("compareGroups", () => {
  function run(errors: number[]): RunData {
    const trials: TrialRecord[] = errors.map((e, i) => ({
      index: i, warmup: false, directionDeg: (i % 8) * 45, distanceDeg: 15,
      start: { yaw: 0, pitch: 0 }, target: { yaw: 15, pitch: 0 }, samples: [],
      outcome: e < 1.6 ? "hit" : "miss", shotMs: 500, end: { yaw: 15, pitch: 0 },
      endErrorDeg: e, alongDeg: 0, acrossDeg: 0, closestErrorDeg: e, closestMs: 400, ignoredClicks: 0,
    }));
    return {
      version: 2, createdAt: "", seed: 1, settings: DEFAULT_SETTINGS, degPerCount: 0.03, cmPer360: 40,
      targetRadiusDeg: 1.6, trialTimeoutMs: 1500, aborted: false, fps: [], trials,
    };
  }
  const spreadAround = (m: number) => Array.from({ length: 80 }, (_, i) => m + ((i % 9) - 4) * 0.05);

  it("calls a clear precision improvement better", () => {
    const c = compareGroups([run(spreadAround(1.0))], [run(spreadAround(0.6))]);
    expect(c.precisionVerdict).toBe("better");
    expect(c.after.medianErrorDeg).toBeLessThan(c.before.medianErrorDeg);
  });

  it("calls overlapping results no clear change", () => {
    const c = compareGroups([run(spreadAround(0.9))], [run(spreadAround(0.89))]);
    expect(c.precisionVerdict).toBe("no clear change");
  });
});
