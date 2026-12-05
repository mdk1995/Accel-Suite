import { describe, expect, it } from "vitest";
import { Curve, DEFAULT_CURVE, multiplier } from "./curve";
import { Sample, percentile, reportSpeeds, summarize, undoCurve, undoScaling } from "./speed-test";

/** Simulates what RawAccel outputs for an input movement (forward model). */
function forward(dx: number, dy: number, dt: number, c: Curve): [number, number] {
  const v = Math.hypot(dx, dy) / dt;
  const m = c.mode === "noaccel" ? 1 : multiplier(c, v);
  const sx = c.sensitivity * (dx < 0 ? c.lrRatio : 1);
  const sy = c.sensitivity * c.yxRatio * (dy < 0 ? c.udRatio : 1);
  return [dx * m * sx, dy * m * sy];
}

describe("undoScaling", () => {
  it("exactly reverses sensitivity and every directional ratio", () => {
    const c: Curve = { ...DEFAULT_CURVE, sensitivity: 1.4, lrRatio: 0.9, yxRatio: 1.1, udRatio: 1.2 };
    for (const [dx, dy] of [[10, 0], [-10, 0], [0, 7], [0, -7], [-3, -4], [5, 12]]) {
      const [ox, oy] = forward(dx, dy, 1, c);
      const [ux, uy] = undoScaling(ox, oy, c);
      expect(ux).toBeCloseTo(dx, 10);
      expect(uy).toBeCloseTo(dy, 10);
    }
  });
});

describe("undoCurve", () => {
  it("is the identity with acceleration off or no curve", () => {
    expect(undoCurve(42, null)).toBe(42);
    expect(undoCurve(42, { ...DEFAULT_CURVE })).toBe(42);
  });

  it("inverts a point curve exactly", () => {
    const c: Curve = { ...DEFAULT_CURVE, mode: "lut", lutPoints: [[0, 1], [20, 1.3], [60, 2], [120, 2.2]], lutInterp: "monotone" };
    for (const vIn of [0.5, 5, 18, 40, 75, 150]) {
      const vOut = vIn * multiplier(c, vIn);
      expect(undoCurve(vOut, c)).toBeCloseTo(vIn, 6);
    }
  });

  it("inverts the classic and natural preview models", () => {
    const curves: Curve[] = [
      { ...DEFAULT_CURVE, mode: "classic", acceleration: 0.02, exponentClassic: 2, cap: 2.5 },
      { ...DEFAULT_CURVE, mode: "natural", decayRate: 0.05, limit: 1.8 },
    ];
    for (const c of curves) {
      for (const vIn of [1, 10, 50, 120]) expect(undoCurve(vIn * multiplier(c, vIn), c)).toBeCloseTo(vIn, 5);
    }
  });
});

describe("reportSpeeds", () => {
  /** A 2000 Hz mouse moving at `v` counts/ms for `ms`, with whole-count reports. */
  function steady(v: number, ms: number, c: Curve | null): Sample[] {
    const out: Sample[] = [];
    let carry = 0;
    for (let t = 0; t <= ms; t += 0.5) {
      carry += v * 0.5;
      const n = Math.trunc(carry);
      carry -= n;
      const [dx, dy] = c ? forward(n, 0, 0.5, c) : [n, 0];
      out.push({ t, dx, dy });
    }
    return out;
  }

  it("measures counts per ms per report", () => {
    const s = summarize(reportSpeeds(steady(40, 200, null), null), null)!;
    expect(s.median).toBeGreaterThan(36);
    expect(s.median).toBeLessThan(44);
  });

  it("recovers input speed through the active sensitivity and ratios", () => {
    const c: Curve = { ...DEFAULT_CURVE, sensitivity: 2, lrRatio: 1.3 };
    const s = summarize(reportSpeeds(steady(40, 200, c), c), c)!;
    expect(s.median).toBeGreaterThan(36);
    expect(s.median).toBeLessThan(44);
    expect(s.approximate).toBe(false);
  });

  it("ignores timestamp jitter instead of reporting a fake spike", () => {
    const samples = steady(20, 100, null);
    samples[50] = { ...samples[50], t: samples[49].t + 0.01 }; // early timestamp
    const speeds = reportSpeeds(samples, null);
    expect(Math.max(...speeds)).toBeLessThan(60);
  });

  it("needs enough movement to summarise", () => {
    expect(summarize([1, 2, 3], null)).toBeNull();
  });
});

describe("percentile", () => {
  it("picks from a sorted list", () => {
    const xs = Array.from({ length: 1001 }, (_, i) => i);
    expect(percentile(xs, 0.5)).toBe(500);
    expect(percentile(xs, 0.999)).toBe(999);
  });
});
