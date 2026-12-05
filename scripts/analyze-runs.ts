// Analyse saved calibration runs from the command line.
//   npm run analyze                 → every run in the app's calibration folder
//   npm run analyze -- a.json b.json → specific files
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { analyzeRuns, RunAnalysis } from "../src/calibration/metrics";
import { HALF_AXES, fitCorrections } from "../src/calibration/fit";
import { NEUTRAL, TuningRun, directionalOf, tune } from "../src/calibration/tuning";
import type { RunData } from "../src/calibration/runner";

const NAMES: Record<number, string> = {
  0: "Right", 45: "Up-right", 90: "Up", 135: "Up-left",
  180: "Left", 225: "Down-left", 270: "Down", 315: "Down-right",
};

function files(): string[] {
  const args = process.argv.slice(2);
  if (args.length) return args;
  const dir = join(process.env.APPDATA ?? "", "app.accelsuite.desktop", "calibration");
  return readdirSync(dir).filter((f) => /^run-\d+\.json$/.test(f)).sort().map((f) => join(dir, f));
}

const pct = (g: number) => `${(g * 100).toFixed(1)}%`;

function print(title: string, a: RunAnalysis) {
  console.log(`\n== ${title} ==`);
  console.log(`kept ${a.trials.length} flicks, excluded ${a.excluded.length}` +
    (a.excluded.length ? ` (${[...new Set(a.excluded.map((e) => e.reason))].join(", ")})` : ""));
  console.log(`overall first-flick reach: ${pct(a.overallGain)}`);
  console.log("direction    n  reach   (95% CI)         rel.   angle  (95% CI)        react  flick  corr");
  for (const d of a.byDirection) {
    const rel = d.gain / a.overallGain;
    console.log(
      `${NAMES[d.directionDeg].padEnd(11)} ${String(d.n).padStart(2)}  ${pct(d.gain).padStart(6)}  ` +
      `(${pct(d.gainCI[0])}–${pct(d.gainCI[1])})`.padEnd(17) +
      `${rel >= 1 ? "+" : ""}${((rel - 1) * 100).toFixed(1)}%`.padStart(6) + "  " +
      `${d.angleDeg >= 0 ? "+" : ""}${d.angleDeg.toFixed(1)}°`.padStart(6) + "  " +
      `(${d.angleCI[0].toFixed(1)}…${d.angleCI[1].toFixed(1)})`.padEnd(14) +
      `${Math.round(d.reactionMs)}ms`.padStart(6) + `${Math.round(d.primaryMs)}ms`.padStart(7) +
      d.corrections.toFixed(2).padStart(6),
    );
  }
}

const runs: { name: string; run: RunData }[] = [];
for (const f of files()) {
  const run = JSON.parse(readFileSync(f, "utf8")) as RunData;
  const name = f.split(/[\\/]/).pop()!;
  if (run.version !== 2) {
    console.log(`skipping ${name}: format v${run.version} (from before the one-shot test)`);
    continue;
  }
  runs.push({ name, run });
}
function printFit(a: RunAnalysis) {
  const f = fitCorrections(a.trials);
  console.log(`\n-- Suggested correction (${f.n} flicks) --`);
  console.log(f.message);
  if (!f.ok) return;
  const sig = (s: boolean) => (s ? "SIGNIFICANT" : "noise");
  console.log("            measured  (99% range)          applied   verdict");
  for (const h of HALF_AXES) {
    const e = f.k[h];
    console.log(
      `${h.padEnd(10)}  ×${e.value.toFixed(3)}  (${e.ci[0].toFixed(3)}–${e.ci[1].toFixed(3)})`.padEnd(42) +
      `×${e.applied.toFixed(3)}   ${sig(e.significant)}`,
    );
  }
  const r = f.rotation;
  console.log(
    `rotation    ${r.value >= 0 ? "+" : ""}${r.value.toFixed(2)}°  (${r.ci[0].toFixed(2)}…${r.ci[1].toFixed(2)})`.padEnd(42) +
    `${r.applied.toFixed(2)}°   ${sig(r.significant)}`,
  );
  console.log("\npredicted first-flick reach per direction (before → after):");
  for (const d of Object.keys(f.reachBefore).map(Number)) {
    console.log(`  ${NAMES[d].padEnd(11)} ${pct(f.reachBefore[d]).padStart(6)} → ${pct(f.reachAfter[d]).padStart(6)}`);
  }
  console.log(`spread (best − worst direction): ${pct(f.spreadBefore)} → ${pct(f.spreadAfter)}`);
}

for (const { name, run } of runs) print(`${name} (protocol ${run.protocol ?? 1})`, analyzeRuns([run]));

// Only runs played under the same instructions are combined; use the newest protocol.
const latest = Math.max(...runs.map((r) => r.run.protocol ?? 1));
const same = runs.filter((r) => (r.run.protocol ?? 1) === latest);
const combined = analyzeRuns(same.map((r) => r.run));
if (same.length > 1) print(`${same.length} runs under protocol ${latest} combined`, combined);
printFit(combined);

// ---------- Precision tuning (fit v2) ----------
// Runs without recorded settings are assumed neutral (true for runs made before
// RawAccel was set up in the app); pass --no-assume to skip them instead.
const assume = !process.argv.includes("--no-assume");
const tuningRuns: TuningRun[] = same.map(({ name, run }) => ({
  id: name,
  createdAt: Date.parse(run.createdAt),
  degPerCount: run.degPerCount,
  settings: run.rawaccel ? directionalOf(run.rawaccel) : null,
  trials: analyzeRuns([run]).trials,
  included: true,
}));
const latestRun = same[same.length - 1]?.run;
const current = latestRun?.rawaccel ? directionalOf(latestRun.rawaccel) : NEUTRAL;
const t = tune(tuningRuns, current, { now: Date.now(), assumeNeutralUnknown: assume });
const sgn = (v: number) => `${v >= 0 ? "+" : ""}${(v * 100).toFixed(2)}%`;
console.log(`\n-- Precision tuning v2 (${t.runsUsed} runs, ${t.trials} flicks) --`);
console.log(t.message);
if (t.ok) {
  console.log("            measured   95% range              applied share   proposed");
  for (const h of HALF_AXES) {
    const a = t.axes[h];
    console.log(`${h.padEnd(10)}  ${sgn(a.measured).padStart(7)}   (${sgn(a.ci[0])} … ${sgn(a.ci[1])})`.padEnd(48) +
      `${(a.weight * 100).toFixed(0).padStart(4)}%        ${sgn(a.proposed)}`);
  }
  const r = t.rotation;
  console.log(`rotation    ${r.measured.toFixed(2)}°  (${r.ci[0].toFixed(2)}° … ${r.ci[1].toFixed(2)}°)`.padEnd(48) +
    `${(r.weight * 100).toFixed(0).padStart(4)}%        ${r.proposed.toFixed(2)}° (CCW +)`);
  console.log(`resolution: ±${(t.resolution * 100).toFixed(2)}% · effective flicks ${Math.round(t.effectiveTrials)} · ` +
    `about ${t.flicksForOnePercent} more flicks for ±1%`);
  const p = t.proposed;
  console.log(`proposed RawAccel: sens ${p.sensitivity.toFixed(4)}, Y/X ${p.yxRatio.toFixed(4)}, L/R ${p.lrRatio.toFixed(4)}, ` +
    `U/D ${p.udRatio.toFixed(4)}, rotation ${p.rotation.toFixed(2)}°`);
}
