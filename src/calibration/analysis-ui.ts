// Calibration tab → "Precision tuning": run manager (include / exclude /
// delete), recency and neutral-assumption options, the v2 tuner's suggestion
// (computed in a worker), apply-as-profile, and a before/after comparison.

import { invoke } from "@tauri-apps/api/core";
import type { Curve } from "../curve";
import { compareGroups } from "./compare";
import { settingsKey } from "./fit";
import { analyzeRuns, median } from "./metrics";
import type { RunData } from "./runner";
import {
  Directional, HALF_AXES, HalfAxis, NEUTRAL, SCALE_RANGE, ScaledProposal, TuningResult, TuningRun, UNLOCKED_SCALE_MAX,
  directionalOf, scaledProposal,
} from "./tuning";
import type { TuneRequest, TuneResponse } from "./tuning.worker";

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
  return `Sens ${c.sensitivity.toFixed(3)}, Y/X ${c.yxRatio.toFixed(3)}, L/R ${c.lrRatio.toFixed(3)}, U/D ${c.udRatio.toFixed(3)}` +
    (c.rotation ? `, rotation ${c.rotation.toFixed(1)}°` : "");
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

const SCALE_KEY = "tuning-scale";
let scale = 1;
/** In separate mode: which run's result is shown in the details. */
let shownRunId: string | null = null;
let shownLabel = "";

const mode = () =>
  (document.querySelector<HTMLInputElement>('input[name="tu-mode"]:checked')?.value ?? "combined") as "combined" | "separate";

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
    separate: mode() === "separate",
  };
  $("an-verdict").textContent = "Calculating…";
  $("an-verdict").setAttribute("aria-busy", "true");
  const w = getWorker();
  w.onmessage = (ev: MessageEvent<TuneResponse>) => {
    if (ev.data.id !== requestId) return; // a newer request is on its way
    $("an-verdict").removeAttribute("aria-busy");
    if (ev.data.error) {
      $("an-verdict").textContent = `Couldn't calculate: ${ev.data.error}`;
      return;
    }
    if (ev.data.perRun) renderPerRun(ev.data.perRun);
    else if (ev.data.result) {
      $("tu-sep-wrap").hidden = true;
      renderResult(ev.data.result, "");
    }
  };
  w.postMessage(req);
}

/** Separate mode: one row per run; "Show" puts that run's result in the details. */
function renderPerRun(list: NonNullable<TuneResponse["perRun"]>) {
  $("tu-sep-wrap").hidden = false;
  const body = $("tu-sep");
  body.replaceChildren();
  if (!list.length) {
    body.innerHTML = `<tr><td colspan="5" class="hint">No runs ticked.</td></tr>`;
    $("an-verdict").textContent = "Tick one or more runs above.";
    $("an-details").hidden = true;
    return;
  }
  const label = (t: number) => new Date(t).toLocaleString();
  for (const { runId, createdAt, result } of list) {
    const tr = document.createElement("tr");
    const largest = result.ok ? Math.max(...HALF_AXES.map((h) => Math.abs(result.axes[h].proposed))) : NaN;
    const cells = [
      label(createdAt),
      String(result.trials),
      result.ok ? signedAbs(largest) : "Not enough flicks",
      result.ok ? `±${(result.resolution * 100).toFixed(1)}%` : "None",
    ];
    cells.forEach((text, i) => {
      const c = document.createElement(i === 0 ? "th" : "td");
      if (i === 0) c.setAttribute("scope", "row");
      c.textContent = text;
      tr.append(c);
    });
    const td = document.createElement("td");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "Show";
    btn.disabled = !result.ok;
    btn.setAttribute("aria-label", `Show the run from ${label(createdAt)}`);
    btn.addEventListener("click", () => {
      shownRunId = runId;
      renderResult(result, `Run from ${label(createdAt)}: `);
      $("an-details").scrollIntoView({ block: "nearest" });
    });
    td.append(btn);
    tr.append(td);
    if (runId === shownRunId) tr.classList.add("pe-row-sel");
    body.append(tr);
  }
  const pick = list.find((x) => x.runId === shownRunId && x.result.ok) ?? list.find((x) => x.result.ok) ?? list[0];
  shownRunId = pick.runId;
  renderResult(pick.result, `Run from ${label(pick.createdAt)}: `);
}

