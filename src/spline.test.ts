import { describe, expect, it } from "vitest";
import { DEFAULT_POINTS, Interp, LUT_MAX_POINTS, Pt, buildSpline, simplify, toLut, validatePoints } from "./spline";

const INTERPS: Interp[] = ["monotone", "natural", "linear"];

/** RawAccel's lookup: linear between points, flat at both ends. */
function rawAccelLookup(data: number[], x: number): number {
  const n = data.length / 2;
  if (x <= data[0]) return data[1];
  if (x >= data[2 * (n - 1)]) return data[2 * n - 1];
  for (let i = 0; i < n - 1; i++) {
    const x0 = data[2 * i], x1 = data[2 * i + 2];
    if (x <= x1) return data[2 * i + 1] + ((data[2 * i + 3] - data[2 * i + 1]) * (x - x0)) / (x1 - x0);
  }
  return data[2 * n - 1];
}

describe("buildSpline", () => {
  it("passes exactly through every control point, for every type", () => {
    for (const interp of INTERPS) {
      const f = buildSpline(DEFAULT_POINTS, interp);
      for (const [x, y] of DEFAULT_POINTS) expect(f(x)).toBeCloseTo(y, 12);
    }
  });

  it("holds end values outside the range, like RawAccel", () => {
    for (const interp of INTERPS) {
      const f = buildSpline(DEFAULT_POINTS, interp);
      expect(f(-5)).toBe(1);
      expect(f(500)).toBe(1.5);
    }
  });

  it("monotone never overshoots: a rising set of points gives a rising curve within the data range", () => {
    // A sharp step that makes ordinary splines ring.
    const pts: Pt[] = [[0, 1], [10, 1], [11, 2], [30, 2], [31, 2.05], [60, 3]];
    const f = buildSpline(pts, "monotone");
    let prev = -Infinity;
    for (let x = 0; x <= 60; x += 0.05) {
      const y = f(x);
      expect(y).toBeGreaterThanOrEqual(prev - 1e-12);
      expect(y).toBeGreaterThanOrEqual(1 - 1e-12);
      expect(y).toBeLessThanOrEqual(3 + 1e-12);
      prev = y;
    }
  });

  it("natural cubic is smooth (continuous slope) at interior points", () => {
    const f = buildSpline(DEFAULT_POINTS, "natural");
    for (const [x] of DEFAULT_POINTS.slice(1, -1)) {
      const e = 1e-5;
      const left = (f(x) - f(x - e)) / e, right = (f(x + e) - f(x)) / e;
      expect(Math.abs(left - right)).toBeLessThan(1e-3);
    }
  });

  it("reproduces a straight line exactly with every type", () => {
    const line: Pt[] = [[0, 1], [20, 1.4], [50, 2], [80, 2.6]];
    for (const interp of INTERPS) {
      const f = buildSpline(line, interp);
      for (let x = 0; x <= 80; x += 3.7) expect(f(x)).toBeCloseTo(1 + 0.02 * x, 9);
    }
  });
});

describe("toLut", () => {
  it("stays within RawAccel's 257-point limit and keeps x strictly increasing", () => {
    const wiggly: Pt[] = Array.from({ length: 64 }, (_, i) => [i * 2, 1 + 0.5 * Math.sin(i)] as Pt);
    for (const interp of INTERPS) {
      const lut = toLut(wiggly, interp);
      expect(lut.points).toBeLessThanOrEqual(LUT_MAX_POINTS);
      expect(lut.data.length).toBe(lut.points * 2);
      for (let i = 2; i < lut.data.length; i += 2) {
        // Still increasing after RawAccel stores it as 32-bit floats.
        expect(Math.fround(lut.data[i])).toBeGreaterThan(Math.fround(lut.data[i - 2]));
      }
    }
  });

  it("RawAccel's straight-line version matches the spline closely", () => {
    for (const interp of ["monotone", "natural"] as const) {
      const f = buildSpline(DEFAULT_POINTS, interp);
      const lut = toLut(DEFAULT_POINTS, interp);
      let worst = 0;
      for (let x = 0; x <= 110; x += 0.01) worst = Math.max(worst, Math.abs(rawAccelLookup(lut.data, x) - f(x)) / f(x));
      expect(worst).toBeLessThan(1e-4); // 0.01%
      expect(lut.maxRelError).toBeLessThan(1e-4);
    }
  });

  it("keeps every control point exactly", () => {
    const lut = toLut(DEFAULT_POINTS, "monotone");
    const pairs: Pt[] = [];
    for (let i = 0; i < lut.data.length; i += 2) pairs.push([lut.data[i], lut.data[i + 1]]);
    for (const [x, y] of DEFAULT_POINTS) expect(pairs.some(([px, py]) => px === x && Math.abs(py - y) < 1e-12)).toBe(true);
  });

  it("linear needs no extra points", () => {
    expect(toLut(DEFAULT_POINTS, "linear").points).toBe(DEFAULT_POINTS.length);
  });
});

describe("simplify (reading a dense LUT back)", () => {
  it("recovers a compact set of points that reproduces the curve", () => {
    const lut = toLut(DEFAULT_POINTS, "monotone");
    const dense: Pt[] = [];
    for (let i = 0; i < lut.data.length; i += 2) dense.push([lut.data[i], lut.data[i + 1]]);
    const simple = simplify(dense);
    expect(simple.length).toBeLessThan(dense.length);
    expect(simple.length).toBeLessThanOrEqual(64);
    for (let x = 0; x <= 100; x += 0.5) {
      const a = rawAccelLookup(dense.flat(), x);
      const b = buildSpline(simple, "linear")(x);
      expect(Math.abs(a - b) / a).toBeLessThan(0.003);
    }
  });
});

describe("validatePoints", () => {
  it("accepts the default curve", () => {
    expect(validatePoints(DEFAULT_POINTS)).toBeNull();
  });
  it("rejects too few points, bad numbers, out-of-range values and crowded points", () => {
    expect(validatePoints([[0, 1]])).toMatch(/at least 2/);
    expect(validatePoints([[0, 1], [10, NaN]])).toMatch(/invalid/);
    expect(validatePoints([[0, 1], [10, 50]])).toMatch(/sensitivity/);
    expect(validatePoints([[0, 1], [-1, 1]])).toMatch(/speed/);
    expect(validatePoints([[0, 1], [0.005, 1.1]])).toMatch(/too close/);
  });
});
