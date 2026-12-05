// Calibration tab → "Precision tuning": run manager (include / exclude /
// delete), recency and neutral-assumption options, the v2 tuner's suggestion
// (computed in a worker), apply-as-profile, and a before/after comparison.

import { invoke } from "@tauri-apps/api/core";
import type { Curve } from "../curve";
import { compareGroups } from "./compare";
import { settingsKey } from "./fit";
import { analyzeRuns, median } from "./metrics";
import type { RunData } from "./runner";
import { Directional, HALF_AXES, HalfAxis, NEUTRAL, TuningResult, TuningRun, directionalOf } from "./tuning";
import type { TuneRequest } from "./tuning.worker";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const AXIS_NAMES: Record<HalfAxis, string> = { right: "Right", left: "Left", up: "Up", down: "Down" };
const INCLUDE_KEY = "tuning-included";
const OPTIONS_KEY = "tuning-options";

interface Entry {
  name: string;
  data: RunData;
  /** Analysed flicks, computed once per run. */
  trials: ReturnType<typeof analyzeRuns>["trials"];
}

const entries = new Map<string, Entry>();
let included: Record<string, boolean> = {};
let active: Curve | null = null;
let lastResult: TuningResult | null = null;
let hooks: { startTest(): void };

// ---------- worker ----------
let worker: Worker | null = null;
let requestId = 0;
function getWorker(): Worker {
  worker ??= new Worker(new URL("./tuning.worker.ts", import.meta.url), { type: "module" });
  return worker;
}

// ---------- formatting ----------
const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
const signed = (v: number, digits = 2) => `${v >= 0 ? "+" : "−"}${Math.abs(v * 100).toFixed(digits)}%`;
const turn = (deg: number) => (Math.abs(deg) < 0.005 ? "0°" : `${Math.abs(deg).toFixed(2)}° ${deg > 0 ? "counter-clockwise" : "clockwise"}`);

function describeSettings(c: Curve | null | undefined): string {
  if (!c) return "Not recorded";
  return `Sens ${c.sensitivity.toFixed(3)} · Y/X ${c.yxRatio.toFixed(3)} · L/R ${c.lrRatio.toFixed(3)} · U/D ${c.udRatio.toFixed(3)}` +
    (c.rotation ? ` · rot ${c.rotation.toFixed(1)}°` : "");
}

const protocolLabel = (p: number | undefined) => ((p ?? 1) >= 2 ? "Fast, focused" : "None (older run)");
const measuredTrials = (r: RunData) => r.trials.filter((t) => !t.warmup);

// ---------- loading ----------
function loadIncluded() {
  try {
    included = JSON.parse(localStorage.getItem(INCLUDE_KEY) ?? "{}");
  } catch {
    included = {};
  }
}
const saveIncluded = () => localStorage.setItem(INCLUDE_KEY, JSON.stringify(included));

function loadOptions() {
  try {
    const o = JSON.parse(localStorage.getItem(OPTIONS_KEY) ?? "{}");
    $<HTMLSelectElement>("tu-halflife").value = o.halfLife ?? "";
    $<HTMLInputElement>("tu-assume").checked = !!o.assume;
  } catch {
    /* defaults */
  }
}
function saveOptions() {
  localStorage.setItem(OPTIONS_KEY, JSON.stringify({
    halfLife: $<HTMLSelectElement>("tu-halflife").value,
    assume: $<HTMLInputElement>("tu-assume").checked,
  }));
}

export async function refreshAnalysis() {
  let names: string[];
  try {
    names = await invoke<string[]>("list_calibration_runs");
  } catch (e) {
    $("an-verdict").textContent = `Could not list saved runs: ${e}`;
    return;
  }
  for (const n of [...entries.keys()]) if (!names.includes(n)) entries.delete(n);
  for (const n of names) {
    if (entries.has(n)) continue;
    try {
      const data = await invoke<RunData>("load_calibration_run", { name: n });
      if (data.version !== 2 || !measuredTrials(data).length) continue;
      entries.set(n, { name: n, data, trials: analyzeRuns([data]).trials });
    } catch {
      /* unreadable file: skip */
    }
  }
  try {
    active = (await invoke<{ curve: Curve | null }>("read_rawaccel_curve")).curve;
  } catch {
    active = null;
  }

  // Default selection: runs played under the newest test instructions.
  const newest = Math.max(1, ...[...entries.values()].map((e) => e.data.protocol ?? 1));
  for (const e of entries.values()) {
    if (!(e.name in included)) included[e.name] = (e.data.protocol ?? 1) === newest;
  }
  saveIncluded();
  renderRuns();
  compute();
  renderCompare();
}

