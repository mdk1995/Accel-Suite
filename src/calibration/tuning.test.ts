import { describe, expect, it } from "vitest";
import type { TrialMetrics } from "./metrics";
import { RAWACCEL_ROTATION_SIGN } from "./fit";
import { BALANCED, K, PlayerModel, syntheticMetrics } from "./test-utils";
import { Directional, HALF_AXES, NEUTRAL, TuningRun, UNLOCKED_SCALE_MAX, gains, scaledProposal, tune } from "./tuning";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 5);

/** What RawAccel outputs for these hand movements under `s`: O = M · R(r) · H. */
function underSettings(hand: TrialMetrics[], s: Directional): TrialMetrics[] {
  const g = gains(s);
  const r = (RAWACCEL_ROTATION_SIGN * s.rotation * Math.PI) / 180;
  const cs = Math.cos(r), sn = Math.sin(r);
  return hand.map((t) => {
    const x = t.primaryX * cs - t.primaryY * sn, y = t.primaryX * sn + t.primaryY * cs;
    return { ...t, primaryX: x * (x >= 0 ? g.right : g.left), primaryY: y * (y >= 0 ? g.up : g.down) };
  });
}

function run(id: string, model: PlayerModel, settings: Directional | null, seed: number, ageDays = 0, perCell = 20): TuningRun {
  const hand = syntheticMetrics(model, perCell, seed);
  return {
    id, createdAt: NOW - ageDays * DAY, degPerCount: K, settings, included: true,
    trials: underSettings(hand, settings ?? NEUTRAL),
  };
}

const downWeak = (f: number): PlayerModel => ({ ...BALANCED, gain: { ...BALANCED.gain, down: f } });
/** Relative down-vs-up change a result proposes (or measured). */
const downVsUp = (r: ReturnType<typeof tune>, k: "proposed" | "measured" = "proposed") =>
  (1 + r.axes.down[k]) / (1 + r.axes.up[k]) - 1;

describe("tune: small imbalances", () => {
  it("finds a 3 % downward weakness and proposes most of it", () => {
    // Player's downward flicks reach only 97 %: down needs +3.1 % relative to up.
    const r = tune([run("a", downWeak(0.97), NEUTRAL, 1), run("b", downWeak(0.97), NEUTRAL, 2)], NEUTRAL, { now: NOW });
    expect(r.ok).toBe(true);
    expect(downVsUp(r, "measured")).toBeGreaterThan(0.02);
    expect(downVsUp(r, "measured")).toBeLessThan(0.045);
    // Precise enough that most of it is applied (unlike v1's all-or-nothing gate).
    expect(r.axes.down.weight).toBeGreaterThan(0.75);
    expect(downVsUp(r)).toBeGreaterThan(0.018);
    expect(r.resolution).toBeLessThan(0.03);
  });

  it("proposes almost nothing for a balanced player", () => {
    for (let seed = 1; seed <= 6; seed++) {
      const r = tune([run("a", BALANCED, NEUTRAL, seed), run("b", BALANCED, NEUTRAL, seed + 100)], NEUTRAL, { now: NOW });
      for (const h of HALF_AXES) expect(Math.abs(r.axes[h].proposed)).toBeLessThan(0.012);
      expect(Math.abs(r.rotation.proposed)).toBeLessThan(0.6);
    }
  });

  it("keeps overall sensitivity (geometric mean of the four gains)", () => {
    const cur: Directional = { ...NEUTRAL, sensitivity: 1.4 };
    const r = tune([run("a", downWeak(0.95), cur, 3)], cur, { now: NOW });
    const gm = (d: Directional) => Math.pow(HALF_AXES.reduce((p, h) => p * gains(d)[h], 1), 0.25);
    expect(gm(r.proposed)).toBeCloseTo(gm(cur), 10);
  });

  it("reports resolution and how many more flicks ±1 % needs", () => {
    const r = tune([run("a", BALANCED, NEUTRAL, 5)], NEUTRAL, { now: NOW });
    expect(r.resolution).toBeGreaterThan(0.01);
    expect(r.flicksForOnePercent).toBeGreaterThan(0);
    const more = tune([1, 2, 3, 4, 5, 6, 7, 8].map((s) => run(`r${s}`, BALANCED, NEUTRAL, s)), NEUTRAL, { now: NOW });
    expect(more.resolution).toBeLessThan(r.resolution);
  });
});