const signedAbs = (v: number) => `${(v * 100).toFixed(2)}%`;

function renderResult(r: TuningResult, label: string) {
  lastResult = r;
  shownLabel = label;
  const unknown = [...entries.values()].filter((e) => included[e.name] && !e.data.rawaccel).length;
  let verdict = r.message;
  if (!r.ok && unknown && !$<HTMLInputElement>("tu-assume").checked) {
    verdict += ` ${unknown} selected run(s) have no recorded RawAccel settings. Tick the box above if they were played on neutral settings.`;
  }
  $("an-verdict").textContent = label + (r.ok ? `${verdict} (${r.runsUsed} run${r.runsUsed === 1 ? "" : "s"}, ${r.trials} flicks.)` : verdict);
  $("an-details").hidden = !r.ok;
  if (!r.ok) return;

  const sp = scaledProposal(r, scale, maxScale());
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
    row([AXIS_NAMES[h], signed(a.measured), `${signed(a.ci[0])} to ${signed(a.ci[1])}`, `${Math.round(a.weight * 100)}%`,
      signed(a.proposed), signed(sp.change[h], 4)]);
  }
  const rot = r.rotation;
  row(["Rotation (turn needed)", turn(rot.measured), `${rot.ci[0].toFixed(2)}° to ${rot.ci[1].toFixed(2)}° (positive is counter-clockwise)`,
    `${Math.round(rot.weight * 100)}%`, turn(rot.proposed), turn(sp.rotationChange)]);

  $("tu-precision").textContent =
    `Precision: each direction is resolved to about ±${(r.resolution * 100).toFixed(1)}% (95%) from ` +
    `${r.trials} flicks${Math.round(r.effectiveTrials) < r.trials ? ` (${Math.round(r.effectiveTrials)} effective after recency weighting)` : ""}. ` +
    (r.flicksForOnePercent > 0
      ? `About ${r.flicksForOnePercent} more flicks (≈${Math.ceil(r.flicksForOnePercent / 80)} Standard runs) would reach ±1%.`
      : "That's within ±1%.");

  const anything = scale > 0 && (HALF_AXES.some((h) => Math.abs(sp.change[h]) > 0) || Math.abs(sp.rotationChange) > 0);
  $("an-apply").hidden = !anything;
  $("an-verify").hidden = true;
  $("an-apply-status").textContent = "";
  if (anything) renderApply(r, sp);
}

