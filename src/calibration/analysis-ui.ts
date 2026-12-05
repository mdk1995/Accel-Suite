// Calibration tab → "Directional analysis": groups saved runs by the RawAccel
// settings they were recorded with, shows the fitted suggestion, saves/applies
// it as a profile, and compares before/after groups.

import { invoke } from "@tauri-apps/api/core";
import type { Curve } from "../curve";
import { compareGroups } from "./compare";
import { HALF_AXES, HalfAxis, combineWithCurrent, fitCorrections, settingsKey } from "./fit";
import { analyzeRuns } from "./metrics";
import type { RunData } from "./runner";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const DIR_NAMES: Record<number, string> = {
  0: "Right", 45: "Up-right", 90: "Up", 135: "Up-left",
  180: "Left", 225: "Down-left", 270: "Down", 315: "Down-right",
};
const AXIS_NAMES: Record<HalfAxis, string> = { right: "Right", left: "Left", up: "Up", down: "Down" };

interface Group {
  key: string;
  runs: RunData[];
  first: number; // ms timestamps
  last: number;
}

const cache = new Map<string, RunData>();
/** Profile curve ready to save, from the currently shown suggestion. */
let pending: Curve | null = null;
let groups: Group[] = [];
let hooks: { startQuickTest(): void };

const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
const mult = (v: number) => `×${v.toFixed(3)}`;

function measured(r: RunData) {
  return r.trials.filter((t) => !t.warmup).length;
}

function describeSettings(c: Curve | null | undefined): string {
  if (!c) return "Settings not recorded";
  return `Sens ${c.sensitivity.toFixed(3)} · Y/X ${c.yxRatio.toFixed(3)} · L/R ${c.lrRatio.toFixed(3)} · U/D ${c.udRatio.toFixed(3)}` +
    (c.rotation ? ` · rot ${c.rotation.toFixed(1)}°` : "");
}

export async function refreshAnalysis() {
  let names: string[];
  try {
    names = await invoke<string[]>("list_calibration_runs");
  } catch (e) {
    $("an-verdict").textContent = `Could not list saved runs: ${e}`;
    return;
  }
  for (const n of names) {
    if (cache.has(n)) continue;
    try {
      cache.set(n, await invoke<RunData>("load_calibration_run", { name: n }));
    } catch {
      /* unreadable file: skip */
    }
  }

  const byKey = new Map<string, RunData[]>();
  for (const r of cache.values()) {
    if (r.version !== 2 || measured(r) === 0) continue;
    // Same settings AND same instructions, or the runs aren't comparable.
    const k = `p${r.protocol ?? 1}::${settingsKey(r.rawaccel)}`;
    byKey.set(k, [...(byKey.get(k) ?? []), r]);
  }
  groups = [...byKey.entries()]
    .map(([key, runs]) => {
      const t = runs.map((r) => Date.parse(r.createdAt));
      return { key, runs, first: Math.min(...t), last: Math.max(...t) };
    })
    .sort((a, b) => a.first - b.first);

  const sel = $<HTMLSelectElement>("an-group");
  const prev = sel.value;
  sel.replaceChildren();
  for (const g of [...groups].reverse()) {
    const flicks = g.runs.reduce((s, r) => s + measured(r), 0);
    const date = new Date(g.last).toLocaleString();
    const proto = (g.runs[0].protocol ?? 1) < 2 ? " (before test instructions)" : "";
    sel.add(new Option(`${describeSettings(g.runs[0].rawaccel)}${proto} — ${g.runs.length} run(s), ${flicks} flicks, latest ${date}`, g.key));
  }
  if (groups.some((g) => g.key === prev)) sel.value = prev;
  if (!groups.length) {
    $("an-verdict").textContent = "No saved runs yet. Run a Standard test (or a few) first.";
    $("an-details").hidden = true;
    $("an-compare").hidden = true;
    return;
  }
  await render(sel.value);
}

