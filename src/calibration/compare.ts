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
