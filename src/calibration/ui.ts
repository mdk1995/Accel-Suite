// Calibration tab: settings form, full-window test overlay, results.

import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  DEFAULT_SETTINGS, FovType, GAME_PRESETS, TARGET_COLORS, TargetSize, TestLength, TestSettings,
  cmPer360, horizontalFovOnScreen, validateSettings,
} from "./config";
import type { CalibrationRun, RunData } from "./runner";
import type { Curve } from "../curve";
import { initAnalysis, refreshAnalysis } from "./analysis-ui";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const STORE_KEY = "calibration-settings";

const DIR_NAMES: Record<number, string> = {
  0: "Right", 45: "Up-right", 90: "Up", 135: "Up-left",
  180: "Left", 225: "Down-left", 270: "Down", 315: "Down-right",
};

function loadSettings(): TestSettings {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(STORE_KEY) ?? "{}") };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function readForm(): TestSettings {
  return {
    presetId: $<HTMLSelectElement>("c-preset").value,
    gameSens: Number($<HTMLInputElement>("c-sens").value),
    dpi: Number($<HTMLInputElement>("c-dpi").value),
    length: $<HTMLSelectElement>("c-length").value as TestLength,
    targetSize: $<HTMLSelectElement>("c-size").value as TargetSize,
    targetColor: $<HTMLSelectElement>("c-color").value,
    fov: Number($<HTMLInputElement>("c-fov").value),
    fovType: $<HTMLSelectElement>("c-fov-type").value as FovType,
    fpsCap: $<HTMLInputElement>("c-fps-unlimited").checked ? 0 : Number($<HTMLInputElement>("c-fps").value),
  };
}

function syncFpsInput() {
  $<HTMLInputElement>("c-fps").disabled = $<HTMLInputElement>("c-fps-unlimited").checked;
}

function updateCm() {
  const s = readForm();
  const cm = cmPer360(s);
  const turn = Number.isFinite(cm) && cm > 0 ? `${cm.toFixed(1)} cm per 360° turn` : "Not available";
  const aspect = screen.width / screen.height;
  const hfov = horizontalFovOnScreen(s.fov, s.fovType, aspect);
  $("c-cm").textContent = Number.isFinite(hfov) ? `${turn}, ${Math.round(hfov)}° horizontal field of view on your screen` : turn;
}

function setFov(fov: number, type?: FovType) {
  $<HTMLInputElement>("c-fov").value = $<HTMLInputElement>("c-fov-range").value = String(fov);
  if (type) $<HTMLSelectElement>("c-fov-type").value = type;
}

async function setFullscreen(on: boolean) {
  try {
    await getCurrentWindow().setFullscreen(on);
  } catch {
    // Not fatal: the overlay still fills the window.
  }
}