async function render(key: string) {
  const idx = groups.findIndex((g) => g.key === key);
  const group = groups[idx];
  if (!group) return;

  pending = null;
  const analysis = analyzeRuns(group.runs);
  const fit = fitCorrections(analysis.trials);
  $("an-verdict").textContent = fit.ok ? `${fit.message} (${fit.n} flicks analysed.)` : fit.message;
  $("an-details").hidden = !fit.ok;

  // Multipliers table
  const kBody = $("an-k");
  kBody.replaceChildren();
  const row = (cells: string[], sig: boolean) => {
    const tr = document.createElement("tr");
    cells.forEach((text, i) => {
      const c = document.createElement(i === 0 ? "th" : "td");
      if (i === 0) c.setAttribute("scope", "row");
      if (i === 4 && sig) c.className = "sig";
      c.textContent = text;
      tr.append(c);
    });
    kBody.append(tr);
  };
  for (const h of HALF_AXES) {
    const e = fit.k[h];
    row([AXIS_NAMES[h], mult(e.value), `${mult(e.ci[0])} – ${mult(e.ci[1])}`, mult(e.applied),
      e.significant ? "Significant" : "Noise"], e.significant);
  }
  // Rotation in plain directions (the fitter's internal sign differs from RawAccel's).
  const r = fit.rotation;
  const turn = (v: number) => `${Math.abs(v).toFixed(2)}° ${v >= 0 ? "counter-clockwise" : "clockwise"}`;
  const signed = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(2)}°`;
  row(["Rotation (turn needed)", turn(r.value), `${signed(r.ci[0])} … ${signed(r.ci[1])} (+ = counter-clockwise)`,
    r.significant ? turn(r.applied) : "none", r.significant ? "Significant" : "Noise"], r.significant);

  // Predicted reach table
  const rBody = $("an-reach");
  rBody.replaceChildren();
  for (const d of Object.keys(fit.reachBefore).map(Number)) {
    const tr = document.createElement("tr");
    const th = document.createElement("th");
    th.scope = "row";
    th.textContent = DIR_NAMES[d];
    const a = document.createElement("td");
    a.textContent = pct(fit.reachBefore[d]);
    const b = document.createElement("td");
    b.textContent = pct(fit.reachAfter[d]);
    tr.append(th, a, b);
    rBody.append(tr);
  }
  const tr = document.createElement("tr");
  tr.innerHTML = `<th scope="row">Spread (best − worst)</th><td>${pct(fit.spreadBefore)}</td><td>${pct(fit.spreadAfter)}</td>`;
  rBody.append(tr);

  // Apply section: only when something is significant.
  const anyK = fit.ok && (fit.rotation.significant || HALF_AXES.some((h) => fit.k[h].significant));
  $("an-apply").hidden = !anyK;
  $("an-verify").hidden = true;
  $("an-apply-status").textContent = "";
  if (anyK) await prepareApply(group, fit);

  // Before/after: compare with the group recorded just before this one.
  const before = idx > 0 ? groups[idx - 1] : null;
  $("an-compare").hidden = !before;
  if (before) renderCompare(before, group);
}

async function prepareApply(group: Group, fit: ReturnType<typeof fitCorrections>) {
  const recorded = group.runs[0].rawaccel ?? null;
  const assumeWrap = $("an-assume-wrap");
  const assume = $<HTMLInputElement>("an-assume");
  assumeWrap.hidden = !!recorded;

  const update = async () => {
    let current: Curve | null = recorded;
    if (!current && assume.checked) {
      const res = await invoke<{ curve: Curve | null; message: string | null }>("read_rawaccel_curve");
      current = res.curve;
      if (!current) {
        $("an-new").textContent = res.message ?? "Could not read your current RawAccel settings.";
      }
    }
    const buttons = [$<HTMLButtonElement>("an-save"), $<HTMLButtonElement>("an-save-apply")];
    buttons.forEach((b) => (b.disabled = !current));
    $("an-notes").replaceChildren();
    if (!current) {
      if (!recorded && !assume.checked) {
        $("an-new").textContent = "Confirm the settings below to see the new values.";
      }
      return;
    }
    const { curve, notes } = combineWithCurrent(current, fit);
    const ch = (label: string, a: number, b: number) => `${label} ${a.toFixed(3)} → ${b.toFixed(3)}`;
    $("an-new").textContent = [
      ch("Sensitivity", current.sensitivity, curve.sensitivity),
      ch("Y/X", current.yxRatio, curve.yxRatio),
      ch("L/R", current.lrRatio, curve.lrRatio),
      ch("U/D", current.udRatio, curve.udRatio),
      `Rotation ${current.rotation.toFixed(1)}° → ${curve.rotation.toFixed(1)}°`,
    ].join(" · ");
    for (const n of notes) {
      const li = document.createElement("li");
      li.textContent = n;
      $("an-notes").append(li);
    }
    pending = curve;
  };
  assume.onchange = update;
  await update();
}

async function save(apply: boolean) {
  const status = $("an-apply-status");
  const name = $<HTMLInputElement>("an-name").value.trim();
  if (!pending) return;
  if (!name) {
    status.textContent = "Enter a profile name.";
    return;
  }
  const btns = [$<HTMLButtonElement>("an-save"), $<HTMLButtonElement>("an-save-apply")];
  btns.forEach((b) => (b.disabled = true));
  try {
    await invoke("save_profile", { profile: { name, curve: pending, dpi: null, apps: [] } });
    document.dispatchEvent(new Event("profiles-changed"));
    if (apply) {
      status.textContent = "Saved. Applying… (the driver takes about a second)";
      await invoke("apply_curve", { curve: pending });
      status.textContent = `Profile "${name}" saved and applied.`;
      $("an-verify").hidden = false;
    } else {
      status.textContent = `Profile "${name}" saved. Apply it from the Profiles tab when you're ready.`;
    }
  } catch (e) {
    status.textContent = `Not done: ${e}`;
  } finally {
    btns.forEach((b) => (b.disabled = false));
  }
}

