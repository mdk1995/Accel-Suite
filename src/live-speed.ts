// Live mouse speed for the curve charts.
//
// The Rust side (mouse_monitor.rs) reads Windows Raw Input, which already
// includes RawAccel's processing, and sends summed movement ~60 times a
// second. Here the active RawAccel settings are undone (so the value matches
// the curve's speed axis), and the displayed speed falls back smoothly when
// the mouse stops. Runs only while enabled, the Curve tab is showing and the
// app is visible.

import { invoke } from "@tauri-apps/api/core";
import { UnlistenFn, listen } from "@tauri-apps/api/event";
import type { Curve } from "./curve";
import { undoCurve, undoScaling } from "./speed-test";

type Listener = (speed: number | null) => void;

const KEY = "live-speed";
// Smoothing time constants. The display chases the measured speed on every
// display frame: it rises almost immediately and falls back gently.
const RISE_MS = 25;
const FALL_MS = 150;
/** Measured speed is smoothed lightly too, so 8 ms sample jitter doesn't show. */
const INPUT_MS = 18;
/** Below this the fill is hidden (mouse at rest). */
const REST = 0.3;

const listeners = new Set<Listener>();
let active: Curve | null = null;
let unlisten: UnlistenFn | null = null;
let running = false;
/** Latest measured speed (lightly smoothed). */
let target = 0;
/** What's drawn: animates toward `target` each frame. */
let shown = 0;
let lastSampleT = 0;
let frame = 0;
let lastFrameT = 0;

const inTauri = () => "__TAURI_INTERNALS__" in window;

export function liveEnabled(): boolean {
  return localStorage.getItem(KEY) !== "off";
}

export function onLiveSpeed(fn: Listener) {
  listeners.add(fn);
}

function emit(v: number | null) {
  for (const fn of listeners) fn(v);
}

async function refreshActiveCurve() {
  try {
    active = (await invoke<{ curve: Curve | null }>("read_rawaccel_curve")).curve;
  } catch {
    active = null;
  }
}

/** One display-frame step of the shown value toward the target (pure, unit-tested). */
export function stepShown(shown: number, target: number, dtMs: number): number {
  const tau = target > shown ? RISE_MS : FALL_MS;
  return shown + (target - shown) * (1 - Math.exp(-dtMs / tau));
}

/** Light smoothing of the measured speed between samples (pure, unit-tested). */
export function stepTarget(target: number, measured: number, sinceLastMs: number): number {
  return target + (measured - target) * (1 - Math.exp(-Math.min(50, sinceLastMs) / INPUT_MS));
}

/** A sample from the backend only updates the target; drawing happens per display frame. */
function onSample(dx: number, dy: number, ms: number) {
  let speed = 0;
  if (ms > 0 && (dx || dy)) {
    const [ux, uy] = undoScaling(dx, dy, active);
    speed = undoCurve(Math.hypot(ux, uy) / ms, active);
  }
  const now = performance.now();
  target = stepTarget(target, speed, now - lastSampleT || ms);
  lastSampleT = now;
  if (!frame && (target > REST || shown > REST)) frame = requestAnimationFrame(tick);
}

/** Runs on every display frame while there's anything to show; stops when the mouse rests. */
function tick(t: number) {
  const dt = lastFrameT ? Math.min(100, t - lastFrameT) : 16;
  lastFrameT = t;
  // If samples stop arriving (window hidden, monitor stopped), let the target fall too.
  if (performance.now() - lastSampleT > 60) target *= Math.exp(-dt / FALL_MS);
  shown = stepShown(shown, target, dt);
  if (shown < REST && target < REST) {
    shown = target = 0;
    frame = 0;
    lastFrameT = 0;
    emit(null);
    return;
  }
  emit(shown);
  frame = requestAnimationFrame(tick);
}

async function start() {
  if (running || !inTauri()) return;
  running = true;
  await refreshActiveCurve();
  unlisten = await listen<{ dx: number; dy: number; ms: number }>("mouse-speed", (e) =>
    onSample(e.payload.dx, e.payload.dy, e.payload.ms),
  );
  await invoke("start_mouse_monitor");
}

async function stop() {
  if (!running) return;
  running = false;
  unlisten?.();
  unlisten = null;
  if (inTauri()) await invoke("stop_mouse_monitor").catch(() => {});
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
  lastFrameT = 0;
  shown = target = 0;
  emit(null);
}

function shouldRun() {
  return liveEnabled() && !document.getElementById("panel-curve")!.hidden && document.visibilityState === "visible";
}

function update() {
  if (shouldRun()) start();
  else stop();
}

/** Wires every "Live speed" checkbox (charts can be created later; call again then). */
export function bindLiveToggles() {
  for (const box of document.querySelectorAll<HTMLInputElement>(".ch-live")) {
    box.checked = liveEnabled();
    if (box.dataset.bound) continue;
    box.dataset.bound = "1";
    box.addEventListener("change", () => {
      localStorage.setItem(KEY, box.checked ? "on" : "off");
      document.querySelectorAll<HTMLInputElement>(".ch-live").forEach((b) => (b.checked = box.checked));
      update();
    });
  }
}

export function initLiveSpeed() {
  bindLiveToggles();
  new MutationObserver(update).observe(document.getElementById("panel-curve")!, { attributes: true, attributeFilter: ["hidden"] });
  document.addEventListener("visibilitychange", update);
  // After an apply, RawAccel's settings changed: re-read them so the undo stays right.
  document.addEventListener("rawaccel-applied", () => refreshActiveCurve());
  update();
}
