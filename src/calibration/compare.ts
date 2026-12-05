// Before/after comparison between two groups of runs (e.g. old settings vs
// settings applied from a suggestion). Pure functions.

import { analyzeRuns, bootstrapMedianCI, median } from "./metrics";
import type { RunData } from "./runner";

export interface GroupSummary {
  runs: number;
  flicks: number;
  hitRate: number;
  /** Median distance from target centre at the shot, degrees. */
  medianErrorDeg: number;
  medianErrorCI: [number, number];
  medianShotMs: number;
  /** Median first-flick reach over all directions. */
  overallReach: number;
  /** Best − worst direction's median first-flick reach. */
  spread: number;
}

export function summarizeGroup(runs: RunData[]): GroupSummary {
  const trials = runs.flatMap((r) => r.trials.filter((t) => !t.warmup));
  const shots = trials.filter((t) => t.outcome !== "timeout" && t.shotMs != null);
  const errors = trials.map((t) => t.endErrorDeg);
  const a = analyzeRuns(runs);
  const reaches = a.byDirection.map((d) => d.gain);
  return {
    runs: runs.length,
    flicks: trials.length,
    hitRate: trials.length ? trials.filter((t) => t.outcome === "hit").length / trials.length : NaN,
    medianErrorDeg: errors.length ? median(errors) : NaN,
    medianErrorCI: bootstrapMedianCI(errors, 2000, 17),
    medianShotMs: shots.length ? median(shots.map((t) => t.shotMs!)) : NaN,
    overallReach: a.overallGain,
    spread: reaches.length ? Math.max(...reaches) - Math.min(...reaches) : NaN,
  };
}

export interface Comparison {
  before: GroupSummary;
  after: GroupSummary;
  /** Precision clearly changed: the median-error ranges don't overlap. */
  precisionVerdict: "better" | "worse" | "no clear change";
}

export function compareGroups(before: RunData[], after: RunData[]): Comparison {
  const b = summarizeGroup(before);
  const a = summarizeGroup(after);
  let precisionVerdict: Comparison["precisionVerdict"] = "no clear change";
  if (a.medianErrorCI[1] < b.medianErrorCI[0]) precisionVerdict = "better";
  else if (a.medianErrorCI[0] > b.medianErrorCI[1]) precisionVerdict = "worse";
  return { before: b, after: a, precisionVerdict };
}

// ---------- this run vs the previous one ----------

export type Better = "better" | "worse" | "same";

export interface DeltaRow {
  label: string;
  prev: string;
  cur: string;
  /** Signed change, formatted ("+4.0 pts", "−0.12°"). */
  change: string;
  /** Whether the change is an improvement (null for settings, which have no direction). */
  verdict: Better | null;
}

export interface RunDelta {
  metrics: DeltaRow[];
  settings: DeltaRow[];
  /** False when either run has no recorded RawAccel settings. */
  settingsKnown: boolean;
}

const MINUS = "\u2212";
const sign = (v: number, digits: number, unit = "") =>
  `${v > 0 ? "+" : v < 0 ? MINUS : ""}${Math.abs(v).toFixed(digits)}${unit}`;

/** Threshold below which a change counts as "same" (avoids "better by 0.00"). */
function judge(delta: number, eps: number, higherIsBetter: boolean): Better {
  if (Math.abs(delta) < eps) return "same";
  return delta > 0 === higherIsBetter ? "better" : "worse";
}

/**
 * Compares a finished run with the previous one: accuracy (hit rate),
 * precision (median distance from the target centre), speed, first-flick
 * reach and direction spread, plus what changed in the RawAccel settings.
 */
export function runDelta(prev: RunData, cur: RunData, assumeNeutral = false): RunDelta {
  const p = summarizeGroup([prev]), c = summarizeGroup([cur]);
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const metrics: DeltaRow[] = [
    {
      label: "Accuracy (hit rate)",
      prev: pct(p.hitRate), cur: pct(c.hitRate),
      change: sign((c.hitRate - p.hitRate) * 100, 1, " pts"),
      verdict: judge(c.hitRate - p.hitRate, 0.005, true),
    },
    {
      label: "Precision (median distance from centre)",
      prev: `${p.medianErrorDeg.toFixed(2)}°`, cur: `${c.medianErrorDeg.toFixed(2)}°`,
      change: sign(c.medianErrorDeg - p.medianErrorDeg, 2, "°"),
      verdict: judge(c.medianErrorDeg - p.medianErrorDeg, 0.005, false),
    },
    {
      label: "Median time to shot",
      prev: `${Math.round(p.medianShotMs)} ms`, cur: `${Math.round(c.medianShotMs)} ms`,
      change: sign(c.medianShotMs - p.medianShotMs, 0, " ms"),
      verdict: judge(c.medianShotMs - p.medianShotMs, 1, false),
    },
    {
      // Closer to 100% is better, whichever side it's on.
      label: "First-flick reach",
      prev: pct(p.overallReach), cur: pct(c.overallReach),
      change: sign((c.overallReach - p.overallReach) * 100, 1, " pts"),
      verdict: judge(Math.abs(p.overallReach - 1) - Math.abs(c.overallReach - 1), 0.002, true),
    },
    {
      label: "Direction spread (best minus worst)",
      prev: pct(p.spread), cur: pct(c.spread),
      change: sign((c.spread - p.spread) * 100, 1, " pts"),
      verdict: judge(c.spread - p.spread, 0.002, false),
    },
  ];

  // Runs from before settings were recorded count as neutral if the user said so.
  const neutral = { sensitivity: 1, yxRatio: 1, lrRatio: 1, udRatio: 1, rotation: 0 };
  const a = prev.rawaccel ?? (assumeNeutral ? neutral : null);
  const b = cur.rawaccel ?? (assumeNeutral ? neutral : null);
  const settingsKnown = !!a && !!b;
  const settings: DeltaRow[] = [];
  if (a && b) {
    const ratio = (label: string, x: number, y: number) =>
      settings.push({ label, prev: x.toFixed(4), cur: y.toFixed(4), change: sign((y / x - 1) * 100, 2, "%"), verdict: null });
    ratio("Sensitivity", a.sensitivity, b.sensitivity);
    ratio("Y/X ratio", a.yxRatio, b.yxRatio);
    ratio("L/R ratio", a.lrRatio, b.lrRatio);
    ratio("U/D ratio", a.udRatio, b.udRatio);
    settings.push({
      label: "Rotation", prev: `${a.rotation.toFixed(2)}°`, cur: `${b.rotation.toFixed(2)}°`,
      change: sign(b.rotation - a.rotation, 2, "°"), verdict: null,
    });
  }
  return { metrics, settings, settingsKnown };
}

/** The newest earlier run played under the same test instructions, if any. */
export function previousRun(cur: RunData, others: RunData[]): RunData | null {
  const t = Date.parse(cur.createdAt);
  const proto = cur.protocol ?? 1;
  return (
    others
      .filter((r) => r.version === 2 && (r.protocol ?? 1) === proto && Date.parse(r.createdAt) < t)
      .filter((r) => r.trials.some((x) => !x.warmup))
      .sort((x, y) => Date.parse(y.createdAt) - Date.parse(x.createdAt))[0] ?? null
  );
}