describe("tune: pooling across settings", () => {
  it("counts what's already been corrected", () => {
    // Hand needs down +3.1 %. Run b was played with down already +2 % — and that's current.
    const partly: Directional = { ...NEUTRAL, yxRatio: 1.02, udRatio: 1 / 1.02 }; // down ×1.02, up ×1.00
    // One estimate varies by about ±1 % (SD), so average 6 independent sessions.
    const remaining: number[] = [], balance: number[] = [];
    for (let s = 0; s < 6; s++) {
      const runs = [run("a", downWeak(0.97), NEUTRAL, 300 + s), run("b", downWeak(0.97), partly, 400 + s)];
      const r = tune(runs, partly, { now: NOW, bootstrapIters: 100 });
      remaining.push(downVsUp(r, "measured"));
      const g = gains(r.proposed);
      balance.push(g.down / g.up);
    }
    const mean = (x: number[]) => x.reduce((p, q) => p + q, 0) / x.length;
    // Remaining down-vs-up change ≈ 1.031 / 1.02 − 1 ≈ +1.1 %.
    expect(mean(remaining)).toBeGreaterThan(0.0);
    expect(mean(remaining)).toBeLessThan(0.022);
    // The proposed settings' absolute down/up balance moves toward the hand's need (≈ 1.031).
    expect(mean(balance)).toBeGreaterThan(1.02);
    expect(mean(balance)).toBeLessThan(1.04);
  });

  it("iterating tune → apply → new run converges on the player's need", () => {
    const player = downWeak(0.96); // needs down/up ≈ 1.042
    let cur = NEUTRAL;
    const runs: TuningRun[] = [];
    for (let i = 0; i < 5; i++) {
      runs.push(run(`it${i}`, player, cur, 200 + i));
      cur = tune(runs, cur, { now: NOW }).proposed;
    }
    const g = gains(cur);
    expect(g.down / g.up).toBeGreaterThan(1.03);
    expect(g.down / g.up).toBeLessThan(1.055);
  });
});

describe("tune: data management", () => {
  it("recency weighting lets old data fade", () => {
    const old = run("old", downWeak(0.94), NEUTRAL, 21, 60);
    const fresh = run("new", BALANCED, NEUTRAL, 22, 0);
    const all = tune([old, fresh], NEUTRAL, { now: NOW });
    const recent = tune([old, fresh], NEUTRAL, { now: NOW, halfLifeDays: 7 });
    expect(downVsUp(all, "measured")).toBeGreaterThan(0.02);
    expect(Math.abs(downVsUp(recent, "measured"))).toBeLessThan(0.015);
    expect(recent.effectiveTrials).toBeLessThan(all.effectiveTrials);
  });

  it("ignores excluded runs", () => {
    const bad = { ...run("bad", downWeak(0.85), NEUTRAL, 31), included: false };
    const good = run("good", BALANCED, NEUTRAL, 32);
    const r = tune([bad, good], NEUTRAL, { now: NOW });
    expect(r.runsUsed).toBe(1);
    expect(Math.abs(downVsUp(r, "measured"))).toBeLessThan(0.02);
  });

  it("skips runs without recorded settings unless told they were neutral", () => {
    const unknown = run("u", BALANCED, null, 41);
    expect(tune([unknown], NEUTRAL, { now: NOW }).ok).toBe(false);
    expect(tune([unknown], NEUTRAL, { now: NOW, assumeNeutralUnknown: true }).ok).toBe(true);
  });

  it("needs enough flicks per direction", () => {
    const r = tune([run("tiny", BALANCED, NEUTRAL, 51, 0, 5)], NEUTRAL, { now: NOW });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/Not enough data/);
  });
});