export function initCalibration() {
  const s = loadSettings();
  const preset = $<HTMLSelectElement>("c-preset");
  for (const p of GAME_PRESETS) preset.add(new Option(p.name, p.id));
  const color = $<HTMLSelectElement>("c-color");
  for (const c of TARGET_COLORS) color.add(new Option(c.name, c.value));

  preset.value = s.presetId;
  $<HTMLInputElement>("c-sens").value = String(s.gameSens);
  $<HTMLInputElement>("c-dpi").value = String(s.dpi);
  $<HTMLSelectElement>("c-length").value = s.length;
  $<HTMLSelectElement>("c-size").value = s.targetSize;
  color.value = s.targetColor;
  setFov(s.fov, s.fovType);
  $<HTMLInputElement>("c-fps-unlimited").checked = s.fpsCap === 0;
  $<HTMLInputElement>("c-fps").value = String(s.fpsCap === 0 ? DEFAULT_SETTINGS.fpsCap : s.fpsCap);
  syncFpsInput();
  $("c-fps-unlimited").addEventListener("change", syncFpsInput);
  $("c-fov-range").addEventListener("input", () => setFov(Number($<HTMLInputElement>("c-fov-range").value)));
  $("c-fov").addEventListener("change", () => setFov(Number($<HTMLInputElement>("c-fov").value)));
  preset.addEventListener("change", () => {
    const p = GAME_PRESETS.find((g) => g.id === preset.value);
    if (p) setFov(p.fov, p.fovType);
  });
  updateCm();
  $("calib-form").addEventListener("input", updateCm);
  $("calib-form").addEventListener("change", updateCm);

  const overlay = $("calib-overlay");
  const pause = $("calib-pause");
  const pauseTitle = $("calib-pause-title");
  const resumeBtn = $<HTMLButtonElement>("calib-resume");
  const startBtn = $("calib-form").querySelector<HTMLButtonElement>('button[type="submit"]')!;
  let run: CalibrationRun | null = null;

  // While the test overlay is open, the page behind it must not be reachable
  // by keyboard or screen reader (it's a modal dialog).
  const background = ["header", "nav", "main"].map((sel) => document.querySelector<HTMLElement>(sel)!);
  const setBackgroundInert = (on: boolean) => background.forEach((el) => (el.inert = on));

  const close = async () => {
    run?.dispose();
    run = null;
    overlay.hidden = true;
    setBackgroundInert(false);
    await setFullscreen(false);
  };

  $("calib-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const settings = readForm();
    const err = validateSettings(settings);
    $("calib-error").textContent = err ?? "";
    if (err) return;
    localStorage.setItem(STORE_KEY, JSON.stringify(settings));

    // Snapshot the active RawAccel settings: suggestions are relative to them.
    let rawaccel: Curve | null = null;
    try {
      rawaccel = (await invoke<{ curve: Curve | null }>("read_rawaccel_curve")).curve;
    } catch {
      /* RawAccel not set up: run is recorded with unknown settings */
    }

    const { CalibrationRun } = await import("./runner");
    overlay.hidden = false;
    setBackgroundInert(true);
    await setFullscreen(true);
    pauseTitle.textContent = "Ready";
    resumeBtn.textContent = "Start";
    pause.hidden = false;
    run = new CalibrationRun($("calib-stage"), settings, {
      onProgress: (done, total, label) => {
        $("calib-progress").textContent = label ? `${label}: ${done} of ${total}` : "";
      },
      onFps: (fps) => {
        $("calib-fps").textContent = `${fps} FPS`;
      },
      onPause: (paused) => {
        pause.hidden = !paused;
        if (paused) {
          pauseTitle.textContent = "Paused";
          resumeBtn.textContent = "Resume";
          resumeBtn.focus();
        }
      },
      onDone: async (data) => {
        data.rawaccel = rawaccel;
        await close();
        await showResults(data);
        await refreshAnalysis();
        startBtn.focus();
      },
    });
    resumeBtn.focus();
  });

  resumeBtn.addEventListener("click", () => run?.resume());
  $("calib-quit").addEventListener("click", () => run?.quit());

  // Show which RawAccel settings will be recorded with the next run. Without
  // them, a suggestion can't be applied later.
  const updateRaLine = async () => {
    const el = $("calib-ra");
    try {
      const res = await invoke<{ curve: Curve | null; message: string | null }>("read_rawaccel_curve");
      const c = res.curve;
      el.dataset.ok = String(!!c);
      el.textContent = c
        ? `RawAccel settings recorded with this run: sens ${c.sensitivity.toFixed(3)}, ${c.mode}, ` +
          `Y/X ${c.yxRatio.toFixed(3)}, L/R ${c.lrRatio.toFixed(3)}, U/D ${c.udRatio.toFixed(3)}, rotation ${c.rotation}°.`
        : `RawAccel settings can't be read (${res.message ?? "unknown reason"}). ` +
          "You can still test, but a suggestion from these runs can't be applied automatically.";
    } catch (e) {
      el.dataset.ok = "false";
      el.textContent = `RawAccel settings can't be read: ${e}`;
    }
  };
  const panel = $("panel-calibrate");
  new MutationObserver(() => {
    if (!panel.hidden) updateRaLine();
  }).observe(panel, { attributes: true, attributeFilter: ["hidden"] });
  document.addEventListener("rawaccel-setup-changed", updateRaLine);

  initAnalysis({
    /** "Next step" button: a Standard run with the newly applied settings, which joins the tuning data. */
    startTest: () => {
      $<HTMLSelectElement>("c-length").value = "standard";
      ($("calib-form") as HTMLFormElement).requestSubmit();
    },
  });
}

