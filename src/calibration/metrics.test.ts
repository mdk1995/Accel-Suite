import { describe, expect, it } from "vitest";
import { analyzeRuns, analyzeTrial, bootstrapMedianCI, TrialMetrics } from "./metrics";
import type { RunData, TrialRecord } from "./runner";
import { DEFAULT_SETTINGS } from "./config";
import { mulberry32 } from "./schedule";
import { K, flick } from "./test-utils";

const ok = (m: ReturnType<typeof analyzeTrial>): TrialMetrics => {
  if ("reason" in m) throw new Error(`excluded: ${m.reason}`);
  return m;
};

describe("analyzeTrial", () => {
  it("recovers primary gain, angle, timing and one correction", () => {
    const m = ok(analyzeTrial(flick(0, 35, 0.9, 3), K));
    expect(m.primaryGain).toBeGreaterThan(0.87);
    expect(m.primaryGain).toBeLessThan(0.93);
    expect(m.primaryAngleDeg).toBeCloseTo(3, 0);
    expect(m.reactionMs).toBeGreaterThan(200);
    expect(m.reactionMs).toBeLessThan(250);
    expect(m.corrections).toBe(1);
  });

  it("works in every direction and both distances, including overshoot", () => {
    for (const dir of [0, 45, 90, 135, 180, 225, 270, 315]) {
      for (const dist of [15, 35]) {
        for (const g of [0.85, 1.1]) {
          const m = ok(analyzeTrial(flick(dir, dist, g, -2), K));
          expect(Math.abs(m.primaryGain - g)).toBeLessThan(0.03);
          expect(Math.abs(m.primaryAngleDeg - -2)).toBeLessThan(1);
        }
      }
    }
  });

  it("finds no correction when the flick lands", () => {
    expect(ok(analyzeTrial(flick(90, 15, 1, 0, { correct: false }), K)).corrections).toBe(0);
  });

  it("separates a correction that starts before the flick fully stops", () => {
    // Correction begins 30 ms before the primary ends: blended speed profile.
    const m = ok(analyzeTrial(flick(180, 35, 0.85, 0, { gapMs: -30 }), K));
    expect(Math.abs(m.primaryGain - 0.85)).toBeLessThan(0.06);
  });

  it("excludes trials without a real flick", () => {
    const t = flick(0, 15, 1, 0);
    t.samples = [100, 1, 0, 400, 1, 0];
    expect("reason" in analyzeTrial(t, K)).toBe(true);
  });
});

describe("analyzeRuns", () => {
  /** Synthetic player with a known per-direction bias, plus noise. */
  function syntheticRun(bias: Record<number, number>, seed: number): RunData {
    const r = mulberry32(seed);
    const trials: TrialRecord[] = [];
    let i = 0;
    for (let rep = 0; rep < 5; rep++) {
      for (const dir of [0, 45, 90, 135, 180, 225, 270, 315]) {
        for (const dist of [15, 35]) {
          const g = bias[dir] + (r() - 0.5) * 0.08;
          const t = flick(dir, dist, g, (r() - 0.5) * 4, { reactionMs: 180 + r() * 60 });
          t.index = i++;
          trials.push(t);
        }
      }
    }
    return {
      version: 2, createdAt: "", seed, settings: DEFAULT_SETTINGS, degPerCount: K, cmPer360: 37,
      targetRadiusDeg: 1.6, trialTimeoutMs: 1500, aborted: false, fps: [], trials,
    };
  }

  it("recovers per-direction gains with intervals that contain the truth", () => {
    const bias = { 0: 0.95, 45: 0.92, 90: 0.82, 135: 0.9, 180: 1.02, 225: 0.93, 270: 0.95, 315: 0.94 };
    const a = analyzeRuns([syntheticRun(bias, 3)]);
    expect(a.byDirection).toHaveLength(8);
    for (const d of a.byDirection) {
      const truth = bias[d.directionDeg as keyof typeof bias];
      expect(Math.abs(d.gain - truth)).toBeLessThan(0.04);
      expect(d.gainCI[0]).toBeLessThan(truth + 0.02);
      expect(d.gainCI[1]).toBeGreaterThan(truth - 0.02);
    }
    // Up (0.82) is clearly distinguishable from left (1.02).
    const up = a.byDirection.find((d) => d.directionDeg === 90)!;
    const left = a.byDirection.find((d) => d.directionDeg === 180)!;
    expect(up.gainCI[1]).toBeLessThan(left.gainCI[0]);
  });

  it("drops outliers and skips warm-ups and old run formats", () => {
    const run = syntheticRun({ 0: 1, 45: 1, 90: 1, 135: 1, 180: 1, 225: 1, 270: 1, 315: 1 }, 5);
    run.trials[0] = { ...flick(0, 35, 2.5, 0), index: 0 }; // wild overshoot
    run.trials[1].warmup = true;
    const a = analyzeRuns([run, { ...run, version: 1 } as unknown as RunData]);
    expect(a.excluded.some((e) => e.reason === "outlier")).toBe(true);
    expect(a.trials.length).toBe(run.trials.length - 2);
  });
});

describe("bootstrapMedianCI", () => {
  it("is reproducible and brackets the median", () => {
    const xs = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    const ci = bootstrapMedianCI(xs, 1000, 7);
    expect(ci).toEqual(bootstrapMedianCI(xs, 1000, 7));
    expect(ci[0]).toBeLessThanOrEqual(5);
    expect(ci[1]).toBeGreaterThanOrEqual(5);
  });
});