describe("tune: robustness and limits", () => {
  it("a few wild flicks barely move the estimate", () => {
    const clean = run("c", downWeak(0.97), NEUTRAL, 61);
    const dirty: TuningRun = {
      ...clean,
      trials: clean.trials.map((t, i) => (i % 20 === 0 ? { ...t, primaryX: t.primaryX * 2.5, primaryY: t.primaryY * 2.5 } : t)),
    };
    const a = tune([clean], NEUTRAL, { now: NOW }), b = tune([dirty], NEUTRAL, { now: NOW });
    expect(Math.abs(downVsUp(a, "measured") - downVsUp(b, "measured"))).toBeLessThan(0.006);
  });

  it("caps a large imbalance at 5 % per apply", () => {
    const r = tune([run("a", downWeak(0.85), NEUTRAL, 71), run("b", downWeak(0.85), NEUTRAL, 72)], NEUTRAL, { now: NOW });
    expect(r.axes.down.measured).toBeGreaterThan(0.06);
    for (const h of HALF_AXES) expect(Math.abs(r.axes[h].proposed)).toBeLessThanOrEqual(0.05 + 0.02); // + renormalisation
    expect(downVsUp(r)).toBeLessThan(0.11);
  });

  it("corrects a systematic 2° curve with RawAccel's sign", () => {
    const curving: PlayerModel = { ...BALANCED, rotationDeg: 2 }; // flicks curve 2° counter-clockwise
    const r = tune([run("a", curving, NEUTRAL, 81), run("b", curving, NEUTRAL, 82)], NEUTRAL, { now: NOW });
    expect(r.rotation.measured).toBeCloseTo(-2, 0); // needs 2° clockwise on screen
    // RawAccel's positive rotation is clockwise on screen.
    expect(r.proposed.rotation).toBeGreaterThan(0.8);
    expect(r.proposed.rotation).toBeLessThan(2.5);
  });
});

describe("scaledProposal (correction scale)", () => {
  const r = tune([run("a", { ...downWeak(0.96), rotationDeg: 2 }, NEUTRAL, 501), run("b", { ...downWeak(0.96), rotationDeg: 2 }, NEUTRAL, 502)], NEUTRAL, { now: NOW });
  const gm = (d: Directional) => Math.pow(HALF_AXES.reduce((p, h) => p * gains(d)[h], 1), 0.25);

  it("×1 is the suggestion, ×0 changes nothing", () => {
    const one = scaledProposal(r, 1);
    for (const k of ["sensitivity", "lrRatio", "yxRatio", "udRatio", "rotation"] as const) {
      expect(one.settings[k]).toBeCloseTo(r.proposed[k], 10);
    }
    const zero = scaledProposal(r, 0);
    for (const h of HALF_AXES) expect(zero.change[h]).toBeCloseTo(0, 12);
    expect(zero.settings.rotation).toBeCloseTo(0, 12);
  });

  it("×2 doubles each change (in log space) and keeps overall sensitivity", () => {
    const one = scaledProposal(r, 1), two = scaledProposal(r, 2);
    for (const h of HALF_AXES) {
      expect(Math.log1p(two.change[h])).toBeCloseTo(2 * Math.log1p(one.change[h]), 8);
    }
    expect(two.rotationChange).toBeCloseTo(2 * one.rotationChange, 10);
    expect(gm(two.settings)).toBeCloseTo(gm(NEUTRAL), 10);
  });

  it("accepts fine values like 0.0001 and clamps the scale to 0–5", () => {
    const tiny = scaledProposal(r, 0.0001);
    expect(Math.abs(tiny.change.down)).toBeGreaterThan(0);
    expect(Math.abs(tiny.change.down)).toBeLessThan(1e-5);
    expect(scaledProposal(r, 9).change.down).toBeCloseTo(scaledProposal(r, 5).change.down, 12);
    expect(scaledProposal(r, -1).change.down).toBeCloseTo(0, 12);
  });

  it("goes past 5× only when unlocked", () => {
    const locked = scaledProposal(r, 10);
    const unlocked = scaledProposal(r, 10, UNLOCKED_SCALE_MAX);
    expect(locked.change.down).toBeCloseTo(scaledProposal(r, 5).change.down, 12);
    expect(Math.log1p(unlocked.change.down)).toBeCloseTo(10 * Math.log1p(scaledProposal(r, 1).change.down), 6);
    expect(scaledProposal(r, 999, UNLOCKED_SCALE_MAX).change.down).toBeCloseTo(scaledProposal(r, 50, UNLOCKED_SCALE_MAX).change.down, 12);
  });

  it("holds values at RawAccel's limits and says so", () => {
    const big = tune([run("x", downWeak(0.6), NEUTRAL, 511), run("y", downWeak(0.6), NEUTRAL, 512)], NEUTRAL, { now: NOW, maxStep: 0.5 });
    const p = scaledProposal(big, 5);
    expect(p.limited).toBe(true);
    for (const k of ["lrRatio", "yxRatio", "udRatio"] as const) {
      expect(p.settings[k]).toBeGreaterThanOrEqual(0.5);
      expect(p.settings[k]).toBeLessThanOrEqual(2);
    }
  });
});