function renderApply(r: TuningResult, sp: ScaledProposal) {
  const c = r.current, p = sp.settings;
  const sgn = (v: number, digits: number, unit: string) =>
    `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(digits)}${unit}`;
  // Each line shows the change too: percent for multipliers, degrees for rotation.
  const ch = (label: string, a: number, b: number) => `${label} ${a.toFixed(6)} → ${b.toFixed(6)} (${sgn((b / a - 1) * 100, 4, "%")})`;
  $("an-new").textContent = [
    ch("Sensitivity", c.sensitivity, p.sensitivity),
    ch("Y/X", c.yxRatio, p.yxRatio),
    ch("L/R", c.lrRatio, p.lrRatio),
    ch("U/D", c.udRatio, p.udRatio),
    `Rotation ${c.rotation.toFixed(3)}° → ${p.rotation.toFixed(3)}° (${sgn(p.rotation - c.rotation, 3, "°")})`,
  ].join("; ");
  const notes: string[] = [];
  if (scale !== 1) notes.push(`Scaled to ${scale}× the suggested correction.`);
  if (sp.limited) notes.push("Some values reached RawAccel's limits (ratios 0.5 to 2, rotation ±45°) and were held there.");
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

const UNLOCK_KEY = "tuning-scale-unlocked";
let unlocked = false;
/** Highest scale allowed right now: 5×, or 50× when unlocked. */
const maxScale = () => (unlocked ? UNLOCKED_SCALE_MAX : SCALE_RANGE[1]);

/** Scale controls: slider (0.1 steps) and an exact number box, kept in sync. */
function initScale() {
  const range = $<HTMLInputElement>("tu-scale-range");
  const num = $<HTMLInputElement>("tu-scale");
  const unlock = $<HTMLInputElement>("tu-scale-unlock");
  unlocked = localStorage.getItem(UNLOCK_KEY) === "1";
  unlock.checked = unlocked;
  const applyLimits = () => {
    range.max = num.max = String(maxScale());
  };
  applyLimits();
  const stored = Number(localStorage.getItem(SCALE_KEY) ?? "1");
  scale = Number.isFinite(stored) ? Math.min(maxScale(), Math.max(SCALE_RANGE[0], stored)) : 1;
  range.value = num.value = String(scale);
  const set = (v: number, from: HTMLInputElement | null) => {
    if (!Number.isFinite(v)) return;
    scale = Math.min(maxScale(), Math.max(SCALE_RANGE[0], v));
    localStorage.setItem(SCALE_KEY, String(scale));
    if (from !== range) range.value = String(scale);
    if (from !== num) num.value = String(scale);
    if (lastResult?.ok) renderResult(lastResult, shownLabel);
  };
  unlock.addEventListener("change", () => {
    unlocked = unlock.checked;
    localStorage.setItem(UNLOCK_KEY, unlocked ? "1" : "0");
    applyLimits();
    set(scale, null); // locking again brings the scale back to 5× or less
  });
  range.addEventListener("input", () => set(Number(range.value), range));
  num.addEventListener("input", () => {
    if (num.value.trim() !== "" && num.checkValidity()) set(Number(num.value), num);
  });
  num.addEventListener("change", () => {
    set(Number(num.value), num);
    num.value = String(scale); // show the clamped value
  });
}

async function save(apply: boolean) {
  const status = $("an-apply-status");
  const name = $<HTMLInputElement>("an-name").value.trim();
  if (!active || !lastResult?.ok) return;
  if (!name) {
    status.textContent = "Enter a profile name.";
    return;
  }
  const p = scaledProposal(lastResult, scale, maxScale()).settings;
  const curve: Curve = { ...active, sensitivity: p.sensitivity, yxRatio: p.yxRatio, lrRatio: p.lrRatio, udRatio: p.udRatio, rotation: p.rotation };
  const btns = [$<HTMLButtonElement>("an-save"), $<HTMLButtonElement>("an-save-apply")];
  btns.forEach((b) => (b.disabled = true));
  try {
    await invoke("save_profile", { profile: { name, curve, dpi: null, apps: [] } });
    document.dispatchEvent(new Event("profiles-changed"));
    if (apply) {
      status.textContent = "Saved. Applying… (the driver takes about a second)";
      await invoke("apply_curve", { curve });
      document.dispatchEvent(new Event("rawaccel-applied"));
      active = curve; // what the next run will record
      status.textContent = `Profile "${name}" saved and applied.`;
      $("an-verify").hidden = false;
      document.dispatchEvent(new Event("rawaccel-setup-changed")); // refresh the "settings recorded" line
    } else {
      status.textContent = `Profile "${name}" saved. Apply it from the Curve tab's Profiles list when you're ready.`;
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
    ["Median error", `${c.before.medianErrorDeg.toFixed(2)}° (${c.before.medianErrorCI.map((v) => v.toFixed(2)).join(" to ")})`,
      `${c.after.medianErrorDeg.toFixed(2)}° (${c.after.medianErrorCI.map((v) => v.toFixed(2)).join(" to ")})`],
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
    worse: "Precision clearly got worse. Consider going back to your previous profile.",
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
  // Combined or separate: remembered, and recomputed on change.
  const storedMode = localStorage.getItem("tuning-mode");
  const radio = document.querySelector<HTMLInputElement>(`input[name="tu-mode"][value="${storedMode}"]`);
  if (radio) radio.checked = true;
  document.querySelectorAll<HTMLInputElement>('input[name="tu-mode"]').forEach((r) =>
    r.addEventListener("change", () => {
      localStorage.setItem("tuning-mode", mode());
      compute();
    }),
  );
  initScale();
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