// ---------- run manager ----------
function renderRuns() {
  const body = $("tu-runs");
  body.replaceChildren();
  const list = [...entries.values()].sort((a, b) => Date.parse(b.data.createdAt) - Date.parse(a.data.createdAt));
  if (!list.length) {
    body.innerHTML = `<tr><td colspan="8" class="hint">No saved runs yet. Run a Standard test (or a few) first.</td></tr>`;
    return;
  }
  for (const e of list) {
    const t = measuredTrials(e.data);
    const hits = t.filter((x) => x.outcome === "hit").length;
    const when = new Date(e.data.createdAt).toLocaleString();
    const tr = document.createElement("tr");
    const cells = [
      when,
      protocolLabel(e.data.protocol),
      describeSettings(e.data.rawaccel),
      String(t.length),
      pct(hits / t.length),
      `${median(t.map((x) => x.endErrorDeg)).toFixed(2)}°`,
    ];
    const useCell = document.createElement("td");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = !!included[e.name];
    box.setAttribute("aria-label", `Use run from ${when}`);
    box.addEventListener("change", () => {
      included[e.name] = box.checked;
      saveIncluded();
      compute();
    });
    useCell.append(box);
    tr.append(useCell);
    cells.forEach((text, i) => {
      const c = document.createElement(i === 0 ? "th" : "td");
      if (i === 0) c.setAttribute("scope", "row");
      c.textContent = text;
      tr.append(c);
    });
    const actions = document.createElement("td");
    const del = document.createElement("button");
    del.type = "button";
    del.textContent = "Delete";
    del.setAttribute("aria-label", `Delete run from ${when}`);
    del.addEventListener("click", async () => {
      if (!confirm(`Delete the run from ${when}? It's moved to a "deleted" folder and can be moved back.`)) return;
      try {
        await invoke("delete_calibration_run", { name: e.name });
        entries.delete(e.name);
        delete included[e.name];
        saveIncluded();
        renderRuns();
        compute();
        renderCompare();
      } catch (err) {
        $("an-verdict").textContent = `Couldn't delete: ${err}`;
      }
    });
    actions.append(del);
    tr.append(actions);
    body.append(tr);
  }
}

// ---------- tuning ----------
function currentDirectional(): Directional {
  return active ? directionalOf(active) : NEUTRAL;
}

function compute() {
  const runs: TuningRun[] = [...entries.values()].map((e) => ({
    id: e.name,
    createdAt: Date.parse(e.data.createdAt),
    degPerCount: e.data.degPerCount,
    settings: e.data.rawaccel ? directionalOf(e.data.rawaccel) : null,
    trials: e.trials,
    included: !!included[e.name],
  }));
  const halfLife = $<HTMLSelectElement>("tu-halflife").value;
  const req: TuneRequest = {
    id: ++requestId,
    runs,
    current: currentDirectional(),
    options: {
      now: Date.now(),
      halfLifeDays: halfLife ? Number(halfLife) : null,
      assumeNeutralUnknown: $<HTMLInputElement>("tu-assume").checked,
    },
  };
  $("an-verdict").textContent = "Calculating…";
  $("an-verdict").setAttribute("aria-busy", "true");
  const w = getWorker();
  w.onmessage = (ev: MessageEvent<{ id: number; result?: TuningResult; error?: string }>) => {
    if (ev.data.id !== requestId) return; // a newer request is on its way
    $("an-verdict").removeAttribute("aria-busy");
    if (ev.data.error || !ev.data.result) {
      $("an-verdict").textContent = `Couldn't calculate: ${ev.data.error}`;
      return;
    }
    renderResult(ev.data.result);
  };
  w.postMessage(req);
}