async function showResults(data: RunData) {
  const { quickSummary } = await import("./runner");
  const { analyzeRuns } = await import("./metrics");
  const analysis = analyzeRuns([data]);
  const flick = new Map(analysis.byDirection.map((d) => [d.directionDeg, d]));
  const pct = (g: number) => `${(g * 100).toFixed(1)}%`;
  $("calib-results").hidden = false;
  const measured = data.trials.filter((t) => !t.warmup).length;
  let saved: string;
  try {
    const path = await invoke<string>("save_calibration_run", { run: data });
    saved = `Saved ${measured} measured flicks to ${path}`;
  } catch (e) {
    saved = `Could not save the run: ${e}`;
  }
  const fps = [...data.fps].sort((a, b) => a - b);
  const fpsNote = fps.length ? ` Frame rate: median ${fps[fps.length >> 1]} FPS, lowest ${fps[0]} FPS.` : "";
  const reach = Number.isFinite(analysis.overallGain)
    ? ` Overall first-flick reach: ${pct(analysis.overallGain)}.`
    : "";
  $("calib-saved").textContent = (data.aborted ? "Test stopped early. " : "") + saved + "." + fpsNote + reach;

  const deg = (v: number | null, signed = false) =>
    v == null ? "None" : `${signed && v > 0 ? "+" : ""}${v.toFixed(2)}°`;
  const tbody = $("calib-table");
  tbody.replaceChildren();
  for (const row of quickSummary(data)) {
    const tr = document.createElement("tr");
    const cells = [
      DIR_NAMES[row.direction],
      `${row.hits} / ${row.trials}`,
      String(row.timeouts),
      row.medianShotMs == null ? "None" : `${Math.round(row.medianShotMs)} ms`,
      deg(row.medianErrorDeg),
      deg(row.medianAlongDeg, true),
    ];
    const f = flick.get(row.direction);
    cells.push(
      f ? `${pct(f.gain)} (${pct(f.gainCI[0])} to ${pct(f.gainCI[1])})` : "None",
      f ? deg(f.angleDeg, true) : "None",
    );
    cells.forEach((text, i) => {
      const cell = document.createElement(i === 0 ? "th" : "td");
      if (i === 0) cell.setAttribute("scope", "row");
      cell.textContent = text;
      tr.append(cell);
    });
    tbody.append(tr);
  }

  await showComparison(data);
}

/**
 * "Compared with your previous run": accuracy, precision and the other
 * measures, plus what changed in the RawAccel settings, so the effect of the
 * last change is visible before applying the next suggestion.
 */
export async function showComparison(data: RunData) {
  const box = $("calib-delta");
  box.hidden = true;
  if (data.aborted || !data.trials.some((t) => !t.warmup)) return;
  const { previousRun, runDelta } = await import("./compare");

  // Walk saved runs from newest to oldest until the previous comparable one.
  let prev: RunData | null = null;
  try {
    const names = (await invoke<string[]>("list_calibration_runs")).slice().reverse();
    for (const name of names) {
      const r = await invoke<RunData>("load_calibration_run", { name });
      if (r.createdAt === data.createdAt) continue; // this run
      prev = previousRun(data, [r]);
      if (prev) break;
    }
  } catch {
    return; // no saved runs to compare with
  }
  if (!prev) return;

  // Same choice as the tuning panel's "were on neutral RawAccel settings" box.
  let assumeNeutral = false;
  try {
    assumeNeutral = !!JSON.parse(localStorage.getItem("tuning-options") ?? "{}").assume;
  } catch {
    /* default */
  }
  const d = runDelta(prev, data, assumeNeutral);
  $("calib-delta-caption").textContent =
    `Previous run: ${new Date(prev.createdAt).toLocaleString()}. Better and worse are judged per measure ` +
    "(more hits is better, a smaller distance from centre is better, reach closer to 100% is better).";
  const fill = (id: string, rows: typeof d.metrics) => {
    const body = $(id);
    body.replaceChildren();
    for (const r of rows) {
      const tr = document.createElement("tr");
      const th = Object.assign(document.createElement("th"), { scope: "row", textContent: r.label });
      const change = document.createElement("td");
      change.textContent = r.verdict && r.verdict !== "same" ? `${r.change}, ${r.verdict}` : r.verdict === "same" ? `${r.change}, no change` : r.change;
      if (r.verdict) change.dataset.verdict = r.verdict;
      tr.append(
        th,
        Object.assign(document.createElement("td"), { textContent: r.prev }),
        Object.assign(document.createElement("td"), { textContent: r.cur }),
        change,
      );
      body.append(tr);
    }
  };
  fill("calib-delta-metrics", d.metrics);
  $("calib-delta-settings-wrap").hidden = !d.settingsKnown;
  if (d.settingsKnown) fill("calib-delta-settings", d.settings);
  $("calib-delta-note").textContent = !d.settingsKnown
    ? "RawAccel settings weren't recorded for one of these runs, so setting changes can't be shown. If they were on " +
      "neutral settings, tick that box under Precision tuning."
    : !prev.rawaccel || !data.rawaccel
      ? "Settings for the run without a record are shown as neutral, as set under Precision tuning."
      : "";
  box.hidden = false;
}
