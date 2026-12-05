import { describe, expect, it } from "vitest";
import { VIEW_LIMITS, clampView, decimalsFor, editSteps, fitView, niceStep, pan, ticks, zoomAt } from "./chart-view";
import { DEFAULT_POINTS, Pt } from "./spline";

describe("niceStep / ticks", () => {
  it("rounds down to 1-2-5 steps", () => {
    expect(niceStep(0.37)).toBeCloseTo(0.2);
    expect(niceStep(7)).toBe(5);
    expect(niceStep(19)).toBe(10);
    expect(niceStep(0.0123)).toBeCloseTo(0.01);
  });
  it("produces clean ticks without float noise", () => {
    expect(ticks(0, 125)).toEqual([0, 20, 40, 60, 80, 100, 120]);
    expect(ticks(0.9, 1.6)).toEqual([0.9, 1, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6]);
    expect(decimalsFor(0.1)).toBe(1);
    expect(decimalsFor(20)).toBe(0);
  });
});

describe("fitView", () => {
  it("shows every point with headroom, speed from 0, and includes 1×", () => {
    const v = fitView(DEFAULT_POINTS);
    expect(v.x0).toBe(0);
    expect(v.x1).toBeGreaterThan(100);
    expect(v.x1).toBeLessThanOrEqual(130);
    expect(v.y0).toBeLessThanOrEqual(1);
    expect(v.y1).toBeGreaterThan(1.5);
  });

  it("hugs the data so small sensitivity differences are visible", () => {
    const flatish: Pt[] = [[0, 1.0], [50, 1.08]];
    const v = fitView(flatish);
    expect(v.y1 - v.y0).toBeLessThan(0.5);
    expect(v.y0).toBeGreaterThan(0.5);
  });

  it("includes extra x values such as a measured top speed", () => {
    expect(fitView(DEFAULT_POINTS, [180]).x1).toBeGreaterThan(180);
  });

  it("doesn't move for small edits (nice-rounded edges)", () => {
    const moved: Pt[] = DEFAULT_POINTS.map(([x, y], i) => (i === 2 ? [x + 0.5, y + 0.01] : [x, y]));
    expect(fitView(moved)).toEqual(fitView(DEFAULT_POINTS));
  });
});

describe("zoom and pan", () => {
  const v = { x0: 0, x1: 100, y0: 0, y1: 2 };

  it("zooms around the cursor: the point under it stays put", () => {
    const z = zoomAt(v, 40, 1, 0.5);
    expect(z).toEqual({ x0: 20, x1: 70, y0: 0.5, y1: 1.5 });
    // Relative position of the cursor is unchanged.
    expect((40 - z.x0) / (z.x1 - z.x0)).toBeCloseTo((40 - v.x0) / (v.x1 - v.x0));
  });

  it("can zoom one axis only", () => {
    const z = zoomAt(v, 50, 1, 0.5, "x");
    expect(z.y0).toBe(0);
    expect(z.y1).toBe(2);
    expect(z.x1 - z.x0).toBe(50);
  });

  it("respects limits and minimum spans", () => {
    const tiny = zoomAt(v, 50, 1, 1e-6);
    expect(tiny.x1 - tiny.x0).toBeCloseTo(VIEW_LIMITS.minXSpan);
    expect(tiny.y1 - tiny.y0).toBeCloseTo(VIEW_LIMITS.minYSpan);
    const huge = zoomAt(v, 50, 1, 1e6);
    expect(huge.x0).toBe(VIEW_LIMITS.xMin);
    expect(huge.x1).toBe(VIEW_LIMITS.xMax);
    expect(clampView({ x0: -50, x1: 50, y0: -1, y1: 1 }).x0).toBe(0);
  });

  it("pans without leaving the limits", () => {
    expect(pan(v, 30, 0.5)).toEqual({ x0: 30, x1: 130, y0: 0.5, y1: 2.5 });
    expect(pan(v, -30, -1)).toEqual(v); // already at 0
  });

  it("edit steps get finer as you zoom in", () => {
    expect(editSteps(v)).toEqual({ xs: 1, ys: 0.02 });
    const z = editSteps(zoomAt(v, 50, 1, 0.1));
    expect(z.xs).toBeLessThan(1);
    expect(z.ys).toBeLessThan(0.02);
  });
});