function renderResult(r: TuningResult) {
  lastResult = r;
  const unknown = [...entries.values()].filter((e) => included[e.name] && !e.data.rawaccel).length;
  let verdict = r.message;
  if (!r.ok && unknown && !$<HTMLInputElement>("tu-assume").checked) {
    verdict += ` ${unknown} selected run(s) have no recorded RawAccel settings — tick the box above if they were played on neutral settings.`;
  }
  $("an-verdict").textContent = r.ok ? `${verdict} (${r.runsUsed} runs, ${r.trials} flicks.)` : verdict;
  $("an-details").hidden = !r.ok;
  if (!r.ok) return;

  const body = $("an-k");
  body.replaceChildren();
  const row = (cells: string[]) => {
    const tr = document.createElement("tr");
    cells.forEach((text, i) => {
      const c = document.createElement(i === 0 ? "th" : "td");
      if (i === 0) c.setAttribute("scope", "row");
      c.textContent = text;
      tr.append(c);
    });
    body.append(tr);
  };
  for (const h of HALF_AXES) {
    const a = r.axes[h];
    row([AXIS_NAMES[h], signed(a.measured), `${signed(a.ci[0])} … ${signed(a.ci[1])}`, `${Math.round(a.weight * 100)}%`, signed(a.proposed)]);
  }
  const rot = r.rotation;
  row(["Rotation (turn needed)", turn(rot.measured), `${rot.ci[0].toFixed(2)}° … ${rot.ci[1].toFixed(2)}° (+ = counter-clockwise)`,
    `${Math.round(rot.weight * 100)}%`, turn(rot.proposed)]);

  $("tu-precision").textContent =
    `Precision: each direction is resolved to about ±${(r.resolution * 100).toFixed(1)}% (95%) from ` +
    `${r.trials} flicks${Math.round(r.effectiveTrials) < r.trials ? ` (${Math.round(r.effectiveTrials)} effective after recency weighting)` : ""}. ` +
    (r.flicksForOnePercent > 0
      ? `About ${r.flicksForOnePercent} more flicks (≈${Math.ceil(r.flicksForOnePercent / 80)} Standard runs) would reach ±1%.`
      : "That's within ±1%.");

  const change = Math.max(...HALF_AXES.map((h) => Math.abs(r.axes[h].proposed)));
  const anything = change >= 0.001 || Math.abs(rot.proposed) >= 0.05;
  $("an-apply").hidden = !anything;
  $("an-verify").hidden = true;
  $("an-apply-status").textContent = "";
  if (anything) renderApply(r);
}

function renderApply(r: TuningResult) {
  const c = r.current, p = r.proposed;
  const ch = (label: string, a: number, b: number, d = 4) => `${label} ${a.toFixed(d)} → ${b.toFixed(d)}`;
  $("an-new").textContent = [
    ch("Sensitivity", c.sensitivity, p.sensitivity),
    ch("Y/X", c.yxRatio, p.yxRatio),
    ch("L/R", c.lrRatio, p.lrRatio),
    ch("U/D", c.udRatio, p.udRatio),
    ch("Rotation", c.rotation, p.rotation, 2),
  ].join(" · ");
  const notes: string[] = [];
  if (!active) notes.push("Your current RawAccel settings couldn't be read, so this assumes neutral settings. Set the RawAccel folder in Setup to apply.");
  if (active && active.mode !== "noaccel") {
    notes.push("Your curve uses acceleration; the rebalance is applied on top of it, and the next run will show how it lands.");
  }
  if (HALF_AXES.some((h) => Math.abs(r.axes[h].measured) > 0.05) || Math.abs(r.rotation.measured) > 3) {
    notes.push("Part of the measured change is held back by the per-apply limit; another round will continue it.");
  }
  $("an-notes").replaceChildren(...notes.map((n) => Object.assign(document.createElement("li"), { textContent: n })));
  for (const id of ["an-save", "an-save-apply"]) $<HTMLButtonElement>(id).disabled = !active;
}

