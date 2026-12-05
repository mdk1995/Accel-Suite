import { describe, expect, it } from "vitest";
import { stepShown, stepTarget } from "./live-speed";

/** Simulates a 240 Hz display chasing a target. */
function run(start: number, target: number, ms: number, frameMs = 1000 / 240) {
  const out: number[] = [];
  let v = start;
  const frames = Math.round(ms / frameMs); // exact frame count (no float drift)
  for (let i = 0; i < frames; i++) out.push((v = stepShown(v, target, frameMs)));
  return out;
}

describe("live speed animation", () => {
  it("rises fast (95% within ~75 ms) without overshooting", () => {
    const up = run(0, 40, 120);
    const at75 = up[Math.round(75 / (1000 / 240))];
    expect(at75).toBeGreaterThan(38);
    expect(Math.max(...up)).toBeLessThanOrEqual(40);
    for (let i = 1; i < up.length; i++) expect(up[i]).toBeGreaterThanOrEqual(up[i - 1]); // monotonic
  });

  it("falls back gently and smoothly (half in ~100 ms, gone in under a second)", () => {
    const down = run(40, 0, 1000);
    const at100 = down[Math.round(100 / (1000 / 240))];
    expect(at100).toBeGreaterThan(15);
    expect(at100).toBeLessThan(25);
    expect(down.at(-1)!).toBeLessThan(0.3);
    for (let i = 1; i < down.length; i++) expect(down[i]).toBeLessThanOrEqual(down[i - 1]);
  });

  it("is frame-rate independent (60 Hz and 240 Hz end in the same place)", () => {
    const theory = 40 * (1 - Math.exp(-50 / 25)); // rise time constant 25 ms
    expect(run(0, 40, 50, 1000 / 60).at(-1)!).toBeCloseTo(theory, 6);
    expect(run(0, 40, 50, 1000 / 240).at(-1)!).toBeCloseTo(theory, 6);
  });

  it("turns jittery 8 ms samples of a steady movement into a steady value", () => {
    // Steady 30 counts/ms, but each sample's measured speed wobbles ±20% (count rounding, timing).
    let target = 0, shown = 0;
    const seen: number[] = [];
    for (let i = 0; i < 300; i++) {
      const measured = 30 * (1 + 0.2 * Math.sin(i * 2.3));
      target = stepTarget(target, measured, 8);
      // Two display frames (240 Hz) per 8 ms sample.
      shown = stepShown(shown, target, 4);
      shown = stepShown(shown, target, 4);
      if (i > 100) seen.push(shown);
    }
    const lo = Math.min(...seen), hi = Math.max(...seen);
    expect(lo).toBeGreaterThan(27);
    expect(hi).toBeLessThan(33);
    // Frame-to-frame change stays small: no visible jumps.
    let worst = 0;
    for (let i = 1; i < seen.length; i++) worst = Math.max(worst, Math.abs(seen[i] - seen[i - 1]));
    expect(worst).toBeLessThan(1.5);
  });
});