function renderCompare(before: Group, after: Group) {
  const c = compareGroups(before.runs, after.runs);
  const body = $("an-compare-body");
  body.replaceChildren();
  const rows: [string, string, string][] = [
    ["Runs / flicks", `${c.before.runs} / ${c.before.flicks}`, `${c.after.runs} / ${c.after.flicks}`],
    ["Hit rate", pct(c.before.hitRate), pct(c.after.hitRate)],
    ["Median error", `${c.before.medianErrorDeg.toFixed(2)}° (${c.before.medianErrorCI.map((v) => v.toFixed(2)).join("–")})`,
      `${c.after.medianErrorDeg.toFixed(2)}° (${c.after.medianErrorCI.map((v) => v.toFixed(2)).join("–")})`],
    ["Median time", `${Math.round(c.before.medianShotMs)} ms`, `${Math.round(c.after.medianShotMs)} ms`],
    ["First-flick reach", pct(c.before.overallReach), pct(c.after.overallReach)],
    ["Direction spread", pct(c.before.spread), pct(c.after.spread)],
  ];
  for (const [label, a, b] of rows) {
    const tr = document.createElement("tr");
    const th = document.createElement("th");
    th.scope = "row";
    th.textContent = label;
    const ta = document.createElement("td");
    ta.textContent = a;
    const tb = document.createElement("td");
    tb.textContent = b;
    tr.append(th, ta, tb);
    body.append(tr);
  }
  const verdict = {
    better: "Precision clearly improved.",
    worse: "Precision clearly got worse — consider going back to your previous profile.",
    "no clear change": "No clear change in precision yet. A Quick test is small; another run makes this more certain.",
  }[c.precisionVerdict];
  $("an-compare-caption").textContent =
    `Before: ${describeSettings(before.runs[0].rawaccel)}. After: ${describeSettings(after.runs[0].rawaccel)}. ${verdict}`;
}

export function initAnalysis(h: { startQuickTest(): void }) {
  hooks = h;
  $("an-refresh").addEventListener("click", () => refreshAnalysis());
  $("an-group").addEventListener("change", (e) => render((e.target as HTMLSelectElement).value));
  $("an-save").addEventListener("click", () => save(false));
  $("an-save-apply").addEventListener("click", () => save(true));
  $("an-verify-btn").addEventListener("click", () => hooks.startQuickTest());

  // The analysis runs thousands of bootstrap fits; do it the first time the
  // Calibration tab is shown, not at app start.
  const panel = $("panel-calibrate");
  const obs = new MutationObserver(() => {
    if (!panel.hidden) {
      obs.disconnect();
      refreshAnalysis();
    }
  });
  obs.observe(panel, { attributes: true, attributeFilter: ["hidden"] });
}