async function save(apply: boolean) {
  const status = $("an-apply-status");
  const name = $<HTMLInputElement>("an-name").value.trim();
  if (!active || !lastResult?.ok) return;
  if (!name) {
    status.textContent = "Enter a profile name.";
    return;
  }
  const p = lastResult.proposed;
  const curve: Curve = { ...active, sensitivity: p.sensitivity, yxRatio: p.yxRatio, lrRatio: p.lrRatio, udRatio: p.udRatio, rotation: p.rotation };
  const btns = [$<HTMLButtonElement>("an-save"), $<HTMLButtonElement>("an-save-apply")];
  btns.forEach((b) => (b.disabled = true));
  try {
    await invoke("save_profile", { profile: { name, curve, dpi: null, apps: [] } });
    document.dispatchEvent(new Event("profiles-changed"));
    if (apply) {
      status.textContent = "Saved. Applying… (the driver takes about a second)";
      await invoke("apply_curve", { curve });
      active = curve; // what the next run will record
      status.textContent = `Profile "${name}" saved and applied.`;
      $("an-verify").hidden = false;
      document.dispatchEvent(new Event("rawaccel-setup-changed")); // refresh the "settings recorded" line
    } else {
      status.textContent = `Profile "${name}" saved. Apply it from the Profiles tab when you're ready.`;
    }
  } catch (e) {
    status.textContent = `Not done: ${e}`;
  } finally {
    btns.forEach((b) => (b.disabled = !active));
  }
}

// ---------- before / after ----------
/** Compares the newest settings group with the one before it (included runs only). */
function renderCompare() {
  const groups = new Map<string, RunData[]>();
  for (const e of entries.values()) {
    if (!included[e.name] || !e.data.rawaccel) continue;
    const k = `p${e.data.protocol ?? 1}::${settingsKey(e.data.rawaccel)}`;
    groups.set(k, [...(groups.get(k) ?? []), e.data]);
  }
  const ordered = [...groups.values()].sort(
    (a, b) => Math.max(...a.map((r) => Date.parse(r.createdAt))) - Math.max(...b.map((r) => Date.parse(r.createdAt))),
  );
  const [before, after] = ordered.slice(-2);
  $("an-compare").hidden = !(before && after);
  if (!before || !after) return;
  const c = compareGroups(before, after);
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
    tr.append(
      Object.assign(document.createElement("th"), { scope: "row", textContent: label }),
      Object.assign(document.createElement("td"), { textContent: a }),
      Object.assign(document.createElement("td"), { textContent: b }),
    );
    body.append(tr);
  }
  const verdict = {
    better: "Precision clearly improved.",
    worse: "Precision clearly got worse — consider going back to your previous profile.",
    "no clear change": "No clear change in precision yet; more runs make this more certain.",
  }[c.precisionVerdict];
  $("an-compare-caption").textContent =
    `Before: ${describeSettings(before[0].rawaccel)}. After: ${describeSettings(after[0].rawaccel)}. ${verdict}`;
}

export function initAnalysis(h: { startTest(): void }) {
  hooks = h;
  loadIncluded();
  loadOptions();
  $("an-refresh").addEventListener("click", () => refreshAnalysis());
  $("tu-halflife").addEventListener("change", () => {
    saveOptions();
    compute();
  });
  $("tu-assume").addEventListener("change", () => {
    saveOptions();
    compute();
  });
  $("an-save").addEventListener("click", () => save(false));
  $("an-save-apply").addEventListener("click", () => save(true));
  $("an-verify-btn").addEventListener("click", () => hooks.startTest());

  // Loading and analysing runs is work; do it the first time the tab is shown.
  const panel = $("panel-calibrate");
  const obs = new MutationObserver(() => {
    if (!panel.hidden) {
      obs.disconnect();
      refreshAnalysis();
    }
  });
  obs.observe(panel, { attributes: true, attributeFilter: ["hidden"] });
}
