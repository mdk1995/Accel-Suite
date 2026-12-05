import { describe, expect, it } from "vitest";
import { DEFAULT_CURVE } from "../curve";
import { DEFAULT_SETTINGS } from "./config";
import { previousRun, runDelta } from "./compare";
import type { RunData, TrialRecord } from "./runner";

/** A run whose shots land `errors[i]` degrees from centre (hit if within 1.6°). */
function run(errors: number[], createdAt: string, extra: Partial<RunData> = {}): RunData {
  const trials: TrialRecord[] = errors.map((e, i) => ({
    index: i, warmup: false, directionDeg: (i % 8) * 45, distanceDeg: 15,
    start: { yaw: 0, pitch: 0 }, target: { yaw: 15, pitch: 0 }, samples: [],
    outcome: e < 1.6 ? "hit" : "miss", shotMs: 500 - i % 3, end: { yaw: 15, pitch: 0 },
    endErrorDeg: e, alongDeg: 0, acrossDeg: 0, closestErrorDeg: e, closestMs: 400, ignoredClicks: 0,
  }));
  return {
    version: 2, createdAt, seed: 1, settings: DEFAULT_SETTINGS, degPerCount: 0.03, cmPer360: 40,
    targetRadiusDeg: 1.6, trialTimeoutMs: 1500, aborted: false, fps: [], trials, protocol: 2, ...extra,
  };
}

const many = (m: number, n = 80) => Array.from({ length: n }, (_, i) => m + ((i % 9) - 4) * 0.1);

describe("runDelta", () => {
  it("reports accuracy and precision with signs and better/worse in words", () => {
    // Previous: errors around 1.6° (about half hits). Now: around 1.2° (more hits, closer to centre).
    const d = runDelta(run(many(1.6), "2026-12-05T10:00:00Z"), run(many(1.2), "2026-12-05T11:00:00Z"));
    const acc = d.metrics.find((m) => m.label.startsWith("Accuracy"))!;
    const prec = d.metrics.find((m) => m.label.startsWith("Precision"))!;
    expect(acc.change.startsWith("+")).toBe(true);
    expect(acc.verdict).toBe("better");
    expect(prec.change).toBe("−0.40°");
    expect(prec.verdict).toBe("better");
  });

  it("calls a worse run worse, and an identical one the same", () => {
    const worse = runDelta(run(many(1.0), "2026-12-05T10:00:00Z"), run(many(1.5), "2026-12-05T11:00:00Z"));
    expect(worse.metrics.find((m) => m.label.startsWith("Precision"))!.verdict).toBe("worse");
    const same = runDelta(run(many(1.0), "2026-12-05T10:00:00Z"), run(many(1.0), "2026-12-05T11:00:00Z"));
    expect(same.metrics.find((m) => m.label.startsWith("Precision"))!.verdict).toBe("same");
    expect(same.metrics.find((m) => m.label.startsWith("Precision"))!.change).toBe("0.00°");
  });

  it("lists what changed in the RawAccel settings between the runs", () => {
    const a = run(many(1), "2026-12-05T10:00:00Z", { rawaccel: { ...DEFAULT_CURVE } });
    const b = run(many(1), "2026-12-05T11:00:00Z", { rawaccel: { ...DEFAULT_CURVE, udRatio: 0.97, rotation: 0.5 } });
    const d = runDelta(a, b);
    expect(d.settingsKnown).toBe(true);
    expect(d.settings.find((s) => s.label === "U/D ratio")!.change).toBe("−3.00%");
    expect(d.settings.find((s) => s.label === "Rotation")!.change).toBe("+0.50°");
    expect(d.settings.find((s) => s.label === "Sensitivity")!.change).toBe("0.00%");
  });

  it("says when settings weren't recorded", () => {
    const d = runDelta(run(many(1), "2026-12-05T10:00:00Z"), run(many(1), "2026-12-05T11:00:00Z"));
    expect(d.settingsKnown).toBe(false);
    expect(d.settings).toHaveLength(0);
  });

  it("treats unrecorded settings as neutral when told to", () => {
    const old = run(many(1), "2026-12-05T10:00:00Z"); // no settings recorded
    const tuned = run(many(1), "2026-12-05T11:00:00Z", { rawaccel: { ...DEFAULT_CURVE, udRatio: 0.95 } });
    expect(runDelta(old, tuned).settingsKnown).toBe(false);
    const d = runDelta(old, tuned, true);
    expect(d.settingsKnown).toBe(true);
    expect(d.settings.find((s) => s.label === "U/D ratio")!.change).toBe("−5.00%");
  });
});

describe("previousRun", () => {
  it("picks the newest earlier run with the same test instructions", () => {
    const cur = run(many(1), "2026-12-05T12:00:00Z");
    const older = run(many(1), "2026-12-05T09:00:00Z");
    const newestEarlier = run(many(1), "2026-12-05T11:00:00Z");
    const later = run(many(1), "2026-12-05T13:00:00Z");
    const otherProtocol = run(many(1), "2026-12-05T11:30:00Z", { protocol: 1 });
    const empty = run([], "2026-12-05T11:45:00Z");
    expect(previousRun(cur, [older, later, newestEarlier, otherProtocol, empty])).toBe(newestEarlier);
    expect(previousRun(older, [cur, later])).toBeNull();
  });
});
