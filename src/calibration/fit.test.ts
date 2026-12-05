import { describe, expect, it } from "vitest";
import { FIT_PARAMS, HALF_AXES, fitCorrections } from "./fit";
import { analyzeRuns } from "./metrics";
import type { RunData, TrialRecord } from "./runner";
import { DEFAULT_SETTINGS } from "./config";
import { mulberry32 } from "./schedule";
import { BALANCED, K, PlayerModel, flick, syntheticMetrics } from "./test-utils";

// 5 flicks per direction × distance per run, 4 runs → 40 per direction, like the real data.
const PER_CELL = 20;

describe("fitCorrections", () => {
  it("suggests nothing for a balanced player (false-positive rate ≈ 5% or less)", () => {
    let falsePositives = 0;
    const seeds = 40;
    for (let seed = 1; seed <= seeds; seed++) {
      const f = fitCorrections(syntheticMetrics(BALANCED, PER_CELL, seed), seed);
      expect(f.ok).toBe(true);
      if (f.rotation.significant || HALF_AXES.some((h) => f.k[h].significant)) falsePositives++;
    }
    expect(falsePositives).toBeLessThanOrEqual(4); // ≤ 10% of 40, allows some sampling slack
  }, 30_000); // 40 sessions × 2000 bootstrap fits: ~4–5 s alone, slower when the suite runs in parallel

  it("finds a weak downward direction and only that", () => {
    const model: PlayerModel = { ...BALANCED, gain: { ...BALANCED.gain, down: 0.88 } };
    const f = fitCorrections(syntheticMetrics(model, PER_CELL, 7), 7);
    expect(f.k.down.significant).toBe(true);
    expect(f.k.down.value).toBeGreaterThan(1.05);
    // Down should be the biggest correction, by a clear margin.
    for (const h of ["right", "left", "up"] as const) expect(f.k.down.value).toBeGreaterThan(f.k[h].value + 0.04);
    // Ratio between down and up should approximate the true 1/0.88 imbalance.
    expect(f.k.down.value / f.k.up.value).toBeGreaterThan(1.08);
    expect(f.k.down.value / f.k.up.value).toBeLessThan(1.2);
    expect(f.rotation.significant).toBe(false);
    // Damped: applied = 1 + 0.6 · (value − 1).
    expect(f.k.down.applied).toBeCloseTo(1 + (f.k.down.value - 1) * FIT_PARAMS.damping, 6);
    // Directions become more even.
    expect(f.spreadAfter).toBeLessThan(f.spreadBefore);
  });

  it("finds a systematic rotation and corrects in the opposite direction", () => {
    const f = fitCorrections(syntheticMetrics({ ...BALANCED, rotationDeg: 4 }, PER_CELL, 3), 3);
    expect(f.rotation.significant).toBe(true);
    expect(f.rotation.value).toBeCloseTo(-4, 0);
    expect(f.rotation.applied).toBeCloseTo(f.rotation.value * FIT_PARAMS.damping, 6);
    for (const h of HALF_AXES) expect(Math.abs(f.k[h].value - 1)).toBeLessThan(0.04);
  });

  it("keeps overall sensitivity: multipliers have geometric mean 1", () => {
    const model: PlayerModel = { ...BALANCED, gain: { right: 1.1, left: 0.95, up: 1.05, down: 0.9 } };
    const f = fitCorrections(syntheticMetrics(model, PER_CELL, 9), 9);
    const gm = Math.pow(HALF_AXES.reduce((p, h) => p * f.k[h].value, 1), 0.25);
    expect(gm).toBeCloseTo(1, 6);
  });

  it("clamps extreme corrections", () => {
    const model: PlayerModel = { ...BALANCED, reachSd: 0.03, gain: { ...BALANCED.gain, down: 0.5 } };
    const f = fitCorrections(syntheticMetrics(model, PER_CELL, 2), 2);
    expect(f.k.down.significant).toBe(true);
    expect(f.k.down.applied).toBeLessThanOrEqual(FIT_PARAMS.kRange[1]);
    expect(f.k.down.applied).toBe(FIT_PARAMS.kRange[1]);
  });

  it("refuses with too little data", () => {
    const f = fitCorrections(syntheticMetrics(BALANCED, 5, 1), 1); // 10 per direction
    expect(f.ok).toBe(false);
    expect(f.message).toMatch(/Not enough data/);
    for (const h of HALF_AXES) expect(f.k[h].applied).toBe(1);
  });

  it("is reproducible for a given seed", () => {
    const m = syntheticMetrics(BALANCED, PER_CELL, 5);
    expect(fitCorrections(m, 1)).toEqual(fitCorrections(m, 1));
  });
});

describe("end to end: raw samples → metrics → fit", () => {
  it("recovers a weak downward direction from synthesised mouse data", () => {
    const r = mulberry32(42);
    const trials: TrialRecord[] = [];
    let i = 0;
    for (let rep = 0; rep < PER_CELL; rep++) {
      for (const dir of [0, 45, 90, 135, 180, 225, 270, 315]) {
        for (const dist of [15, 35]) {
          // Downward component reaches only 88%: scale the flick's y if it points down.
          const down = Math.sin((dir * Math.PI) / 180) < -0.1;
          const base = 0.94 * (1 + (r() - 0.5) * 0.2);
          const g = down && dir === 270 ? base * 0.88 : base;
          const t = flick(dir, dist, g, (r() - 0.5) * 6, { reactionMs: 150 + r() * 60 });
          if (down && dir !== 270) {
            // Diagonals: apply the y-only bias by re-synthesising with an adjusted angle and gain.
            const a = (dir * Math.PI) / 180;
            const x = Math.cos(a), y = Math.sin(a) * 0.88;
            const ang = (Math.atan2(y, x) * 180) / Math.PI - dir;
            Object.assign(t, flick(dir, dist, base * Math.hypot(x, y), ang + (r() - 0.5) * 6));
          }
          t.index = i++;
          trials.push(t);
        }
      }
    }
    const run: RunData = {
      version: 2, createdAt: "", seed: 42, settings: DEFAULT_SETTINGS, degPerCount: K, cmPer360: 37,
      targetRadiusDeg: 1.6, trialTimeoutMs: 1500, aborted: false, fps: [], trials,
    };
    const f = fitCorrections(analyzeRuns([run]).trials, 1);
    expect(f.ok).toBe(true);
    expect(f.k.down.significant).toBe(true);
    expect(f.k.down.value / f.k.up.value).toBeGreaterThan(1.06);
  });
});
